import { execFile } from "node:child_process";
import { constants, existsSync, readdirSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { getAgentDir, parseFrontmatter, parseSkillBlock, type ExtensionAPI, type Skill } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { homedir } from "node:os";
import { available, discover, identify, resolveOperation } from "./capabilities.ts";
import { authorize } from "./permissions.ts";
import type { Workspace } from "./transport.ts";

const skillName = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$/;
const run = promisify(execFile);
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

// Trust Pi's user scope only. A path from the model, a project or a session
// record can never select the skill directory or the executable.
async function readGuide(entry: string, path: string) {
  if (path !== "SKILL.md" && (basename(entry) !== "SKILL.md" ||
      !/^references\/(?:[\w-]+\/)*[\w-]+\.md$/.test(path))) throw Error("Only SKILL.md and references/*.md are available.");
  const root = await realpath(dirname(entry));
  const file = join(root, path === "SKILL.md" ? basename(entry) : path);
  // The skill directory itself may be a Skillshare symlink. Never follow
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
    const action = command === "gh" ? "在本机终端运行 gh auth login" : "在本机重新登录 " + command;
    return Error("本机认证已失效，请" + action + " 后手动重试。不要转到 SSH。");
  }
  return Error("本机 CLI 失败，请检查应用、登录状态和输出大小。不要自动在远端重试。");
}

export function localTools(pi: ExtensionAPI, workspace: Workspace, cwd: string) {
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
  let programs = discover(cwd, installed().get("smartwork-shared"));
  const registered = new Set<string>();
  let names: string[] = [];
  function register(hasSkills: boolean) {
    names = [];
    if (hasSkills) names.push("local_skill_read");
    if (programs.size) names.push("local_exec");
    if (hasSkills && !registered.has("local_skill_read")) {
      registered.add("local_skill_read");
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
    }
    if (programs.size && !registered.has("local_exec")) {
      registered.add("local_exec");
      pi.registerTool({
        name: "local_exec", label: "Local CLI",
        description: "Run an available local operation with the exact argument template. No shell or remote fallback.",
        parameters: Type.Object({command:Type.String(), args:Type.Array(Type.String())}, {additionalProperties:false}),
        async execute(_id, {command, args: input}, signal, _update, ctx) {
          const args = [...input];
          const request = resolveOperation(programs, command, args);
          await authorize(ctx, workspace, request, args, signal);
          signal?.throwIfAborted();
          const {program} = request, {wrapper} = program;
          if (identify(program.file, wrapper)?.identity !== program.identity)
            throw Error("本机程序已变化，请重新发起请求并确认。");
          try {
            const child = run(wrapper ? "/bin/bash" : program.file, wrapper ? [program.file, ...args] : args, {
              cwd: dirname(program.file), shell:false, signal, timeout:15000, maxBuffer:256 * 1024,
              env: {...process.env, GH_PROMPT_DISABLED:"1", GH_PAGER:"cat", GIT_TERMINAL_PROMPT:"0"},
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
    }
  }
  register(installed().size > 0);
  async function prompt(skills: Skill[], online: boolean, input: string) {
    enabled = new Map();
    programs = new Map();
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
    // Pi stops descending at the bundle's SKILL.md. Resolve its bundled
    // subskills relative to the registered user installation, never the project.
    const bundle = candidates.get("smartwork-cli");
    if (bundle && !bundle.disableModelInvocation) {
      const dir = dirname(bundle.filePath);
      try {
        for (const name of readdirSync(dir).filter(n => /^smartwork-[a-z-]+$/.test(n)))
          await add(join(dir, name, "SKILL.md"));
      } catch { /* The bundle may have been removed between turns. */ }
    }
    const explicit = parseSkillBlock(input);
    const list = [];
    for (const {name, description, filePath, disableModelInvocation} of candidates.values()) {
      if (disableModelInvocation && (explicit?.name !== name || explicit.location !== filePath)) continue;
      enabled.set(name, filePath);
      list.push({name, description});
    }
    programs = discover(cwd, enabled.get("smartwork-shared"));
    register(candidates.size > 0);
    return "Read user guides by name with local_skill_read. Choose tools per operation, even within one skill. " +
      "Use local_exec only for listed local CLI templates. Substitute placeholders, preserving each argv element. " +
      "For Cooper documents prefer dws when available. Read smartwork-shared before dws. " +
      (online ? "Use SSH tools for project files, builds and GPU work. " : "SSH offline. No project operations. ") +
      "Never retry on the other host, forward secrets, or execute skill scripts over SSH. " +
      "If a local CLI is missing, ask to install it locally. Local results enter the conversation.\n" +
      JSON.stringify({skills:list, commands:available(programs)});
  }
  return {get names() { return names; }, prompt};
}
