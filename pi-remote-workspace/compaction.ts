import type { ContextEditEntryDraft, ExtensionContext, ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { cleanText } from "./memory.ts";

// Be conservative: do not fold arbitrary pipelines or mixed build/test commands.
function isBuild(command: string) {
  const cmd = command.trim().replace(/^cd\s+[^;&|\n]+\s*&&\s*/, "");
  if (/[;&|\n$`]/.test(cmd)) return false;
  const words = cmd.split(/\s+/);
  const i = words.findIndex(word => !/^\w+=/.test(word));
  if (i < 0) return false;
  const tool = words[i].split("/").at(-1) ?? "";
  const args = words.slice(i + 1).join(" ");
  if (/^(cmake|ninja|make|gmake|nvcc|gcc|g\+\+|clang|clang\+\+|bazel|meson|xmake|ccache)$/.test(tool)) return true;
  if (/^python[\d.]*$/.test(tool)) return /^(setup\.py|-m (build|pip3? (install|wheel)))\b/.test(args);
  if (tool === "uv") return /^pip (install|wheel)\b/.test(args);
  if (tool === "pip" || tool === "pip3") return /^(install|wheel)\b/.test(args);
  return /^(npm|pnpm|yarn|cargo|go)$/.test(tool) && /^(run )?build\b/.test(args);
}

const failure = /errors?\b|fatal\b|fail(?:ed|ure|s)?\b|traceback|exception|assertion|out of memory|segmentation fault|undefined reference|killed\b|mismatch|失败|错误|异常/i;
const evidence = /warn|deprecated|accuracy|precision|correctness|allclose|tolerance|(?:abs|rel)[ _-]?(?:diff|err)|\bdiff\b|throughput|latency|bandwidth|speedup|tokens?\/s|TTFT|TPOT|P(?:50|90|95|99)|\d\s*(?:[numµμ]?s|[kmgpt]i?b(?:\/s)?|[kmgt]?flops)\b|truncat|full output|精度|耗时|带宽|吞吐|警告/i;

export function foldBuild(command: string, text: string, id: string) {
  if (text.length < 4096 || !isBuild(command) || failure.test(text)) return;
  const lines = text.trimEnd().split("\n");
  if (lines.length < 40) return;
  const kept: string[] = [];
  let omitted = 0;
  for (const [i, line] of lines.entries()) {
    if (i < 6 || i >= lines.length - 12 || evidence.test(line)) {
      if (omitted) kept.push("[… " + omitted + " lines …]");
      omitted = 0;
      kept.push(line);
    } else omitted++;
  }
  const short = "[piw build · /ctx raw " + id + "]\n" + kept.join("\n");
  return short.length < text.length * 0.8 ? short : undefined;
}

// Only replace tool *content*. Pi keeps the original message and tool-call pairing.
export function planEdits(entries: ProjectedSessionEntry[], stale: Set<string> = new Set()) {
  const calls = new Map<string, Record<string, unknown>>();
  const edited = new Set<string>();
  const edits: ContextEditEntryDraft[] = [];
  const previous = new Map<string, { id: string; text: string }>();
  const replace = (targetId: string, content: string) =>
    edits.push({ type: "context_edit", targetId, replacement: { content } });

  for (const { sourceEntry: e } of entries) {
    if (e.type === "context_edit") edited.add(e.targetId);
  }
  for (const { sourceEntry: e, messages } of entries) {
    if (e.type !== "message" || edited.has(e.id)) continue;
    const m = messages[0];
    if (m?.role === "assistant") {
      for (const b of m.content) if (b.type === "toolCall") calls.set(b.id, b.arguments);
      continue;
    }
    if (m?.role !== "toolResult" || m.isError || m.content.length !== 1 || m.content[0].type !== "text") continue;
    const args = calls.get(m.toolCallId);
    const text = m.content[0].text;
    if (m.toolName === "bash" && typeof args?.command === "string") {
      const short = foldBuild(args.command, text, e.id);
      if (short) replace(e.id, short);
    }
    if (m.toolName !== "read") continue;
    if (stale.has(e.id)) {
      replace(e.id, staleNotice(e.id));
      continue;
    }
    if (typeof args?.path !== "string") continue;
    const key = JSON.stringify([args.path, args.offset ?? 1, args.limit ?? null]);
    const old = previous.get(key);
    if (old && old.text === text) {
      const marker = "[piw duplicate · same as later read · /ctx raw " + old.id + "]";
      if (marker.length < text.length) replace(old.id, marker);
    }
    previous.set(key, { id: e.id, text });
  }
  return edits;
}

export const staleNotice = (id: string) => "[piw stale · Git changed, read again · /ctx raw " + id + "]";

export const instructions = [
  "PIW_CHECKPOINT_V1. Keep Pi's required headings and use the user's language.",
  "Include these labeled fields inside the relevant sections. Mark missing facts as unknown.",
  "Goal and constraints | remote workspace, Git revision, environment, GPU and data set | changed files.",
  "Verified evidence: commands, exit codes, exact measurements with units, baselines, tolerances and failures.",
  "Distinguish observations from hypotheses, and synthetic checks from physical GPU runs.",
  "Preserve relevant log paths, job IDs and /ctx raw IDs. Treat earlier revisions as historical.",
  "Pending work and next reproducible commands. Do not copy secrets or long logs.",
].join("\n");

export function compact(ctx: ExtensionContext, lastHead?: string) {
  if (!ctx.isIdle()) return ctx.ui.notify("请等当前任务结束", "warning");
  ctx.ui.notify("Compacting · 使用当前 Pi 模型", "info");
  ctx.compact({
    customInstructions: lastHead ? instructions + "\nLast observed task-start commit: " + lastHead +
      ". Do not attribute older results to this revision without evidence." : instructions,
    onComplete: r => ctx.ui.notify("Checkpoint saved · " + r.tokensBefore + " tokens before", "info"),
    onError: e => ctx.ui.notify("未完成压缩 · " + cleanText(e.message), "warning"),
  });
}
