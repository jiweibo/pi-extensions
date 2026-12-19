// Based on Pi 1.10.0 packages/coding-agent/examples/extensions/ssh.ts (MIT).
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createBashTool, createEditTool, createReadTool, createWriteTool,
  type BashOperations, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import { request, type Workspace } from "./transport.ts";

type Launch = { w: Workspace; names: string[]; next: string; agents: string | null };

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

export default function register(pi: ExtensionAPI) {
  if (!process.env.PIW_LAUNCH) throw Error("Run piw. Do not install index.ts as a global extension.");
  const { w, names, next, agents }: Launch = JSON.parse(readFileSync(process.env.PIW_LAUNCH, "utf8"));
  remoteTools(pi, w);

  pi.on("session_before_switch", (event, ctx) => {
    if (event.targetSessionFile && dirname(resolve(event.targetSessionFile)) !== w.sessions) {
      ctx.ui.notify("Use /ws to switch projects.", "warning");
      return { cancel: true };
    }
  });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.sessionManager.getSessionDir() !== w.sessions || ctx.cwd !== w.cwd) {
      ctx.ui.notify("Workspace/session mismatch. Restart piw.", "error");
      return ctx.shutdown();
    }
    pi.setActiveTools(["read", "write", "edit", "bash"]);
    if (ctx.mode !== "tui") return;
    const status = w.name + " · " + w.host + ":" + w.root + (w.conda ? " [" + w.conda.env + "]" : "");
    ctx.ui.setStatus("workspace", "SSH " + w.name + " · " + w.host);
    ctx.ui.notify("Remote Workspace · " + status + " · /ws", "info");
    ctx.ui.addAutocompleteProvider(current => completion(w, current));
  });
  pi.on("before_agent_start", event => {
    const prompt = event.systemPromptOptions;
    prompt.cwd = w.root;
    prompt.contextFiles = agents === null ? [] : [{ path: posix.join(w.root, "AGENTS.md"), content: agents }];
    prompt.sections.remote_workspace = "SSH host " + w.host + ". Files and bash operate remotely. " +
      "Read @path references with read using project-relative paths. Each bash call starts a new shell.";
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
}
