import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recommend } from "../recommendation.mjs";

async function withVault(fn) {
  const root = await mkdtemp(join(tmpdir(), "pi-obsidian-recommend-"));
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test("normalizes KV Cache/KVCache and CUDA Graph/CudaGraph in both directions", async () => {
  const cases = [
    ["KV Cache quantization", "AI Systems/KVCache"],
    ["KVCache quantization", "AI Systems/KV Cache"],
    ["CUDA Graph capture", "GPU Runtime/CudaGraph"],
    ["CudaGraph capture", "GPU Runtime/CUDA Graph"],
  ];
  for (const [title, expected] of cases) {
    await withVault(async root => {
      await mkdir(join(root, expected), { recursive: true });
      await mkdir(join(root, "Unrelated"), { recursive: true });
      const result = await recommend(root, title, "", "hybrid");
      assert.equal(result.matches[0]?.path, expected, title + ": " + JSON.stringify(result.matches.slice(0, 3)));
    });
  }
});

test("character n-gram fallback tolerates small technical-term spelling differences", async () => {
  await withVault(async root => {
    await mkdir(join(root, "GPU Kernels/FlashAttention"), { recursive: true });
    for (const strategy of ["ngram", "hybrid"]) {
      const result = await recommend(root, "FlashAttentin kernel", "", strategy);
      assert.equal(result.matches[0]?.path, "GPU Kernels/FlashAttention", strategy);
    }
  });
});

test("title and directory labels outweigh body-only terms and note filenames", async () => {
  await withVault(async root => {
    await mkdir(join(root, "CUDA Graph"), { recursive: true });
    await mkdir(join(root, "BodyMatch"), { recursive: true });
    await mkdir(join(root, "Archive"), { recursive: true });
    await writeFile(join(root, "Archive/CUDA Graph.md"), "");
    const result = await recommend(root, "CUDA Graph", "BodyMatch");
    assert.equal(result.matches[0]?.path, "CUDA Graph");
  });
});

test("does not inspect existing Markdown bodies", async () => {
  await withVault(async root => {
    await mkdir(join(root, "Private"), { recursive: true });
    await writeFile(join(root, "Private/Personal.md"), "KV Cache CUDA Graph private body");
    const result = await recommend(root, "KV Cache", "");
    assert.deepEqual(result.matches, []);
  });
});

test("keeps the existing 1,000-directory and 20,000-entry scan bounds", async () => {
  await withVault(async root => {
    for (let i = 0; i < 1_005; i++) await mkdir(join(root, "Folder-" + i));
    const result = await recommend(root, "no-match", "");
    assert.equal(result.partial, true);
  });
});
