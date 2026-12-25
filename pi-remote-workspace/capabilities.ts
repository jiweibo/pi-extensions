import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, sep } from "node:path";

// One catalogue drives both the prompt and validation. Arguments are separate
// argv entries. Neither a skill nor a workspace can define an operation.
type Operation = { command: string; args: string[]; write?: boolean };
const catalogue: Operation[] = [
  { command: "dws", args: ["doc", "search", "{query}"] },
  { command: "dws", args: ["doc", "fetch", "{id}", "--app", "cooper"] },
  { command: "dws", args: ["doc", "fetch", "{id}", "--app", "knowledge"] },
  { command: "dws", args: ["knowledge", "list"] },
  { command: "dws", args: ["doc", "create", "--kind", "cooper", "--title", "{title}", "--content", "{text}"], write: true },
  { command: "mcporter", args: ["call", "Cooper.readContent", "resourceId={id}", "appId=2", "--output", "json"] },
  { command: "mcporter", args: ["call", "Cooper.readContent", "resourceId={id}", "appId=4", "--output", "json"] },
  { command: "mcporter", args: ["call", "Cooper.listCooperSpaces", "type=1", "--output", "json"] },
  { command: "gh", args: ["pr", "list", "--repo", "{repo}"] },
  { command: "gh", args: ["pr", "view", "{number}", "--repo", "{repo}"] },
  { command: "gh", args: ["pr", "create", "--repo", "{repo}", "--base", "{branch}", "--head", "{branch}",
    "--title", "{title}", "--body", "{text}"], write: true },
  { command: "obsidian", args: ["vault", "info=path"] },
  { command: "obsidian", args: ["search", "query={query}"] },
  { command: "obsidian", args: ["read", "file={title}"] },
  { command: "obsidian", args: ["create", "name={title}", "content={text}"], write: true },
  { command: "skillshare", args: ["list", "--json"] },
  { command: "skillshare", args: ["status", "--json"] },
];
const variables = new Map([
  ["{id}", /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/],
  ["{repo}", /^[a-zA-Z0-9][\w.-]{0,99}\/[a-zA-Z0-9][\w.-]{0,99}$/],
  ["{number}", /^[1-9][0-9]{0,9}$/],
  ["{branch}", /^(?!.*\.\.)[\w][\w.\/-]{0,127}$/],
  ["{query}", /^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,127}$/u],
  ["{title}", /^[\p{L}\p{N}][\p{L}\p{N} ._+(),，。:：-]{0,159}$/u],
  ["{text}", /^[^-\s].{0,2047}$/u],
]);
const controls = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;
function matches(template: string, value: string) {
  if (typeof value !== "string" || controls.test(value)) return false;
  const at = template.indexOf("{");
  if (at === -1) return value === template;
  return value.startsWith(template.slice(0, at)) && variables.get(template.slice(at))?.test(value.slice(at));
}

export type Program = { file: string; wrapper: boolean; identity: string };
export function identify(path: string, wrapper = false): Program | undefined {
  try {
    const file = realpathSync(path);
    if (controls.test(file)) return;
    accessSync(file, wrapper ? constants.R_OK : constants.X_OK);
    const stat = statSync(file, { bigint: true });
    if (!stat.isFile() || (stat.mode & 0o022n) !== 0n) return;
    return { file, wrapper, identity: [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(":") };
  } catch { return; }
}

function canonical(path: string) {
  try { return realpathSync(path); } catch { return path; }
}

export function discover(cwd: string, shared?: string) {
  const programs = new Map<string, Program>();
  const project = canonical(cwd);
  const excludeProject = project !== canonical(homedir()) && project !== sep;
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  for (const command of new Set(catalogue.map(op => op.command))) {
    // The SmartWork skill uses its bundled updater. Never run a bare dws, an
    // arbitrary wrapper path supplied by the model, or discovery-time probes.
    const paths = command === "dws" ? (shared ? [join(dirname(shared), "assets/dws-unix.sh")] : []) :
      dirs.map(dir => join(dir, command));
    for (const path of paths) {
      const program = identify(path, command === "dws");
      if (!program || (excludeProject && program.file.startsWith(project + sep))) continue;
      programs.set(command, program);
      break;
    }
  }
  return programs;
}

export function available(programs: Map<string, Program>) {
  return catalogue.filter(op => programs.has(op.command));
}

export function resolveOperation(programs: Map<string, Program>, command: string, args: string[]) {
  const program = programs.get(command);
  const op = catalogue.find(op => op.command === command && op.args.length === args.length &&
    op.args.every((template, i) => matches(template, args[i])));
  if (!program || !op) throw Error("Local operation not allowed. Never retry over SSH.");
  return { program, operation: [command, ...op.args].join(" "), write: !!op.write };
}
