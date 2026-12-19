// Based on Pi 1.10.0 packages/coding-agent/examples/extensions/ssh.ts (MIT).
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createBashTool, createEditTool, createReadTool, createWriteTool,
  type BashOperations, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type AutocompleteProvider } from "@earendil-works/pi-tui";
import { request, type Workspace } from "./transport.ts";
import { registerContext } from "./context.ts";

type Launch = { w: Workspace; names: string[]; next: string };
const clean = (s: string) => stripTerminalSequences(s).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
const message = (e: unknown) => clean(e instanceof Error ? e.message : String(e));

export function remotePath(w: Workspace, path: string) {
  for (const root of [w.cwd, w.root]) {
    if (path === root || path.startsWith(root + "/")) return posix.relative(root, path) || ".";
  }
  throw Error("Use a project-relative path or a path under " + w.root);
}

export function remoteTools(pi: ExtensionAPI, w: Workspace) {
  const bash: BashOperations = {
    exec: (command, _cwd, options) => request(w, "shell", { command }, options),
  };
  // The worker performs file checks and creates parents in the same call as the I/O.
  const access = async () => {};
  const readFile = async (p: string) => Buffer.from(await request(w, "read", { path: remotePath(w, p) }), "base64");
  const write = async (p: string, text: string, expected?: string) => {
    await request(w, "write", { path: remotePath(w, p), text, expected });
  };
  const read = createReadTool(w.cwd, { operations: {
    access, readFile, detectImageMimeType: async p => {
      const ext = posix.extname(p).toLowerCase().slice(1);
      return /^(?:png|jpe?g|webp|gif|bmp)$/.test(ext) ? "image/" + (ext === "jpg" ? "jpeg" : ext) : null;
    },
  } });
  const output = createWriteTool(w.cwd, { operations: { mkdir: access, writeFile: write } });
  const edit = createEditTool(w.cwd);
  // Never pass the local extension context as a replacement for the configured cwd.
  pi.registerTool({ ...read, execute: (id, p, signal, update) => read.execute(id, p, signal, update) });
  pi.registerTool({ ...output, execute: (id, p, signal, update) => output.execute(id, p, signal, update) });
  pi.registerTool({ ...edit, async execute(id, p, signal, update) {
    let expected: string | undefined;
    const tool = createEditTool(w.cwd, { operations: {
      access, async readFile(path) {
        const bytes = await readFile(path);
        expected = createHash("sha256").update(bytes).digest("hex");
        return bytes;
      }, writeFile: (path, text) => write(path, text, expected),
    } });
    return tool.execute(id, p, signal, update);
  } });
  pi.registerTool(createBashTool(w.cwd, { operations: bash, exposeSessionEnvironment: false }));
  pi.on("user_bash", () => ({ operations: bash }));
  pi.on("tool_call", event => {
    if (!["read", "write", "edit", "bash"].includes(event.toolName))
      return { block: true, reason: "Tool is not mapped to the remote workspace" };
  });
}

export function completion(w: Workspace, current: AutocompleteProvider): AutocompleteProvider {
  return {
    triggerCharacters: ["@"],
    async getSuggestions(lines, line, col, options) {
      const before = lines[line].slice(0, col);
      const match = before.match(/(?:^|\s)(@(?:"([^"\n]*)|([^\s"]*)))$/u);
      if (!match) return before.startsWith("/") ? current.getSuggestions(lines, line, col, options) : null;
      const raw = match[2] ?? match[3], cut = raw.lastIndexOf("/") + 1;
      const dir = raw.slice(0, cut), prefix = raw.slice(cut);
      if (dir.startsWith("/") || dir.split("/").includes("..")) return null;
      try {
        await delay(120, undefined, { signal: options.signal });
        const files: string[] = await request(w, "ls", { path: dir || ".", prefix }, { signal: options.signal, timeout: 6 });
        const items = files.filter(f => !f.includes('"')).map(f => {
          const path = dir + f;
          const quote = /\s/.test(path);
          return { label: f, description: w.host, value: quote ? '@"' + path + (f.endsWith("/") ? "" : '"') : "@" + path };
        });
        return items.length ? { prefix: match[1], items } : null;
      } catch { return null; } // cancellation or offline: never substitute a local file
    },
    applyCompletion: (...args) => current.applyCompletion(...args),
    shouldTriggerFileCompletion: (lines, i, col) => /(?:^|\s)@/.test(lines[i].slice(0, col)),
  };
}

export function gpuLine(lines: string[]) {
  return lines.map(line => {
    const [id, load, used, total, temp] = line.split(",").map(s => /^\d+$/.test(s.trim()) ? s.trim() : "?");
    return "#" + id + " " + load + "% " + used + "/" + total + "MiB " + temp + "°C";
  });
}

type Job = { id: string; state: string; code?: number; tail?: string };
const summary = (j: Job) => [j.id, j.state, j.code].filter(x => x !== undefined).join(" ");
export default function register(pi: ExtensionAPI) {
  if (!process.env.PIW_LAUNCH) throw Error("Run piw. Do not install index.ts as a global extension.");
  const { w, names, next }: Launch = JSON.parse(process.env.PIW_LAUNCH);
  remoteTools(pi, w);
  const context = registerContext(pi, w);
  let agents: string | null = null;
  let life = new AbortController();
  let gpuTimer: ReturnType<typeof setTimeout> | undefined;
  let gpuGeneration = 0;
  function stopGpu() { gpuGeneration++; clearTimeout(gpuTimer); }
  function monitor(ctx: ExtensionContext, seconds: number) {
    stopGpu();
    const generation = gpuGeneration;
    if (!seconds) return ctx.ui.setStatus("gpu", undefined);
    const tick = async () => {
      const lines = await request(w, "gpu", {}, { signal: life.signal, timeout: 8 })
        .then(gpuLine).catch(() => []);
      if (generation !== gpuGeneration) return;
      ctx.ui.setStatus("gpu", !lines.length ? "GPU unavailable" : lines[0] + (lines.length > 1 ? " +" + (lines.length - 1) : ""));
      gpuTimer = setTimeout(tick, 1000 * (lines.length ? seconds : Math.max(30, seconds)));
      gpuTimer.unref();
    };
    void tick();
  }

  pi.on("session_before_switch", (event, ctx) => {
    if (event.targetSessionFile && dirname(resolve(event.targetSessionFile)) !== w.sessions) {
      ctx.ui.notify("Use /ws to switch projects.", "warning");
      return { cancel: true };
    }
  });
  pi.on("session_start", async (_event, ctx) => {
    if (life.signal.aborted) life = new AbortController();
    if (ctx.sessionManager.getSessionDir() !== w.sessions || ctx.cwd !== w.cwd) {
      ctx.ui.notify("Workspace/session mismatch. Restart piw.", "error");
      return ctx.shutdown();
    }
    pi.setActiveTools(["read", "write", "edit", "bash"]);
    try {
      agents = (await request(w, "probe", {}, { signal: life.signal })).agents;
    } catch (e) {
      ctx.ui.notify(message(e), "error");
      return ctx.shutdown();
    }
    if (ctx.mode !== "tui") return;
    const status = w.name + " · " + w.host + ":" + w.root + (w.conda ? " [" + w.conda.env + "]" : "");
    ctx.ui.setStatus("workspace", "SSH " + w.name + " · " + w.host);
    ctx.ui.notify("Remote Workspace · " + status + " · /ws  /gpu  /jobs  /ctx  /memory", "info");
    ctx.ui.addAutocompleteProvider(current => completion(w, current));
    monitor(ctx, w.gpuSeconds ?? 0);
    const signal = life.signal;
    void request(w, "jobs", {}, { signal }).then((jobs: Job[]) => {
      if (!signal.aborted && jobs.length) ctx.ui.notify("Recent jobs · /jobs\n" + jobs.slice(0, 3).map(summary).join("\n"), "info");
    }).catch(() => {});
  });
  pi.on("session_shutdown", () => { stopGpu(); life.abort(); });
  pi.on("before_agent_start", async (event, ctx) => {
    const prompt = event.systemPromptOptions;
    prompt.cwd = w.root;
    prompt.contextFiles = agents === null ? [] : [{ path: posix.join(w.root, "AGENTS.md"), content: agents }];
    prompt.sections.remote_workspace = "SSH host " + w.host + ". Files and bash operate remotely. " +
      "Read @path references with read using project-relative paths. Each bash call starts a new shell.";
    await context.prepare(ctx, life.signal);
  });

  // piw disables global extensions. Keep this command available in standalone installs.
  pi.registerCommand("exit", {
    description: "退出 Pi（保留 /quit）",
    async handler(args, ctx) {
      if (args.trim()) return ctx.ui.notify("用法 /exit", "warning");
      ctx.shutdown();
    },
  });
  pi.registerCommand("ws", {
    description: "Switch remote project (reopens Pi and resumes the target session)",
    getArgumentCompletions: s => names.includes(s.trim()) ? null : names.filter(n => n.startsWith(s)).map(n => ({ value: n, label: n })),
    async handler(args, ctx) {
      if (ctx.mode !== "tui" || !ctx.isIdle()) return ctx.ui.notify("Switch in an idle terminal.", "warning");
      const dest = args.trim() || await ctx.ui.select("Workspace · " + w.name, names);
      if (!dest || dest === w.name) return;
      if (!names.includes(dest)) return ctx.ui.notify("Unknown project", "error");
      writeFileSync(next, dest, { flag: "wx", mode: 0o600 });
      ctx.shutdown();
    },
  });
  pi.registerCommand("gpu", {
    description: "GPU details · /gpu on | off",
    async handler(args, ctx) {
      if (args.trim() === "off") return monitor(ctx, 0);
      if (args.trim() === "on") return monitor(ctx, w.gpuSeconds || 10);
      try {
        const rows = gpuLine(await request(w, "gpu", {}, { timeout: 8 }));
        ctx.ui.notify(rows.join("\n") || "No GPUs", "info");
      } catch (e) { ctx.ui.notify(message(e), "warning"); }
    },
  });
  pi.registerCommand("jobs", {
    description: "List last 30 jobs for this project",
    async handler(_args, ctx) {
      try {
        const jobs: Job[] = await request(w, "jobs");
        ctx.ui.notify(jobs.map(summary).join("\n") || "No jobs", "info");
      } catch (e) { ctx.ui.notify(message(e), "error"); }
    },
  });
  pi.registerCommand("job", {
    description: "submit <command> | log <id> | status <id> | stop <id>",
    async handler(args, ctx) {
      const parts = args.trim().match(/^(submit|log|status|stop)\s+([\s\S]+)$/);
      if (!parts) return ctx.ui.notify("/job submit <command> | log/status/stop <id>", "warning");
      const [, op, value] = parts;
      const id = op === "submit" ? Date.now().toString(16).padStart(12, "0") + randomBytes(2).toString("hex") : value;
      if (!/^[0-9a-f]{16}$/.test(id)) return ctx.ui.notify("Invalid job ID", "error");
      if (op === "stop" && !await ctx.ui.confirm("Send SIGTERM?", w.name + " · " + id)) return;
      if (op === "submit") ctx.ui.notify("Submitting " + id + " · check /jobs if disconnected", "info");
      try {
        const job: Job = await request(w, op, { id, command: op === "submit" ? value : undefined });
        ctx.ui.notify(summary(job) + (job.tail ? "\n" + clean(job.tail) : ""), "info");
      } catch (e) { ctx.ui.notify(id + " · " + message(e), "error"); }
    },
  });
}
