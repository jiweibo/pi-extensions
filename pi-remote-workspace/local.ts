import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { parseSkillBlock, type ExtensionAPI, type Skill } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Rule = { skill: string; file: string; args: string[]; readOnly?: boolean };
type Route = "local" | "remote" | "workspace";
export type Routing = { default?: Route; local?: string[]; remote?: string[]; commands?: Rule[] };
const skillName = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$/;
const pattern = /^(?=.{1,96}$)[\w.-]*\*?[\w.-]*$/;
const safe = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 512 &&
  !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(s);
const variables = new Map([
  ["{id}", /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/],
  ["{repo}", /^[a-zA-Z0-9][\w.-]{0,99}\/[a-zA-Z0-9][\w.-]{0,99}$/],
  ["{query}", /^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,127}$/u],
]);

export function route(routing: Routing, name: string): Route {
  // A remote exclusion always wins over a broad local prefix.
  for (const kind of ["remote", "local"] as const)
    if (routing[kind]?.some(p => {
      const [prefix, suffix] = p.split("*");
      return suffix === undefined ? p === name :
        name.length >= prefix.length + suffix.length && name.startsWith(prefix) && name.endsWith(suffix);
    })) return kind;
  return routing.default ?? "workspace";
}

export function validateRouting(value: Routing) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(k => !["local", "remote", "default", "commands"].includes(k)) ||
      (value.default !== undefined && !["local", "workspace", "remote"].includes(value.default)))
    return "skillRouting 仅支持 local、remote、default (workspace/local/remote) 和 commands。";
  for (const key of ["local", "remote"] as const) {
    const list = value[key];
    if (list !== undefined && (!Array.isArray(list) || !list.every(p => safe(p) && pattern.test(p))))
      return "skillRouting." + key + " 应为 Skill 名称数组，每项最多允许一个 *。";
  }
  if (value.commands === undefined) return;
  if (!Array.isArray(value.commands)) return "skillRouting.commands 应为数组。";
  for (const [i, rule] of value.commands.entries()) {
    if (!rule || typeof rule !== "object" || Object.keys(rule).some(k => !["skill", "file", "args", "readOnly"].includes(k)) ||
        !safe(rule.skill) || !skillName.test(rule.skill) || route(value, rule.skill) !== "local" ||
        !safe(rule.file) || !isAbsolute(rule.file) || !skillName.test(basename(rule.file)) ||
        !Array.isArray(rule.args) || !rule.args.length || !rule.args.every(a => safe(a) && (!/[{}]/.test(a) || variables.has(a))) ||
        (rule.readOnly !== undefined && typeof rule.readOnly !== "boolean"))
      return "skillRouting.commands[" + i + "] 需要本地 skill、绝对路径 file 和非空 args 数组。仅支持 {id}、{repo}、{query}，readOnly 为布尔值。";
  }
}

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

export function localTools(pi: ExtensionAPI, routing: Routing) {
  const skills = new Map<string, string>();
  for (const cmd of pi.getCommands()) {
    const name = cmd.name.slice("skill:".length);
    if (cmd.source === "skill" && cmd.name.startsWith("skill:") && cmd.sourceInfo.scope === "user" &&
        skillName.test(name) && isAbsolute(cmd.sourceInfo.path) && cmd.sourceInfo.path.endsWith(".md"))
      skills.set(name, cmd.sourceInfo.path);
  }
  const enabled = new Set<string>();
  const names: string[] = [];
  if (skills.size) {
    names.push("local_skill_read");
    pi.registerTool({
      name: "local_skill_read", label: "Local skill",
      description: "Read a user-installed skill by name, optionally a references/*.md guide. Never executes scripts.",
      parameters: Type.Object({ skill: Type.String(), path: Type.Optional(Type.String()) }),
      async execute(_id, { skill, path = "SKILL.md" }) {
        const entry = skills.get(skill);
        if (!entry || !enabled.has(skill)) throw Error("Unavailable user skill");
        return text(await readGuide(entry, path));
      },
    });
  }
  const rules = (routing.commands ?? []).filter(r => skills.has(r.skill));
  if (rules.length) {
    names.push("local_exec");
    pi.registerTool({
      name: "local_exec", label: "Local CLI",
      description: "Run a permitted local CLI. Use only the exact skill, command and argument templates listed for this turn.",
      parameters: Type.Object({ skill: Type.String(), command: Type.String(), args: Type.Array(Type.String()) }),
      async execute(_id, { skill, command, args }, signal, _update, ctx) {
        if (!enabled.has(skill)) throw Error("Local skill not allowed this turn");
        const matches = rules.filter(r => r.skill === skill && basename(r.file) === command && r.args.length === args.length &&
          r.args.every((a, i) => safe(args[i]) && (variables.get(a)?.test(args[i]) ?? (a === args[i]))));
        if (matches.length !== 1) throw Error("Local command not allowed or ambiguous. Do not retry on SSH.");
        const [rule] = matches;
        signal?.throwIfAborted();
        if (!rule.readOnly && (ctx.mode !== "tui" ||
            !await ctx.ui.confirm("本机执行 · " + skill, JSON.stringify([rule.file, ...args]), { signal })))
          throw Error("Local command declined. Do not retry on SSH.");
        signal?.throwIfAborted();
        try {
          const child = run(rule.file, args, {
            cwd: dirname(rule.file), shell: false, signal, timeout: 15000, maxBuffer: 256 * 1024,
            env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" },
          });
          child.child.stdin?.end();
          return text((await child).stdout);
        } catch {
          signal?.throwIfAborted();
          // Child errors can contain secrets in stderr, arguments or environment diagnostics.
          throw Error("本机 CLI 执行失败，请在本地终端检查登录态、路径和输出大小。不要自动在远端重试。");
        }
      },
    });
  }
  function prompt(available: Skill[], online: boolean, input: string) {
    enabled.clear();
    const explicit = parseSkillBlock(input);
    const list = [];
    for (const skill of available) {
      const { name, description } = skill;
      if (!skills.has(name)) continue;
      if (skill.disableModelInvocation && (explicit?.name !== name || explicit.location !== skills.get(name))) continue;
      const run = route(routing, name);
      if (!online && run !== "local") continue;
      enabled.add(name);
      list.push({ skill: name, run, description });
    }
    const commands = rules.filter(r => enabled.has(r.skill))
      .map(r => ({ skill: r.skill, command: basename(r.file), args: r.args }));
    return "Read user skill instructions with local_skill_read(skill), never with SSH read. " +
      "For local skills use only local_exec with a listed template, never remote bash. " +
      "For workspace/remote skills run project commands only over SSH when online. " +
      "If a tool, script or login is unavailable, stop that action. Never transfer credentials or retry on the other host.\n" +
      JSON.stringify({ skills: list, commands });
  }
  return { names, prompt };
}
