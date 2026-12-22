import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin, posix } from "node:path";

type Target = { host: string; root: string; python?: string };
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
        (target.python !== undefined && (typeof target.python !== "string" || !target.python || /[\x00-\x1f\x7f]/.test(target.python))) ||
        posix.resolve(target.root) === "/" || Object.keys(target).some(k => k !== "host" && k !== "root" && k !== "python"))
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
export function sshArgs(w: Workspace, batchMode = true) {
  return ["-T", "-oBatchMode=" + (batchMode ? "yes" : "no"), "-oStrictHostKeyChecking=yes", "-oClearAllForwardings=yes",
    "-oForwardAgent=no", "-oForwardX11=no", "-oConnectTimeout=8", "-oConnectionAttempts=1",
    // The extension owns the outer password retry (three attempts in index.ts).
    // Keep one OpenSSH prompt so those limits do not multiply.
    "-oNumberOfPasswordPrompts=1", "-oServerAliveInterval=15",
    "-oServerAliveCountMax=3", "--", w.host];
}

// Only the fixed worker is passed as a command. All variable input travels over stdin.
type CallOptions = { signal?: AbortSignal; timeout?: number; onData?: (b: Buffer) => void; password?: string; monitor?: SshMonitor };
type Operation = "probe" | "shell" | "ls" | "read" | "write";

export type SshAuthCheck = "ready" | "password";

/** Options for the preflight authentication probe. `timeout` is in seconds. */
export type SshCheckOptions = { signal?: AbortSignal; timeout?: number };

export const DEFAULT_SSH_CHECK_TIMEOUT = 12;

export type SshFailureKind = "cancelled" | "timeout" | "spawn" | "host-key" | "auth-password" | "auth-key" | "network" | "protocol" | "remote" | "unknown";

/** A classified failure from the local OpenSSH authentication probe. */
export class SshCheckError extends Error {
  readonly kind: SshFailureKind;
  readonly host: string;
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(
    kind: SshFailureKind,
    host: string,
    exitCode: number | null,
    stderr: string,
    message?: string,
    options?: ErrorOptions,
  ) {
    super(message ?? `SSH ${host} failed${exitCode === null ? "" : ` (${exitCode})`}: ${stderr.trim()}`.trim(), options);
    this.name = "SshCheckError";
    this.kind = kind;
    this.host = host;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export function passwordAuthRequired(stderr: string) {
  if (/permission denied,?\s*please try again/i.test(stderr)) return true;
  const methods = /permission denied\s*\(([^)]*)\)/i.exec(stderr)?.[1] ?? "";
  return methods.split(",").some(method => /password|keyboard-interactive/i.test(method));
}

export function classifySshFailure(stderr: string, exitCode: number | null = null): SshFailureKind {
  if (/host key verification failed|remote host identification has changed|offending .* key/i.test(stderr)) return "host-key";
  if (passwordAuthRequired(stderr)) return "auth-password";
  if (/permission denied|authentication failed|too many authentication failures|no supported authentication methods/i.test(stderr)) return "auth-key";
  if (/could not resolve hostname|timed out|connection refused|no route to host|network is unreachable|kex_exchange_identification|connection (?:to .* )?(?:closed|reset)|broken pipe|server .* not responding/i.test(stderr)) return "network";
  if (/no matching .* found|protocol error|invalid format/i.test(stderr)) return "protocol";
  if (exitCode !== null) return "remote";
  return "unknown";
}

function askpass(password: string) {
  const dir = mkdtempSync(pathJoin(tmpdir(), "pi-remote-askpass-"));
  const path = pathJoin(dir, "askpass");
  try {
    writeFileSync(path, "#!/bin/sh\nprintf '%s' \"$PI_REMOTE_SSH_PASSWORD\"\n", { mode: 0o700 });
    chmodSync(path, 0o700);
  } catch (error) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* preserve the original creation error */ }
    throw error;
  }
  let cleaned = false;
  return {
    path,
    env: { ...process.env, DISPLAY: process.env.DISPLAY || "pi-remote-workspace", SSH_ASKPASS: path,
      SSH_ASKPASS_REQUIRE: "force", PI_REMOTE_SSH_PASSWORD: password },
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort during process teardown */ }
    },
  };
}

/** Check authentication before starting the remote worker. A password is never sent as a CLI argument. */
export function checkSsh(w: Workspace, password?: string, options: SshCheckOptions = {}): Promise<SshAuthCheck> {
  return new Promise((ok, fail) => {
    const timeout = Number.isFinite(options.timeout) && (options.timeout ?? 0) > 0
      ? options.timeout!
      : DEFAULT_SSH_CHECK_TIMEOUT;
    let helper: ReturnType<typeof askpass> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error, result?: SshAuthCheck) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
      helper?.cleanup();
      if (error) fail(error);
      else ok(result!);
    };
    const terminate = () => {
      if (!child) return undefined;
      try { child.kill("SIGTERM"); } catch { /* process may have exited between close and kill */ }
      return setTimeout(() => {
        try { child?.kill("SIGKILL"); } catch { /* best effort */ }
      }, 250);
    };
    function stop(error: Error) {
      if (settled) return;
      const forceKill = terminate();
      finish(error);
      // finish() clears timers that existed before settlement. Install this one
      // afterwards so a child that ignores SIGTERM is still reaped.
      killTimer = forceKill;
    }
    function abort() {
      stop(new SshCheckError("cancelled", w.host, null, stderr, `SSH ${w.host} check aborted`));
    }
    if (options.signal?.aborted) return stop(new SshCheckError("cancelled", w.host, null, "", `SSH ${w.host} check aborted`));
    try {
      helper = password === undefined ? undefined : askpass(password);
      child = spawn("ssh", [...sshArgs(w, password === undefined), "true"], {
        stdio: ["ignore", "ignore", "pipe"], env: helper?.env,
      });
    } catch (error) {
      return finish(new SshCheckError("spawn", w.host, null, String(error), `SSH ${w.host} could not start: ${String(error)}`, { cause: error }));
    }
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) return abort();
    timer = setTimeout(() => stop(new SshCheckError("timeout", w.host, null, stderr,
      `SSH ${w.host} check timed out after ${timeout}s`)), Math.min(2_147_483_647, Math.max(1, timeout * 1000)));
    child.on("error", error => stop(new SshCheckError("spawn", w.host, null, String(error),
      `SSH ${w.host} failed to start: ${String(error)}`, { cause: error })));
    child.stderr?.on("data", (b: Buffer) => { stderr = (stderr + b.toString()).slice(-1800); });
    child.on("close", code => {
      if (settled) {
        if (killTimer) clearTimeout(killTimer);
        return;
      }
      if (code === 0) return finish(undefined, "ready");
      if (passwordAuthRequired(stderr)) return finish(undefined, "password");
      const kind = classifySshFailure(stderr, code);
      finish(new SshCheckError(kind, w.host, code, stderr, `SSH ${w.host} (${code}): ${stderr.trim()}`.trim()));
    });
  });
}

export type SshHealth = "ready" | SshFailureKind;
export type SshMonitor = ReturnType<typeof monitorSsh>;

// One SSH process per operation. A quiet workspace has no open channel whose
// keepalives could tell us the host is gone. Reuse the bounded "true" probe.
export function monitorSsh(w: Workspace, password: string | undefined, update: (state: SshHealth) => void) {
  let timer: ReturnType<typeof setTimeout>;
  let pending: AbortController | undefined;
  let stopped = false;
  let sequence = 0, latest = 0;
  function schedule() {
    timer = setTimeout(check, 15_000).unref();
  }
  function observe() {
    const id = ++sequence;
    return (state: SshHealth | "verify") => {
      // An older operation or probe must not undo a newer result.
      if (stopped || id <= latest || state === "cancelled") return;
      if (state === "verify") return void check();
      latest = id;
      clearTimeout(timer);
      pending?.abort();
      pending = undefined;
      // Don't repeatedly submit a rejected credential in the background.
      if (state !== "auth-password" && state !== "auth-key") schedule();
      update(state);
    };
  }
  async function check() {
    if (stopped || pending) return;
    clearTimeout(timer);
    const report = observe();
    const controller = new AbortController();
    pending = controller;
    let state: SshHealth;
    try {
      const auth = await checkSsh(w, password, { signal: controller.signal, timeout: 8 });
      state = auth === "ready" ? "ready" : "auth-password";
    } catch (error) {
      state = error instanceof SshCheckError ? error.kind : "unknown";
    }
    if (controller.signal.aborted) return;
    pending = undefined;
    report(state);
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
    pending?.abort();
  }
  schedule();
  return { observe, check, stop };
}

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function remoteWorkerCommand(worker: string, w: Pick<Workspace, "root" | "python">) {
  const root = w.root;
  const candidates = [
    w.python,
    `${root}/.venv/bin/python3`, `${root}/.venv/bin/python`,
    `${root}/venv/bin/python3`, `${root}/venv/bin/python`,
    `${root}/.env/bin/python3`, `${root}/.env/bin/python`,
    "python3", "python",
  ].filter((candidate): candidate is string => Boolean(candidate));
  const checks = candidates.map((candidate, index) => {
    const quoted = shellQuote(candidate);
    return `${index === 0 ? "if" : "elif"} ${quoted} -c "import sys; raise SystemExit(sys.version_info[0] != 3)" >/dev/null 2>&1; then py=${quoted};`;
  });
  const source = shellQuote(worker);
  return [
    checks.join(" "),
    `else echo "pi-remote-workspace: Python 3 not found. Checked the configured python, root .venv, root venv, root .env and PATH. Install Python 3 or set python to an executable path in workspaces.json." >&2; exit 127; fi;`,
    `exec \"$py\" -I -c ${source}`,
  ].join(" ");
}

export function request(w: Workspace, op: Operation, data: Record<string, unknown> = {}, opts: CallOptions = {}): Promise<any> {
  const payload = JSON.stringify({ op, data, root: w.root });
  return new Promise((ok, fail) => {
    opts.signal?.throwIfAborted();
    const worker = readFileSync(new URL("./worker.py", import.meta.url), "utf8");
    const program = remoteWorkerCommand(worker, w);
    const report = opts.monitor?.observe();
    const helper = opts.password === undefined ? undefined : askpass(opts.password);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn("ssh", [...sshArgs(w, opts.password === undefined), program], {
        stdio: "pipe", env: helper?.env,
      });
    } catch (error) {
      helper?.cleanup();
      report?.("spawn");
      fail(error);
      return;
    }
    const streaming = op === "shell";
    const chunks: Buffer[] = [];
    let stderr = "", size = 0, failure: Error | undefined, stdinFailure: Error | undefined;
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (why: string) => {
      if (failure) return;
      failure = Error(why);
      helper?.cleanup();
      if (!streaming) {
        child.kill("SIGKILL");
        return;
      }
      // EOF on this command's channel asks the worker to stop its own group.
      // Leave SSH alive for the TERM/KILL grace period and the exit status.
      child.stdin.end();
      cancelTimer = setTimeout(() => {
        child.kill("SIGKILL");
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }, 3000);
    };
    const abort = () => stop("aborted");
    opts.signal?.addEventListener("abort", abort, { once: true });
    const limit = opts.timeout ?? (streaming ? 0 : 30);
    const timer = limit > 0 ? setTimeout(() => {
      if (!failure && !streaming) report?.("verify");
      stop("timeout:" + limit);
    }, Math.min(2147483647, limit * 1000)) : undefined;
    child.on("error", err => {
      if (!failure) report?.("spawn");
      failure ??= err;
      helper?.cleanup();
    });
    child.stdin.on("error", err => { stdinFailure ??= err; });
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
      clearTimeout(cancelTimer);
      opts.signal?.removeEventListener("abort", abort);
      helper?.cleanup();
      if (cancelTimer && code !== 130)
        opts.onData?.(Buffer.from("\n[SSH " + w.host + "] 未确认远端进程组已停止，请检查远端任务。\n"));
      if (failure) return fail(failure);
      // A remote command can itself exit 255. Only trust an SSH diagnostic
      // or a separate check, never retry the user's operation.
      if (code === 255 || code === null) {
        const kind = classifySshFailure(stderr, code);
        report?.(kind === "remote" || kind === "unknown" ? "verify" : kind);
      } else {
        report?.("ready");
      }
      if (streaming) return ok({ exitCode: code });
      if (code !== 0) return fail(Error("SSH " + w.host + " (" + code + "): " + stderr.trim()));
      if (stdinFailure) return fail(stdinFailure);
      try { ok(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { fail(Error("Invalid remote response. Check ssh login banners or shell startup output.")); }
    });
    // Shell requests reserve stdin after the JSON line for cancellation.
    if (streaming) child.stdin.write(payload + "\n");
    else child.stdin.end(payload);
  });
}
