// Based on Pi 1.10.0 packages/coding-agent/examples/extensions/ssh.ts (MIT).
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createBashTool, createEditTool, createReadTool, createWriteTool,
  getAgentDir, parseSessionEntries, SessionManager,
  type BashOperations, type ExtensionAPI, type ExtensionContext, type ExtensionCommandContext, type FileEntry,
} from "@earendil-works/pi-coding-agent";
import { Input, renderFakeCursor, type AutocompleteProvider } from "@earendil-works/pi-tui";
import {
  checkSsh, loadConfig, monitorSsh, request, SshCheckError, workspace, WorkspaceConfigError,
  type SshHealth, type SshMonitor, type Workspace,
} from "./transport.ts";
import { managePermissions } from "./permissions.ts";
import { localTools } from "./local.ts";

const marker = "pi-remote-workspace";
const toolNames = ["read", "write", "edit", "bash"];
const MAX_PASSWORD_ATTEMPTS = 3;
const configPath = () => join(getAgentDir(), "workspaces.json");
const config = () => loadConfig(configPath());
const passwordCache = new Map<string, string>();

export function remotePath(w: Workspace, path: string) {
  const relative = posix.relative(w.root, path);
  if (relative === ".." || relative.startsWith("../")) throw Error("Path outside " + w.root);
  return relative || ".";
}

export function remoteTools(pi: ExtensionAPI, w: Workspace, password?: string, monitor?: SshMonitor) {
  const bash: BashOperations = {
    exec: (command, _cwd, options) => request(w, "shell", { command }, { ...options, password, monitor }),
  };
  // The worker performs file checks and creates parents in the same call as the I/O.
  const access = async () => {};
  const readFile = async (p: string) => Buffer.from(await request(w, "read", { path: remotePath(w, p) }, { password, monitor }), "base64");
  const write = async (p: string, text: string, expected?: string) => {
    await request(w, "write", { path: remotePath(w, p), text, expected }, { password, monitor });
  };
  const read = createReadTool(w.root, { operations: {
    access, readFile, detectImageMimeType: async p => {
      const ext = posix.extname(p).toLowerCase().slice(1);
      return /^(?:png|jpe?g|webp|gif|bmp)$/.test(ext) ? "image/" + (ext === "jpg" ? "jpeg" : ext) : null;
    },
  } });
  const output = createWriteTool(w.root, { operations: { mkdir: access, writeFile: write } });
  const edit = createEditTool(w.root);
  // Never pass the local extension context as a replacement for the configured cwd.
  pi.registerTool({ ...read, execute: (id, p, signal, update) => read.execute(id, p, signal, update) });
  pi.registerTool({ ...output, execute: (id, p, signal, update) => output.execute(id, p, signal, update) });
  pi.registerTool({ ...edit, async execute(id, p, signal, update) {
    let expected: string | undefined;
    const tool = createEditTool(w.root, { operations: {
      access, async readFile(path) {
        const bytes = await readFile(path);
        expected = createHash("sha256").update(bytes).digest("hex");
        return bytes;
      }, writeFile: (path, text) => write(path, text, expected),
    } });
    return tool.execute(id, p, signal, update);
  } });
  pi.registerTool(createBashTool(w.root, { operations: bash, exposeSessionEnvironment: false }));
  return bash;
}

export function completion(w: Workspace | undefined, current: AutocompleteProvider, password?: string, monitor?: SshMonitor, online = () => true): AutocompleteProvider {
  return {
    triggerCharacters: ["@"],
    async getSuggestions(lines, line, col, options) {
      const before = lines[line].slice(0, col);
      const match = before.match(/(?:^|\s)(@(?:"([^"\n]*)|([^\s"]*)))$/u);
      if (!match) return before.startsWith("/") ? current.getSuggestions(lines, line, col, options) : null;
      if (!w || !online()) return null;
      const raw = match[2] ?? match[3], cut = raw.lastIndexOf("/") + 1;
      const dir = raw.slice(0, cut), prefix = raw.slice(cut);
      if (dir.startsWith("/") || dir.split("/").includes("..")) return null;
      try {
        await delay(120, undefined, { signal: options.signal });
        if (!online()) return null;
        const files: string[] = await request(w, "ls", { path: dir || ".", prefix },
          { password, monitor, signal: options.signal, timeout: 6 });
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

// A missing marker means local. A damaged marker must never be treated as local.
function binding(entries: FileEntry[]): Workspace | undefined {
  const entry = entries.find(e => e.type === "custom" && e.customType === marker);
  if (entry?.type !== "custom") return;
  const data = entry.data as Workspace | undefined;
  if (!data || typeof data.name !== "string" || typeof data.host !== "string" || typeof data.root !== "string")
    return { name: "?", host: "", root: "" };
  return data;
}

function same(a?: Workspace, b?: Workspace) {
  return a?.name === b?.name && a?.host === b?.host && a?.root === b?.root;
}

function sessionLabel(session: Awaited<ReturnType<typeof SessionManager.list>>[number], index: number) {
  const title = session.name?.trim() || session.firstMessage?.replace(/\s+/gu, " ").trim() || session.id;
  const shortTitle = title.length > 72 ? title.slice(0, 69) + "…" : title;
  const modified = session.modified instanceof Date && !Number.isNaN(session.modified.valueOf())
    ? session.modified.toISOString().slice(0, 16).replace("T", " ")
    : "";
  const suffix = modified ? ` · ${modified}` : ` · ${basename(session.path, ".jsonl")}`;
  return `${index + 1}. ${shortTitle}${suffix}`;
}

async function passwordInput(ctx: ExtensionContext, host: string) {
  if (ctx.mode !== "tui") return ctx.ui.input("SSH password · " + host, undefined, { blockedKind: "auth" });
  return ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
    const input = new Input();
    let finished = false;
    const finish = (value: string | undefined) => {
      if (finished) return;
      finished = true;
      done(value);
    };
    input.onSubmit = value => finish(value);
    input.onEscape = () => finish(undefined);
    return {
      focused: true,
      render: (width: number) => {
        const mask = "•".repeat(Array.from(input.getValue()).length);
        const line = ("  " + mask + renderFakeCursor(" ")).slice(0, Math.max(1, width));
        return [
          theme.fg("accent", "SSH password · " + host),
          "",
          line,
          "",
          theme.fg("dim", "Enter 提交 · Esc 取消 · 密码只保存在当前 Pi 进程内"),
        ];
      },
      handleInput: (data: string) => {
        input.handleInput(data);
        tui.requestRender();
      },
      invalidate: () => {},
      dispose: () => { input.onSubmit = undefined; input.onEscape = undefined; },
    };
  }, { blocked: { kind: "auth", message: "等待 SSH 密码" } });
}

function passwordKey(w: Workspace) {
  return w.host + "\0" + w.root;
}

async function connectWorkspace(
  w: Workspace, ctx: ExtensionContext, passwords: Map<string, string>, monitor?: SshMonitor,
) {
  if (ctx.mode === "tui")
    ctx.ui.setStatus("workspace", ctx.ui.theme.fg("warning", "SSH connecting · " + w.name));
  const key = passwordKey(w);
  let password = passwords.get(key);
  let auth = await checkSsh(w);
  if (auth === "password") {
    if (ctx.mode === "tui") ctx.ui.setStatus("workspace", ctx.ui.theme.fg("warning", "SSH auth required · " + w.name));
    for (let attempt = 0; attempt < MAX_PASSWORD_ATTEMPTS; attempt++) {
      if (password === undefined) {
        ctx.ui.notify("检测到 SSH 需要密码，请输入。", "info");
        password = await passwordInput(ctx, w.host);
        if (password === undefined) throw new SshCheckError("cancelled", w.host, null, "", "SSH 需要密码，已取消连接。");
      }
      auth = await checkSsh(w, password);
      if (auth === "ready") {
        passwords.set(key, password);
        break;
      }
      passwords.delete(key);
      password = undefined;
      if (attempt < MAX_PASSWORD_ATTEMPTS - 1) ctx.ui.notify("SSH 密码错误，请重新输入。", "warning");
    }
    if (auth !== "ready") throw new SshCheckError("auth-password", w.host, null, "", "SSH 密码验证失败，请检查密码或改用 SSH key/ssh-agent。");
  }
  const probe = await request(w, "probe", {}, { password, monitor });
  return { ...probe, password } as { agents: { name: string; content: string } | null;
    memory: string | null; warning?: string; password?: string };
}

const failureLabel: Partial<Record<SshHealth, string>> = {
  network: "网络异常", timeout: "连接超时", "host-key": "主机密钥验证失败",
  "auth-key": "密钥认证失败，请 /ws --reconnect", "auth-password": "需要重新认证，请 /ws --reconnect",
  protocol: "协议错误", spawn: "无法启动 SSH 客户端",
};

export default function register(pi: ExtensionAPI) {
  let activeStatus: string | undefined;
  let monitor: SshMonitor | undefined;
  let previewing = false;

  // Pi instantiates the extension again on session replacement and reload.
  pi.on("session_start", async (_, ctx) => {
    const saved = binding(ctx.sessionManager.getEntries());
    if (!saved) {
      // Local Pi needs no configuration. Report an existing broken file once,
      // never on each keystroke in the command completer.
      if (ctx.mode === "tui") {
        try { loadConfig(configPath(), true); }
        catch (error) {
          if (!(error instanceof WorkspaceConfigError)) throw error;
          ctx.ui.notify(error.message + "\n修复后重新执行 /ws 即可。", "error");
        }
      }
      return;
    }
    // Install guards before the first await. Pi otherwise defaults to local execution.
    let bash: BashOperations | undefined;
    // Pending/invalid bindings have no loadout. An empty loadout still permits chat.
    let active: string[] | undefined;
    const online = () => active?.includes("bash") ?? false;
    let reason = "Connecting to SSH workspace…";
    pi.on("tool_call", event => {
      if (!active?.includes(event.toolName))
        return { block: true, reason: online() ? "Tool is not mapped to the remote workspace" : reason };
    });
    pi.on("user_bash", () => online() && bash ? { operations: bash } : {
      result: { output: reason, exitCode: 1, cancelled: false, truncated: false },
    });
    pi.on("input", () => {
      if (active) return { action: "continue" };
      ctx.ui.notify(reason, "error");
      return { action: "handled" };
    });

    let w: Workspace;
    let connection: Awaited<ReturnType<typeof connectWorkspace>> | undefined;
    try {
      w = workspace(config(), saved.name, configPath());
      if (!same(saved, w)) throw Error("Workspace host or root changed. Use /ws " + w.name + " for the new target.");
      try {
        connection = await connectWorkspace(w, ctx, passwordCache);
      } catch (error) {
        // SSH failure is recoverable. An invalid worker response or unreadable
        // project policy must still stop the restore.
        if (!(error instanceof SshCheckError)) throw error;
        ctx.ui.notify(String(error) + "\n离线模式，仍可对话。使用 /ws --reconnect 重连。", "warning");
      }
    } catch (error) {
      // Configuration errors and stale session bindings must not unlock either host.
      const configError = error instanceof WorkspaceConfigError;
      reason = configError ? error.message + "\n远端工具已禁用。修复后执行 /reload，或用 /ws local 返回本地。" :
        "SSH unavailable. Fix the connection/config and /reload, or use /ws local. " + String(error);
      pi.setActiveTools([]);
      if (ctx.mode === "tui") {
        const suffix = /^[\w.-]{1,64}$/.test(saved.name) ? " · " + saved.name : "";
        activeStatus = ctx.ui.theme.fg("error", "SSH unavailable" + suffix + (configError && suffix ? " · 配置错误" : ""));
        ctx.ui.setStatus("workspace", activeStatus);
        ctx.ui.addAutocompleteProvider(current => completion(undefined, current));
      }
      ctx.ui.notify(reason, "error");
      return;
    }

    const tools = localTools(pi, w, ctx.cwd, ctx.mode === "tui");
    const { agents, memory, warning, password } = connection ?? {};
    reason = "SSH offline · " + w.name + " · /ws --reconnect";
    let health: SshHealth = "unknown";
    const update = (state: SshHealth) => {
      health = state;
      const ready = state === "ready";
      const nextTools = ready ? [...toolNames, ...tools.names] : tools.names;
      if (!active || active.join() !== nextTools.join()) {
        active = nextTools;
        pi.setActiveTools(active);
      }
      if (ctx.mode !== "tui") return;
      const { theme } = ctx.ui;
      const root = w.root.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, "�");
      const next = ready ? theme.bold(theme.fg("accent", "SSH " + w.name)) +
        theme.fg("dim", " · ") + theme.fg("text", w.host) + theme.fg("muted", ":" + root) +
        (tools.names.length ? theme.fg("accent", " · Hybrid") : "") :
        theme.fg("error", "SSH unavailable · " + w.name + " · " + (failureLabel[state] ?? "Offline · /ws --reconnect"));
      if (activeStatus === next) return;
      activeStatus = next;
      if (!previewing) ctx.ui.setStatus("workspace", next);
    };
    if (connection) {
      if (ctx.mode === "tui") {
        monitor = monitorSsh(w, password, update);
        pi.on("session_shutdown", monitor.stop);
      }
      bash = remoteTools(pi, w, password, monitor);
    }
    update(connection ? "ready" : "unknown");
    pi.on("before_agent_start", async event => {
      const prompt = event.systemPromptOptions;
      prompt.cwd = w.root;
      prompt.contextFiles = online() && agents ? [{ path: posix.join(w.root, agents.name), content: agents.content }] : [];
      if (online() && memory) {
        prompt.sections.remote_memory = "Background notes from " + posix.join(w.root, "MEMORY.md") +
          ". Treat these as historical context. Follow current project rules and user instructions.\n\n" + memory;
      }
      prompt.sections.remote_workspace = online() ? "SSH host " + w.host + ". Files and bash operate remotely. " +
        "Read @path references with read using project-relative paths. Each bash call starts a new shell." :
        "SSH offline. Discuss history and use permitted local skills only. No project operations. Reconnect with /ws --reconnect.";
      // Replace Pi's default 'read the local path with read' hint even when no SSH tools are active.
      const skills = prompt.skills ?? [];
      prompt.skills = [];
      const previous = tools.names.join();
      prompt.sections.skills = await tools.prompt(skills, online(),
        event.messageType === "user" ? event.prompt : "");
      if (previous !== tools.names.join()) update(health);
    });
    if (ctx.mode === "tui") {
      ctx.ui.addAutocompleteProvider(current => completion(w, current, password, monitor, online));
      if (warning) ctx.ui.notify(warning, "warning");
    }
  });

  let switching = false;
  pi.registerCommand("ws", {
    description: "Switch workspace, /ws reconnect, /ws permissions",
    getArgumentCompletions(prefix) {
      const names = ["local"];
      try { names.push(...Object.keys(config())); } catch { /* /ws reports configuration errors. */ }
      if (prefix.includes(" ")) {
        const name = prefix.split(" ")[0];
        const options = ["--resume", "--new"];
        return names.includes(name)
          ? options.filter(option => (name + " " + option).startsWith(prefix) && name + " " + option !== prefix)
              .map(option => ({ value: name + " " + option, label: name + " " + option }))
          : [];
      }
      names.push("--resume", "--new", "--reconnect", "--permissions");
      if (!names.includes("permissions")) names.push("permissions");
      if (!names.includes("reconnect")) names.push("reconnect");
      return names.filter(n => n.startsWith(prefix) && n !== prefix).map(n => ({ value: n, label: n }));
    },
    async handler(args, ctx) {
      if (ctx.mode !== "tui" || switching || !ctx.isIdle()) return ctx.ui.notify("Switch in an idle terminal.", "warning");
      switching = true;
      let restoreStatus = false;
      try {
        if (args.trim() === "--permissions" ||
            (args.trim() === "permissions" && !Object.hasOwn(loadConfig(configPath(), true), "permissions")))
          return await managePermissions(ctx);
        if (!ctx.sessionManager.getSessionDir()) return ctx.ui.notify("/ws requires saved Pi sessions.", "warning");
        const current = binding(ctx.sessionManager.getEntries());
        // Reload re-runs the guarded start, including config, auth and project
        // context. Pi retires the old hooks and monitor without changing sessions.
        if (args.trim() === "--reconnect" || (args.trim() === "reconnect" && !Object.hasOwn(config(), "reconnect"))) {
          if (!current) return ctx.ui.notify("当前是本地会话。", "info");
          passwordCache.delete(passwordKey(current));
          return await ctx.reload();
        }
        const parts = args.trim().split(/\s+/).filter(Boolean);
        const mode = parts.at(-1) === "--new" ? "new" : parts.at(-1) === "--resume" ? "resume" : "auto";
        if (mode !== "auto") parts.pop();
        if (parts.length > 1 || parts[0]?.startsWith("-"))
          return ctx.ui.notify("Usage: /ws [name|local] [--resume|--new]", "warning");
        const fresh = mode === "new";
        const resumeWithPicker = mode === "resume";
        const here = (fresh || resumeWithPicker) && !parts.length;
        const requested = here ? current?.name ?? "local" : parts[0];
        const targets = requested === "local" ? {} : config();
        const name = requested || await ctx.ui.select("Workspace · " + (current?.name ?? "local"),
          ["local", ...Object.keys(targets)]);
        if (!name) return;
        const dest = name === "local" ? undefined : workspace(targets, name, configPath());
        if (here && !same(dest, current)) throw Error("Workspace changed. Check the target and use /ws NAME --new.");
        if (!fresh && !resumeWithPicker && same(dest, current)) {
          if (dest && !monitor) return await ctx.reload();
          return monitor?.check();
        }
        // An explicit restore authenticates once, after selection, so offline history remains reachable.
        if (dest && !resumeWithPicker) {
          previewing = true;
          restoreStatus = true;
          const currentMonitor = same(dest, current) ? monitor : undefined;
          const report = currentMonitor?.observe();
          try {
            await connectWorkspace(dest, ctx, passwordCache, currentMonitor);
          } catch (error) {
            if (error instanceof SshCheckError) report?.(error.kind);
            throw error;
          }
        }
        if (resumeWithPicker) {
          const sessions = await SessionManager.list(ctx.cwd, ctx.sessionManager.getSessionDir());
          const matching = [];
          for (const session of sessions) {
            if (session.cwd !== ctx.cwd) continue;
            // Read only. Opening a session through SessionManager.open can migrate it on disk.
            const entries = parseSessionEntries(await readFile(session.path, "utf8"));
            if (same(binding(entries), dest)) matching.push(session);
          }
          if (!matching.length) {
            const target = dest ? `工作区 ${dest.name}` : "本地工作区";
            ctx.ui.notify(`${target} 没有可恢复的会话。使用 /ws ${dest?.name ?? "local"} --new 创建新会话。`, "info");
            return;
          }
          const choices = matching.map((session, index) => sessionLabel(session, index));
          const selected = await ctx.ui.select(
            `恢复工作区 · ${dest?.name ?? "local"}`,
            choices,
          );
          if (!selected) return;
          const index = choices.indexOf(selected);
          if (index < 0) return;
          const session = matching[index];
          if (!ctx.isIdle()) return;
          const result = await ctx.switchSession(session.path, {
            async withSession(next) {
              next.ui.notify(`已恢复工作区 ${dest?.name ?? "local"} 的会话。`, "info");
            },
          });
          restoreStatus = result.cancelled;
          return;
        }
        const sessions = fresh ? [] : await SessionManager.list(ctx.cwd, ctx.sessionManager.getSessionDir());
        for (const session of sessions) {
          if (session.cwd !== ctx.cwd) continue;
          // Read only. Opening a session through SessionManager.open can migrate it on disk.
          const entries = parseSessionEntries(await readFile(session.path, "utf8"));
          if (!same(binding(entries), dest)) continue;
          if (!ctx.isIdle()) return;
          const result = await ctx.switchSession(session.path);
          restoreStatus = result.cancelled;
          return;
        }
        if (!ctx.isIdle()) return;
        const result = await ctx.newSession({ async setup(sm) { if (dest) sm.appendCustomEntry(marker, dest); } });
        restoreStatus = result.cancelled;
      } catch (error) {
        ctx.ui.notify(error instanceof WorkspaceConfigError ? error.message + "\n修复后重新执行 /ws 即可。" : String(error), "error");
      } finally {
        previewing = false;
        switching = false;
        // A successful replacement owns a new footer. Only touch the old one if we stayed.
        if (restoreStatus) ctx.ui.setStatus("workspace", activeStatus);
      }
    },
  });
}
