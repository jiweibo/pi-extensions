import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Workspace } from "./transport.ts";

const directory = () => join(getAgentDir(), "pi-remote-workspace", "permissions");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const once = "允许本次", remember = "记住这条命令和完全相同的参数";
type Grant = { workspace: string; target: string; command: string; digest: string; file: string; identity: string };

// Each grant has its own file. Concurrent Pi processes cannot overwrite each
// other's decisions. Neither document IDs nor search terms are persisted.
function readGrant(name: string) {
  const path = join(directory(), name);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 16384 || (stat.mode & 0o077)) return;
    const raw = readFileSync(path, "utf8");
    if (hash(raw) + ".json" !== name) return;
    const grant: Grant = JSON.parse(raw);
    if ([grant.workspace, grant.file, grant.command, grant.digest, grant.identity, grant.target].every(
      v => typeof v === "string" && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(v))) return grant;
  } catch { /* Missing, partial or malformed grants never authorize execution. */ }
}

type Request = {
  command: string; executable: string; file: string; identity: string; args: string[]; workdir: string; reason: string; remember: boolean;
};

export async function authorize(ctx: ExtensionContext, w: Workspace, request: Request, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (ctx.mode !== "tui") throw Error("请在本机 Pi 交互终端授权。");
  const {command, executable, file, identity, args, workdir, reason, remember: eligible} = request;
  const grant: Grant = {
    workspace:w.name, target:hash(JSON.stringify([w.host, w.root])), command, file, identity,
    digest:hash(JSON.stringify([executable, workdir, args])),
  };
  const raw = JSON.stringify(grant), name = hash(raw) + ".json";
  if (eligible && readGrant(name)) return;
  const title = [
    "本机执行 · " + w.name + " · 输出将交给模型" + (eligible ? " · " + name.slice(0,8) : ""),
    JSON.stringify([command, ...args]), "程序 " + executable,
    ...(file === executable ? [] : ["实际路径 " + file]), "目录 " + workdir,
    ...(reason ? ["模型说明 " + reason] : []),
  ].join("\n");
  // Leave room for Pi's borders, key hints, choices and footer. Never
  // offer approval on a page that would hide the end of the request.
  const width = process.stdout.columns || 80, rows = process.stdout.rows || 24;
  if (width < 40 || rows < 20) throw Error("请放大终端后重新确认本机命令。");
  const lines = wrapTextWithAnsi(title, width - 6);
  const pageSize = rows - 16;
  const options = {signal, blockedKind:"permission" as const};
  while (lines.length > pageSize) {
    const page = lines.splice(0, pageSize).join("\n");
    if (await ctx.ui.select(page, ["拒绝", "下一页"], options) !== "下一页")
      throw Error("Local operation declined. Do not retry over SSH.");
    signal?.throwIfAborted();
  }
  const choices = eligible ? ["拒绝", once, remember] : ["拒绝", once];
  const choice = await ctx.ui.select(lines.join("\n"), choices, options);
  signal?.throwIfAborted();
  if (choice === once) return;
  if (eligible && choice === remember) {
    try {
      mkdirSync(directory(), {recursive:true, mode:0o700});
      writeFileSync(join(directory(), name), raw, {flag:"wx", mode:0o600});
    } catch {
      if (!readGrant(name)) ctx.ui.notify("无法保存授权，仅本次有效。请检查权限目录。", "warning");
    }
    return;
  }
  throw Error("Local operation declined. Do not retry over SSH.");
}

export async function managePermissions(ctx: ExtensionContext) {
  let files: string[];
  try { files = readdirSync(directory()); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    files = [];
  }
  const entries = new Map<string,string>();
  for (const file of files.sort()) {
    if (!/^[0-9a-f]{64}\.json$/.test(file)) continue;
    const g = readGrant(file);
    if (g) entries.set(g.workspace + " · " + g.command + " · " + file.slice(0,8) + " · " + g.file, file);
  }
  if (!entries.size) return ctx.ui.notify("暂无持久化本机授权。", "info");
  const selected = await ctx.ui.select("本机命令授权 · 选择撤销，Esc 返回", [...entries.keys()]);
  const file = selected && entries.get(selected);
  if (!file || !await ctx.ui.confirm("撤销本机授权", selected)) return;
  unlinkSync(join(directory(), file));
  ctx.ui.notify("已撤销，下次执行时重新询问。", "info");
}
