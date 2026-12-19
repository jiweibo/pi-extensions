#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configPath, here, loadConfig, request, sshArgs, stateDir, workspace } from "./transport.ts";

const help = `piw [--project NAME | --host SSH_ALIAS] [--new | -c | -r] [--model ID]
    [--thinking LEVEL] [--tui-mode regular|fullscreen] [--offline]
piw --list | --doctor [--project NAME] | --local [Pi options]
Use /ws to switch projects. Each target resumes its own most recent session.
Config: ${configPath}`;

function launch(args: string[], cwd: string, env = process.env) {
  return new Promise<number>((resolve, reject) => {
    const child = spawn("pi", args, { stdio: "inherit", cwd, env });
    const noop = () => {};
    process.on("SIGINT", noop); // terminal sends Ctrl+C directly to Pi
    child.once("error", reject);
    child.once("close", code => { process.off("SIGINT", noop); resolve(code ?? 1); });
  });
}

async function main(args: string[]) {
  if (args[0] === "--local") return launch(args.slice(1), process.cwd());
  if (args.includes("-h") || args.includes("--help")) { console.log(help); return 0; }
  const c = loadConfig();
  let name = c.defaultProject, doctor = false, mode = "-c";
  const piArgs: string[] = [];
  const names = Object.keys(c.projects);
  const take = () => {
    const v = args.shift();
    if (!v || v.startsWith("-") || v.startsWith("@")) throw Error("Missing or invalid option value");
    return v;
  };
  while (args.length) {
    const arg = args.shift()!;
    if (arg === "--list") {
      for (const n of names) console.log(n === c.defaultProject ? "*" : " ", n, c.projects[n].host, c.projects[n].root);
      return 0;
    } else if (arg === "--project" || arg === "-p") name = take();
    else if (arg === "--host") {
      const host = take(), matches = names.filter(n => c.projects[n].host === host);
      if (matches.length !== 1) throw Error("Choose --project. Matches: " + matches.join(", "));
      name = matches[0]!;
    } else if (arg === "--doctor") doctor = true;
    else if (arg === "--new") mode = "";
    else if (arg === "-r" || arg === "--resume") mode = "-r";
    else if (arg === "-c" || arg === "--continue") mode = "-c";
    else if (["--model", "--provider", "--thinking", "--tui-mode"].includes(arg)) piArgs.push(arg, take());
    else if (arg === "--offline") piArgs.push(arg);
    else throw Error("Unknown option " + arg + "\n" + help);
  }
  for (;;) {
    const w = workspace(c, name);
    // Only the read-only startup probe can fall back; never replay commands or writes.
    const probe = () => request(w, "probe");
    const info = await probe().catch(err => {
      if (!w.multiplex || !/ControlPath too long|muxclient: socket\(\):|unix_listener:|ControlPath too long for Unix domain socket/.test(err.message)) throw err;
      console.error("[piw] Control socket unavailable. Using independent SSH connections for this session.");
      w.multiplex = false;
      return probe();
    });
    console.error(`[piw] ${name} → ${w.host}:${w.root} · AGENTS ${info.agents === null ? "off/missing" : "loaded"} · conda ${w.conda?.env || "off"}`);
    if (doctor) {
      console.log("Session dir:", w.sessions);
      if (w.multiplex) {
        const cm = spawnSync("ssh", ["-O", "check", ...sshArgs(w)], { encoding: "utf8", timeout: 4000 });
        console.log("OpenSSH master:", cm.status === 0 ? "active" : "unavailable (check ControlPath and permissions)");
      } else console.log("OpenSSH master: disabled");
      return 0;
    }
    for (const dir of [w.cwd, w.sessions]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = mkdtempSync(join(stateDir, "launch-")), next = join(tmp, "next");
    try {
      // Share the startup probe with Pi without exporting AGENTS.md in the environment.
      const launchFile = join(tmp, "workspace.json");
      writeFileSync(launchFile, JSON.stringify({ w, names, next, agents: info.agents }), { mode: 0o600 });
      const code = await launch(["--no-approve", "--no-extensions", "--no-builtin-tools", "--no-mcp",
        "--no-skills", "--no-prompt-templates", "--no-context-files", "-e", join(here, "index.ts"),
        "--session-dir", w.sessions, ...piArgs, ...(mode ? [mode] : [])],
        w.cwd, { ...process.env, PIW_LAUNCH: launchFile });
      if (code || !existsSync(next)) return code;
      name = readFileSync(next, "utf8");
      mode = "-c";
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
}
main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(err => {
  console.error("[piw]", err.message); process.exitCode = 1;
});
