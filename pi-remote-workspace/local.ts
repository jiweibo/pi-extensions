import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Rule = { skill: string; file: string; args: string[]; readOnly?: boolean };
type Route = "local" | "remote" | "workspace";
export type Routing = { default?: Route; local?: string[]; remote?: string[]; commands?: Rule[] };
const skillName = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$/;
const pattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}\*?$/;
const safe = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 512 &&
  !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(s);
const variables = new Map([
  ["{id}", /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/],
  ["{repo}", /^[\w-][\w.-]{0,99}\/[\w-][\w.-]{0,99}$/],
  ["{query}", /^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,127}$/u],
]);

export function route(routing: Routing, name: string): Route {
  // A remote exclusion always wins over a broad local prefix.
  for (const kind of ["remote", "local"] as const)
    if (routing[kind]?.some(p => p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p)) return kind;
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
      return "skillRouting." + key + " 应为 Skill 名称数组，仅末尾允许 *。";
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
  const file = await realpath(path === "SKILL.md" ? entry : join(root, path));
  if (!file.startsWith(root + sep)) throw Error("Outside skill directory");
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
  const names: string[] = [];
  if (skills.size) {
    names.push("local_skill_read");
    pi.registerTool({
      name: "local_skill_read", label: "Local skill",
      description: "Read a user-installed skill by name, optionally a references/*.md guide. Never executes scripts.",
      parameters: Type.Object({ skill: Type.String(), path: Type.Optional(Type.String()) }),
      async execute(_id, { skill, path = "SKILL.md" }) {
        const entry = skills.get(skill);
        if (!entry) throw Error("Unknown user skill");
        return text(await readGuide(entry, path));
      },
    });
  }
  const rules = (routing.commands ?? []).filter(r => skills.has(r.skill));
  if (rules.length) {
    names.push("local_exec");
    pi.registerTool({
      name: "local_exec", label: "Local CLI",
      description: "Run a configured local command. Match the exact skill, executable name and argument template. " +
        JSON.stringify(rules.map(r => ({ skill: r.skill, command: basename(r.file), args: r.args }))),
      parameters: Type.Object({ skill: Type.String(), command: Type.String(), args: Type.Array(Type.String()) }),
      async execute(_id, { skill, command, args }, signal, _update, ctx) {
        const rule = rules.find(r => r.skill === skill && basename(r.file) === command && r.args.length === args.length &&
          r.args.every((a, i) => safe(args[i]) && (variables.get(a)?.test(args[i]) ?? (a === args[i]))));
        if (!rule) throw Error("Local command not allowed. Do not retry on SSH.");
        signal?.throwIfAborted();
        if (!rule.readOnly && (ctx.mode !== "tui" ||
            !await ctx.ui.confirm("本机执行 · " + skill, JSON.stringify([rule.file, ...args]))))
          throw Error("Local command declined. Do not retry on SSH.");
        signal?.throwIfAborted();
        try {
          const { stdout } = await run(rule.file, args, {
            cwd: dirname(rule.file), shell: false, signal, timeout: 15000, maxBuffer: 256 * 1024,
            env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" },
          });
          return text(stdout);
        } catch {
          signal?.throwIfAborted();
          // Child errors can contain secrets in stderr, arguments or environment diagnostics.
          throw Error("本机 CLI 执行失败，请在本地终端检查登录态、路径和输出大小。不要自动在远端重试。");
        }
      },
    });
  }
  return { names, prompt(available: { name: string; description: string; disableModelInvocation?: boolean }[], online: boolean) {
    const list = available.filter(s => skills.has(s.name) && !s.disableModelInvocation)
      .map(s => ({ skill: s.name, run: route(routing, s.name), description: s.description }))
      .filter(s => online || s.run === "local");
    return "Read user skill instructions with local_skill_read(skill), never with SSH read. " +
      "For local skills use only local_exec with a listed template, never remote bash. " +
      "For workspace/remote skills run project commands only over SSH when online. " +
      "If a tool, script or login is unavailable, stop that action. Never transfer credentials or retry on the other host.\n" +
      JSON.stringify(list);
  } };
}
