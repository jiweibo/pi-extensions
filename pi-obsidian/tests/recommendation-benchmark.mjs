import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { recommend } from "../recommendation.mjs";

const cases = [
  { title: "KV Cache 量化", body: "# KV Cache 量化\nPaged attention 与 block table 的显存占用", target: "Knowledge Base/KVCache" },
  { title: "CUDA Graph 捕获", body: "# CUDA Graph 捕获\nGraph replay 与静态内存池", target: "GPU Runtime/CudaGraph" },
  { title: "FlashAttention kernel 优化", body: "Tiling、online softmax 与 IO aware attention", target: "GPU Kernels/FlashAttention" },
  { title: "vLLM Prefill Decode 调度", body: "Continuous batching 与 scheduler", target: "LLM Serving/vLLM" },
  { title: "GDN Batch Invariance 精度", body: "数值误差、reproducibility 与 recurrent state", target: "Model Kernels/GDN" },
  { title: "CuTe DSL BF16 Softmax", body: "CuTe DSL、Blackwell、warp specialization", target: "GPU Kernels/CuTeDSL" },
  { title: "LLM-D Router Bearer API Key", body: "Endpoint authentication 与 model discovery", target: "Serving/LLMDRouter" },
  { title: "Qwen MoE Expert Routing", body: "Mixture of Experts、expert parallelism", target: "Model Architectures/QwenMoE" },
  { title: "Paged Attention block manager", body: "Prefix caching 与 memory fragmentation", target: "LLM Systems/PagedAttention" },
  { title: "Triton Softmax Kernel", body: "GPU kernel、reduction 与 benchmark", target: "GPU Kernels/Triton" },
];
const root = await mkdtemp(join(tmpdir(), "pi-obsidian-bench-"));
try {
  for (const item of cases) {
    const dir = join(root, item.target);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "Engineering Notes.md"), "synthetic fixture only");
  }
  const distractorWords = ["Attention", "Cache", "CUDA", "Model", "Kernel", "Serving", "Runtime", "Memory", "Graph", "Quantization", "Inference", "Training", "API", "Router", "Softmax", "Batch", "Parallel", "Compute", "Data", "System"];
  for (let i = 0; i < 250; i++) {
    const name = distractorWords[i % distractorWords.length] + " " +
      distractorWords[(i * 7 + 3) % distractorWords.length] + " Topic " + i;
    const dir = join(root, "Archive", name);
    await mkdir(dir, { recursive: true });
    for (let j = 0; j < 3; j++) await writeFile(join(dir, "Reference " + j + ".md"), "synthetic fixture only");
  }
  const strategies = ["normalize", "ngram", "weighted", "hybrid"];
  const report = [];
  for (const strategy of strategies) {
    const start = performance.now();
    let top1 = 0, top5 = 0;
    for (const item of cases) {
      const result = await recommend(root, item.title, item.body, strategy);
      assert.equal(result.partial, false);
      const ranked = result.matches.map(match => match.path);
      if (ranked[0] === item.target) top1++;
      if (ranked.slice(0, 5).includes(item.target)) top5++;
    }
    const elapsed = performance.now() - start;
    report.push({ strategy, top1, top5, elapsed });
    console.log(strategy + "\tTop-1 " + top1 + "/" + cases.length + " (" +
      (top1 / cases.length * 100).toFixed(1) + "%)\tTop-5 " + top5 + "/" + cases.length +
      " (" + (top5 / cases.length * 100).toFixed(1) + "%)\t" + elapsed.toFixed(1) +
      " ms total / " + (elapsed / cases.length).toFixed(1) + " ms per query");
  }
  const hybrid = report.find(item => item.strategy === "hybrid");
  assert.equal(hybrid.top1, cases.length, "hybrid Top-1 should resolve every synthetic case");
  assert.equal(hybrid.top5, cases.length, "hybrid Top-5 should resolve every synthetic case");
  console.log("Synthetic catalog: 10 target folders, 250 distractor folders, 760 Markdown filenames; 10 queries; no real Vault access.");
} finally {
  await rm(root, { recursive: true, force: true });
}
