import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { resolveOperation } from "./capabilities.ts";
import type { Workspace } from "./transport.ts";

const directory = () => join(getAgentDir(), "pi-remote-workspace", "permissions");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const once = "允许本次", remember = "始终允许这类只读操作";
type Grant = { workspace: string; target: string; operation: string; file: string; identity: string };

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
    if ([grant.workspace, grant.file, grant.operation, grant.identity, grant.target].every(
      v => typeof v === "string" && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(v))) return grant;
  } catch { /* Missing, partial or malformed grants never authorize execution. */ }
}

export async function authorize(ctx: ExtensionContext, w: Workspace, {program, operation, write}: ReturnType<typeof resolveOperation>,
  args: string[], signal?: AbortSignal) {
  const grant: Grant = { workspace: w.name, target: hash(JSON.stringify([w.host, w.root])), operation, ...program };
  const raw = JSON.stringify(grant), name = hash(raw) + ".json";
  signal?.throwIfAborted();
  if (ctx.mode !== "tui") throw Error("请在本机 Pi 交互终端授权。");
  if (!write && readGrant(name)) return;
  const argv = JSON.stringify([program.file, ...args]);
  const title = "本机" + (write ? "写入" : "只读") + " · " + w.name + " · " + operation;
  if (write) {
    if (await ctx.ui.confirm(title, argv, {signal})) return;
  } else {
    const choice = await ctx.ui.select(title + "\n" + argv, [once, remember, "拒绝"], {signal, blockedKind:"permission"});
    signal?.throwIfAborted();
    if (choice === once) return;
    if (choice === remember) {
      try {
        mkdirSync(directory(), {recursive:true, mode:0o700});
        writeFileSync(join(directory(), name), raw, {flag:"wx", mode:0o600});
      } catch {
        if (!readGrant(name)) ctx.ui.notify("无法保存授权，仅本次有效。请检查权限目录。", "warning");
      }
      return;
    }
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
    if (g) entries.set(g.workspace + " · " + g.operation + " · " + g.file + " · " + file.slice(0,8), file);
  }
  if (!entries.size) return ctx.ui.notify("暂无持久化本机授权。", "info");
  const selected = await ctx.ui.select("本机只读授权 · 选择撤销，Esc 返回", [...entries.keys()]);
  const file = selected && entries.get(selected);
  if (!file || !await ctx.ui.confirm("撤销本机授权", selected)) return;
  unlinkSync(join(directory(), file));
  ctx.ui.notify("已撤销，下次执行时重新询问。", "info");
}
