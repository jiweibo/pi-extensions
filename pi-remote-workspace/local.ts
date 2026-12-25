import { execFile } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { promisify } from "node:util";
import { getAgentDir, parseFrontmatter, parseSkillBlock, type ExtensionAPI, type Skill } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { authorize } from "./permissions.ts";
import type { Workspace } from "./transport.ts";

const skillName = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$/;
const run = promisify(execFile);
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

// Trust Pi's user scope only. A path from the model, a project or a session
// record can never select the skill directory or supply an executable path.
async function readGuide(entry: string, path: string) {
  if (path !== "SKILL.md" && (basename(entry) !== "SKILL.md" || !path.startsWith("references/") ||
      !path.endsWith(".md") || unsafe.test(path) || path.includes("\\") ||
      path.split("/").some(part => !part || part.startsWith("."))))
    throw Error("Only SKILL.md and references/*.md are available.");
  const root = await realpath(dirname(entry));
  const file = join(root, path === "SKILL.md" ? basename(entry) : path);
  // The skill directory itself may be a symlink. Never follow
  // symlinks beneath it, even if they target another file within the skill.
  if (await realpath(file) !== file) throw Error("Unexpected link in skill path");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 65536) throw Error("Expected a regular skill file up to 64 KiB");
    return await handle.readFile("utf8");
  } finally { await handle.close(); }
}

// Only inspect standard user roots. Existing skills filtered out by Pi must
// stay filtered out. Pick up newly installed entries between turns, without
// watching the filesystem or reloading the session.
function userEntries() {
  const paths = [];
  for (const dir of [join(getAgentDir(), "skills"), join(homedir(), ".agents/skills")]) {
    try {
      for (const name of readdirSync(dir)) {
        if (name.startsWith(".")) continue;
        const path = name.endsWith(".md") ? join(dir, name) : join(dir, name, "SKILL.md");
        if (existsSync(path)) paths.push(path);
      }
    } catch { /* Optional user directory. */ }
  }
  return paths;
}

type Guide = Pick<Skill, "name" | "description" | "disableModelInvocation" | "filePath">;

async function extraGuide(filePath: string) {
  try {
    const {frontmatter} = parseFrontmatter(await readGuide(filePath, "SKILL.md"));
    const {name = basename(dirname(filePath)), description} = frontmatter;
    if (typeof name === "string" && skillName.test(name) && typeof description === "string" && description.trim())
      return {name, description, filePath, disableModelInvocation:frontmatter["disable-model-invocation"] === true};
  } catch { /* Ignore incomplete installations. */ }
}

function failed(stdout: string) {
  if (/^Error:/i.test(stdout)) return true;
  if (!stdout.trimStart().startsWith("{")) return false;
  try {
    const result = JSON.parse(stdout);
    return result.ok === false || result.success === false || String(result.code) === "401";
  } catch { return false; }
}

function loginError(command: string, error: unknown) {
  const {stderr, stdout} = error as { stderr?: string; stdout?: string };
  if (/\b(401|unauthenticated|unauthorized|not logged in|login required|auth login|invalid token|token expired)\b|未登录|登录.*过期|认证失败/i.test(
    String(stderr ?? "") + String(stdout ?? ""))) {
    return Error("本机认证已失效，请在本机重新登录 " + command + " 后手动重试。不要转到 SSH。");
  }
  return Error("本机 CLI 失败，请检查应用、登录状态和输出大小。不要自动在远端重试。");
}

const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
// Conservative hints for common runtimes, not a classification of arbitrary CLI behavior.
const launcher = /^(?:[a-z]*sh|env|xargs|sudo|doas|exec|busybox|python|pypy|perl|ruby|php|lua|node(?:js)?|deno|bun|java|osascript|[mgn]?awk|tclsh|rscript|js|uvx?|npx|tsx|ts-node|run[-_]?script)(?:[\d.]+)?$/i;

function canonical(path: string) {
  try { return realpathSync(path); } catch { return path; }
}

// Resolve on demand. Never scan or probe installed programs. Drop relative
// and project PATH entries for the child as well as for its initial lookup.
function resolveProgram(command: string, cwd: string) {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,127}$/.test(command)) throw Error("Expected a local CLI name, not a path.");
  const project = canonical(cwd);
  const exclude = project !== sep && project !== canonical(homedir());
  const inProject = (path: string) => exclude &&
    (path === project || path.startsWith(project + sep));
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(dir => isAbsolute(dir) && !inProject(canonical(dir)));
  for (const dir of dirs) {
    const executable = join(dir, command);
    let file: string;
    try {
      file = realpathSync(executable);
      accessSync(file, constants.X_OK);
    } catch { continue; }
    const stat = statSync(file, {bigint:true});
    if (!stat.isFile()) continue;
    if (unsafe.test(executable) || unsafe.test(file) || inProject(file) || (stat.mode & 0o022n)) throw Error("Unsafe local program path or permissions.");
    const identity = [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(":");
    return {command, executable, file, identity, path:dirs.join(delimiter)};
  }
  throw Error("本机找不到可执行程序 " + command + "，请检查本机 PATH。不要转到 SSH。");
}

// Only offer persistence for native executables. Scripts, common launchers
// and calls using a skill directory always require an interactive decision.
function canRemember(command: string, file: string, args: string[]) {
  if (args.some(arg => /^(?:-[ce]|--eval|--exec|--command|run|exec|eval)$|\.(?:[a-z]*sh|py|[cm]?js|ts|rb|pl|php|lua|awk)$/i.test(arg))) return false;
  if (launcher.test(command) || launcher.test(basename(file))) return false;
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const magic = Buffer.alloc(4);
      readSync(fd, magic);
      // ELF, Mach-O and universal Mach-O.
      return /^(7f454c46|cffaedfe|feedfacf|cafebabe|cafebabf)$/.test(magic.toString("hex"));
    } finally { closeSync(fd); }
  } catch { return false; }
}

export function localTools(pi: ExtensionAPI, workspace: Workspace, cwd: string, interactive: boolean) {
  const initial = new Set(userEntries());
  function installed() {
    const paths = new Map<string, string>();
    for (const cmd of pi.getCommands()) {
      const name = cmd.name.slice("skill:".length);
      if (cmd.source === "skill" && cmd.name.startsWith("skill:") && cmd.sourceInfo.scope === "user" &&
          skillName.test(name) && isAbsolute(cmd.sourceInfo.path) && cmd.sourceInfo.path.endsWith(".md"))
        paths.set(name, cmd.sourceInfo.path);
    }
    return paths;
  }
  let enabled = new Map<string, string>();
  let hasSkills = installed().size > 0;
  pi.registerTool({
    name: "local_skill_read", label: "Local skill",
    description: "Read a user skill or its references/*.md. Never executes scripts.",
    parameters: Type.Object({skill:Type.String(), path:Type.Optional(Type.String())}),
    async execute(_id, {skill, path = "SKILL.md"}) {
      const entry = enabled.get(skill);
      if (!entry) throw Error("Unavailable user skill");
      return text(await readGuide(entry, path));
    },
  });
  if (interactive) pi.registerTool({
    name: "local_exec", label: "Local CLI", executionMode: "sequential",
    description: "Ask to run a local CLI by name with literal argv. Optional skill sets the working directory to that user skill. No SSH fallback.",
    parameters: Type.Object({
      command: Type.String(), args: Type.Array(Type.String()),
      reason: Type.Optional(Type.String()), skill: Type.Optional(Type.String()),
    }, {additionalProperties:false}),
    async execute(_id, {command, args: input, reason = "", skill}, signal, _update, ctx) {
      signal?.throwIfAborted();
      const args = [...input];
      if (unsafe.test(reason) || reason.length > 120 || args.length > 64 || JSON.stringify(args).length > 1024 ||
          args.some(arg => typeof arg !== "string" || unsafe.test(arg))) throw Error("Invalid or oversized local arguments.");
      const entry = skill === undefined ? undefined : enabled.get(skill);
      if (skill !== undefined && !entry) throw Error("Unavailable user skill");
      const workdir = realpathSync(entry ? dirname(entry) : homedir());
      if (unsafe.test(workdir)) throw Error("Unsafe local working directory.");
      const program = resolveProgram(command, cwd);
      const remember = !entry && canRemember(command, program.file, args);
      await authorize(ctx, workspace, {...program, args, workdir, reason, remember}, signal);
      signal?.throwIfAborted();
      const current = resolveProgram(command, cwd);
      if (current.file !== program.file || current.executable !== program.executable ||
          current.identity !== program.identity || current.path !== program.path)
        throw Error("本机程序已变化，请重新发起请求并确认。");
      try {
        // Keep the PATH entry so symlink-based CLIs see their original argv[0].
        const child = run(program.executable, args, {
          cwd:workdir, shell:false, signal, timeout:15000, killSignal:"SIGKILL", maxBuffer:256 * 1024,
          env:{...process.env, PATH:program.path},
        });
        child.child.stdin?.end();
        const {stdout} = await child;
        if (failed(stdout)) throw {stdout};
        return text(stdout);
      } catch (error) {
        signal?.throwIfAborted();
        throw loginError(command, error);
      }
    },
  });
  async function prompt(skills: Skill[], online: boolean, input: string) {
    enabled = new Map();
    const paths = installed();
    const candidates = new Map<string, Guide>();
    for (const skill of skills) {
      const filePath = paths.get(skill.name);
      if (filePath && existsSync(filePath)) candidates.set(skill.name, {...skill, filePath});
    }
    async function add(path: string) {
      const guide = await extraGuide(path);
      if (guide && !candidates.has(guide.name)) candidates.set(guide.name, guide);
    }
    for (const path of userEntries()) if (!initial.has(path)) await add(path);
    // Pi stops at the first SKILL.md. Also expose direct subskills of a
    // user bundle, without recursively scanning projects or following links.
    for (const bundle of [...candidates.values()]) {
      if (bundle.disableModelInvocation || basename(bundle.filePath) !== "SKILL.md") continue;
      const dir = dirname(bundle.filePath);
      try {
        for (const child of readdirSync(dir, {withFileTypes:true})) {
          if (!child.isDirectory() || !skillName.test(child.name)) continue;
          const path = join(dir, child.name, "SKILL.md");
          if (existsSync(path)) await add(path);
        }
      } catch { /* Optional bundle removed between turns. */ }
    }
    const explicit = parseSkillBlock(input);
    const list = [];
    for (const {name, description, filePath, disableModelInvocation} of candidates.values()) {
      if (disableModelInvocation && (explicit?.name !== name || explicit.location !== filePath)) continue;
      enabled.set(name, filePath);
      list.push({name, description});
    }
    hasSkills = enabled.size > 0;
    return "Choose tools per operation. Read user guides by name with local_skill_read. " +
      (interactive ? "Use local_exec for local CLI tasks with separate argv elements. Use skill only for bundled helpers. " :
        "Local CLI unavailable outside the interactive terminal. ") +
      (online ? "Use SSH tools for project files, builds and GPU work. " : "SSH offline. No project operations. ") +
      "Never retry on the other host, forward secrets, or execute skill scripts over SSH. " +
      "Local results enter the conversation. User skills:\n" + JSON.stringify(list);
  }
  return {
    get names() { return [...(hasSkills ? ["local_skill_read"] : []), ...(interactive ? ["local_exec"] : [])]; },
    prompt,
  };
}
