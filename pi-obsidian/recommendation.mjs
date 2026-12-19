import { opendir, realpath } from "node:fs/promises";
import { join } from "node:path";

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const MAX_ENTRIES = 20_000;
const MAX_DIRECTORIES = 1_000;

function prepareText(text, splitCamel) {
  let value = String(text).normalize("NFKC");
  if (splitCamel) {
    value = value
      .replace(/([A-Z]{2,})([A-Z])(?=[A-Z][a-z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  }
  return value.replace(/[_-]+/g, " ");
}

function terms(text, { normalize = true, compounds = true } = {}) {
  const raw = String(text).normalize("NFKC");
  const prepared = prepareText(raw, normalize);
  const found = new Set();
  const sources = normalize ? [raw, prepared] : [raw];
  for (const source of sources) {
    for (const { segment, isWordLike } of segmenter.segment(source.toLowerCase().replace(/[_-]+/g, " "))) {
      if (isWordLike && segment.length > 1 && !/^\d+$/.test(segment)) found.add(segment);
    }
  }
  if (compounds) {
    for (const match of prepared.toLowerCase().matchAll(/\b([a-z0-9]+)[\s]+([a-z0-9]+)\b/g)) {
      found.add(match[1] + match[2]);
    }
  }
  return found;
}

function ngrams(value) {
  const compact = String(value).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const size = compact.length <= 3 ? 2 : 3;
  const result = new Set();
  for (let i = 0; i <= compact.length - size; i++) result.add(compact.slice(i, i + size));
  return result;
}

function dice(left, right) {
  if (!left.size || !right.size) return 0;
  let common = 0;
  for (const item of left) if (right.has(item)) common++;
  return (2 * common) / (left.size + right.size);
}

function makeQuery(title, body, strategy) {
  const heading = body.match(/^# (.+)$/m)?.[1] ?? "";
  const focusText = title + " " + heading;
  const boundedBody = body.length > 64_000 ? body.slice(0, 32_000) + "\n" + body.slice(-32_000) : body;
  const normalize = strategy !== "weighted";
  const focus = terms(focusText, { normalize, compounds: normalize });
  const content = terms(boundedBody, { normalize, compounds: false });
  const weights = new Map();
  for (const term of focus) weights.set(term, strategy === "normalize" || strategy === "ngram" ? 1 : 4);
  for (const term of content) if (!weights.has(term)) weights.set(term, 1);
  const grams = new Map([...focus].map(term => [term, ngrams(term)]));
  return { weights, focus, grams, strategy };
}

function labelFeatures(label, query, fieldWeight) {
  const strategy = query.strategy;
  const normalized = strategy !== "weighted";
  const labelTerms = terms(label, { normalize: normalized, compounds: normalized });
  const features = new Map();
  for (const term of labelTerms) {
    const weight = query.weights.get(term);
    if (weight !== undefined) {
      features.set(term, (strategy === "normalize" ? 1 : weight) *
        (strategy === "normalize" || strategy === "ngram" ? 1 : fieldWeight));
    }
  }
  if (strategy === "ngram" || strategy === "hybrid") {
    const labelGrams = [...labelTerms].map(term => ngrams(term));
    for (const term of query.focus) {
      if (features.has(term)) continue;
      const source = query.grams.get(term);
      let best = 0;
      for (const target of labelGrams) {
        const similarity = dice(source, target);
        if (similarity > best) best = similarity;
      }
      if (best >= 0.55) {
        const weight = query.weights.get(term) ?? 1;
        features.set(term, (strategy === "ngram" ? best : weight * best * 0.35) *
          (strategy === "ngram" ? 1 : fieldWeight));
      }
    }
  }
  return features;
}

function featureScore(features, idf, strategy) {
  let total = 0;
  for (const [term, value] of features) {
    const importance = strategy === "weighted" || strategy === "hybrid" ? (idf.get(term) ?? 1) : 1;
    total += value * importance;
  }
  return total;
}

// Scan names only. Existing Markdown files are never opened or sent to a model.
export async function recommend(root, title, body, strategy = "hybrid") {
  if (!["normalize", "ngram", "weighted", "hybrid"].includes(strategy)) {
    throw new Error("Unknown recommendation strategy");
  }
  const query = makeQuery(title, body, strategy);
  const queue = [{ path: "", direct: new Map(), parent: new Map(), notes: [], scanned: false }];
  const documents = [];
  let totalLabels = 0;
  let remaining = MAX_ENTRIES;
  let partial = false;
  const canonicalRoot = await realpath(root);

  for (const folder of queue) {
    const dir = join(canonicalRoot, folder.path);
    try {
      if (await realpath(dir) !== dir) continue;
      for await (const entry of await opendir(dir)) {
        if (--remaining < 0) { partial = true; break; }
        if (!entry.name.trim() || entry.name === "~" || entry.name.startsWith(".") ||
            /[\\:\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(entry.name)) continue;
        if (entry.isDirectory()) {
          totalLabels++;
          if (queue.length >= MAX_DIRECTORIES) { partial = true; continue; }
          const direct = labelFeatures(entry.name, query, strategy === "normalize" || strategy === "ngram" ? 1 : 2);
          for (const term of direct.keys()) documents.push(term);
          queue.push({ path: join(folder.path, entry.name), direct, parent: folder.direct, notes: [], scanned: false });
        } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          totalLabels++;
          const features = labelFeatures(entry.name.slice(0, -3), query, 1);
          for (const term of features.keys()) documents.push(term);
          if (features.size) folder.notes.push(features);
        }
      }
      folder.scanned = true;
    } catch (error) {
      if (!["EACCES", "ENOENT", "ENOTDIR", "EPERM"].includes(error?.code ?? "")) throw error;
      partial = true;
      continue;
    }
    if (remaining < 0) break;
  }

  const frequency = new Map();
  for (const term of documents) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  const idf = new Map([...query.weights.keys()].map(term => [
    term, 1 + Math.log((totalLabels + 1) / ((frequency.get(term) ?? 0) + 1)),
  ]));
  const matches = [];
  for (const folder of queue.slice(1)) {
    if (!folder.scanned) continue;
    const direct = featureScore(folder.direct, idf, strategy);
    const parent = featureScore(folder.parent, idf, strategy);
    const nearby = folder.notes.reduce((best, note) => Math.max(best, featureScore(note, idf, strategy)), 0);
    if (direct || nearby) matches.push({ path: folder.path, points: direct + parent * 0.5 + nearby });
  }
  matches.sort((a, b) => b.points - a.points || a.path.localeCompare(b.path));
  return { matches, partial };
}
