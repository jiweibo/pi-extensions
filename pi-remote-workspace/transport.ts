// Shared by the Node launcher and the Pi extension. OpenSSH owns authentication and multiplexing.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
export const configPath = resolve(process.env.PIW_CONFIG || join(homedir(), ".config/pi-remote/workspaces.json"));
export const stateDir = resolve(process.env.PIW_STATE || join(homedir(), ".pi/rw"));
export type Target = {
  host: string; root: string; conda?: { script: string; env: string };
  agents?: boolean; gpuSeconds?: number;
};
export type Config = {
  defaultProject: string; projects: Record<string, Target>; multiplex?: boolean; sshConfig?: string;
};
const alias = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/;
const validPath = (s: string) => typeof s === "string" && /^\//.test(s) && !/[\x00-\x1f\x7f]/.test(s);
export function loadConfig(path = configPath): Config {
  const c: Config = JSON.parse(readFileSync(path, "utf8"));
  if (!c?.projects || Array.isArray(c.projects) || typeof c.defaultProject !== "string" ||
      !Object.hasOwn(c.projects, c.defaultProject)) throw Error("defaultProject must name a project");
  if (c.sshConfig !== undefined && !validPath(c.sshConfig)) throw Error("sshConfig must be an absolute local path");
  if (c.multiplex !== undefined && typeof c.multiplex !== "boolean") throw Error("Invalid multiplex");
  for (const [name, p] of Object.entries(c.projects)) {
    if (!alias.test(name) || !p || typeof p.host !== "string" ||
        !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(p.host) ||
        !validPath(p.root) || posix.resolve(p.root) === "/") throw Error("Invalid name, host or root for " + name);
    p.root = posix.resolve(p.root);
    const t = p.gpuSeconds ?? 0;
    if (!Number.isInteger(t) || (t !== 0 && (t < 3 || t > 3600)) ||
        (p.agents !== undefined && typeof p.agents !== "boolean")) throw Error("Invalid gpuSeconds or agents for " + name);
    if (p.conda !== undefined && (!p.conda || typeof p.conda.script !== "string" ||
        !validPath(p.conda.script.replace(/^~\//, "/")) || typeof p.conda.env !== "string" ||
        !(alias.test(p.conda.env) || validPath(p.conda.env)))) throw Error("Invalid conda for " + name);
  }
  return c;
}

export function workspace(c: Config, name: string, state = stateDir) {
  if (!Object.hasOwn(c.projects, name)) throw Error("Unknown project: " + name);
  const target = c.projects[name]!;
  const key = createHash("sha256").update(JSON.stringify([name, target.host, target.root])).digest("hex").slice(0, 20);
  const dir = join(state, name + "-" + key);
  return { ...target, name, key, cwd: join(dir, "cwd"), sessions: join(dir, "sessions"),
    multiplex: c.multiplex !== false, sshConfig: c.sshConfig, sockets: join(state, "cm") };
}
export type Workspace = ReturnType<typeof workspace>;

export function sshArgs(w: Workspace) {
  const args = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oClearAllForwardings=yes",
    "-oForwardAgent=no", "-oForwardX11=no", "-oConnectTimeout=8", "-oServerAliveInterval=15", "-oServerAliveCountMax=3"];
  if (w.sshConfig) args.push("-F", w.sshConfig);
  if (w.multiplex) {
    mkdirSync(w.sockets, { recursive: true, mode: 0o700 });
    chmodSync(w.sockets, 0o700);
    const hash = createHash("sha256").update(JSON.stringify([w.host, w.sshConfig])).digest("hex").slice(0, 10);
    const socket = join(w.sockets, hash + "-%C");
    if (Buffer.byteLength(socket) + 38 > 85) throw Error("ControlPath too long. Shorten PIW_STATE or set multiplex=false.");
    args.push("-oControlMaster=auto", "-oControlPersist=120", "-oControlPath=" + socket);
  } else args.push("-oControlMaster=no", "-oControlPath=none");
  return [...args, "--", w.host];
}

// Only the fixed worker source appears in the SSH command. All variable input travels on stdin.
const worker = readFileSync(join(here, "worker.py"), "utf8");
const program = "python3 -I -c '" + worker.replaceAll("'", "'\\''") + "'";
type CallOptions = { signal?: AbortSignal; timeout?: number; onData?: (b: Buffer) => void };
export function request(w: Workspace, op: string, data: Record<string, unknown> = {}, opts: CallOptions = {}): Promise<any> {
  const payload = JSON.stringify({ op, data, key: w.key, root: w.root, conda: w.conda, agents: w.agents !== false });
  return new Promise((ok, fail) => {
    opts.signal?.throwIfAborted();
    const child = spawn("ssh", [...sshArgs(w), program], { stdio: "pipe" });
    const streaming = op === "shell";
    const chunks: Buffer[] = [];
    let stderr = "", size = 0, failure: Error | undefined;
    const stop = (why: string) => { failure ??= Error(why); child.kill("SIGKILL"); };
    const abort = () => stop("aborted");
    opts.signal?.addEventListener("abort", abort, { once: true });
    const limit = opts.timeout ?? (streaming ? 0 : 30);
    const timer = limit > 0 ? setTimeout(() => stop("timeout:" + limit), Math.min(2147483647, limit * 1000)) : undefined;
    child.on("error", err => { failure = err; });
    child.stdin.on("error", err => { failure ??= err; });
    child.stdout.on("data", (b: Buffer) => {
      if (streaming) opts.onData?.(b);
      else if ((size += b.length) > 32 * 1024 * 1024) stop("Remote response exceeds 32 MiB");
      else chunks.push(b);
    });
    child.stderr.on("data", (b: Buffer) => {
      if (streaming) opts.onData?.(b);
      stderr = (stderr + b.toString()).slice(-1800);
    });
    child.on("close", code => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
      if (failure) return fail(failure);
      if (streaming) return ok({ exitCode: code });
      if (code !== 0) return fail(Error("SSH " + w.host + " (" + code + "): " + stderr.trim()));
      try { ok(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { fail(Error("Invalid remote response. Check ssh login banners or shell startup output.")); }
    });
    child.stdin.end(payload);
  });
}
