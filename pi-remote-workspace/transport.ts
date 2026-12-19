import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";

type Target = { host: string; root: string };
export type Config = Record<string, Target>;
export type Workspace = Target & { name: string };

export function loadConfig(path: string): Config {
  const config: Config = JSON.parse(readFileSync(path, "utf8"));
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw Error("Expected a map of workspace names in " + path);
  for (const [name, target] of Object.entries(config)) {
    if (name === "local" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(name) ||
        !target || typeof target.host !== "string" ||
        !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(target.host) ||
        typeof target.root !== "string" || !target.root.startsWith("/") || /[\x00-\x1f\x7f]/.test(target.root) ||
        posix.resolve(target.root) === "/" || Object.keys(target).some(k => k !== "host" && k !== "root"))
      throw Error("Invalid workspace " + name + " in " + path + ". Use host and absolute root. 'local' is reserved.");
    target.root = posix.resolve(target.root);
  }
  return config;
}

export function workspace(config: Config, name: string): Workspace {
  if (!Object.hasOwn(config, name)) throw Error("Unknown workspace: " + name);
  return { name, ...config[name] };
}

// OpenSSH owns identities, ports, jump hosts and connection sharing.
export function sshArgs(w: Workspace) {
  return ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oClearAllForwardings=yes",
    "-oForwardAgent=no", "-oForwardX11=no", "-oConnectTimeout=8", "-oServerAliveInterval=15",
    "-oServerAliveCountMax=3", "--", w.host];
}

// Only the fixed worker is passed as a command. All variable input travels over stdin.
type CallOptions = { signal?: AbortSignal; timeout?: number; onData?: (b: Buffer) => void };
type Operation = "probe" | "shell" | "ls" | "read" | "write";
export function request(w: Workspace, op: Operation, data: Record<string, unknown> = {}, opts: CallOptions = {}): Promise<any> {
  const payload = JSON.stringify({ op, data, root: w.root });
  return new Promise((ok, fail) => {
    opts.signal?.throwIfAborted();
    const worker = readFileSync(new URL("./worker.py", import.meta.url), "utf8");
    const program = "python3 -I -c '" + worker.replaceAll("'", "'\\''") + "'";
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
