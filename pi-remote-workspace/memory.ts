import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { request, type Workspace } from "./transport.ts";

export const cleanText = (s: string) => stripTerminalSequences(s).replace(/\r\n?/g, "\n")
  .replace(/\t/g, "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");

export type Revision = { head: string; branch: string };
export async function revision(w: Workspace, signal?: AbortSignal): Promise<Revision | null> {
  const v = await request(w, "git", {}, { timeout: 6, signal }).catch(() => null);
  if (!v || typeof v.branch !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v.head)) return null;
  return { head: v.head, branch: cleanText(v.branch).replace(/\s/g, "_").slice(0, 180) };
}
export const label = (v: Revision | null) => v ? v.branch + "@" + v.head.slice(0, 12) : "Git ?";

// Custom entries follow Pi's branch history, even across a compaction cut.
const PIN = "piw.pin.v1";
export function pins(branch: SessionEntry[]) {
  const active = new Map<string, string>();
  for (const e of branch) {
    if (e.type !== "custom" || e.customType !== PIN) continue;
    const change = e.data as { text?: string; remove?: string };
    if (typeof change?.text === "string") active.set(e.id, change.text);
    if (change?.remove) active.delete(change.remove);
  }
  return active;
}

type Note = { id: string; created: string; kind: "note" | "experiment"; text: string; git: Revision | null };
const validID = /^[a-f0-9]{12}$/;
const format = (n: Note) => [n.id, n.created.slice(0, 16) + "Z", n.kind, label(n.git), n.text].join(" · ");

// Each note has its own file: simultaneous writers never rewrite a shared index.
export function notebook(w: Workspace) {
  const dir = join(dirname(w.sessions), "memory");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = (id: string) => {
    if (!validID.test(id)) throw Error("需要 12 位记录 ID");
    return join(dir, id + ".json");
  };
  function get(id: string): Note {
    const file = path(id);
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 32768) throw Error("无效记录 " + id);
    const n: Note = JSON.parse(readFileSync(file, "utf8"));
    if (n?.id !== id || typeof n.text !== "string" || typeof n.created !== "string" ||
        !["note", "experiment"].includes(n.kind) || (n.git !== null &&
        (typeof n.git?.head !== "string" || typeof n.git.branch !== "string"))) throw Error("无效记录 " + id);
    return n;
  }
  return {
    add(kind: Note["kind"], text: string, git: Revision | null) {
      if (!text || text.length > 2000) throw Error("每条记录需 1–2000 字符");
      const id = randomBytes(6).toString("hex");
      const note: Note = { id, created: new Date().toISOString(), kind, text, git };
      writeFileSync(path(id), JSON.stringify(note) + "\n", { flag: "wx", mode: 0o600 });
      return note;
    },
    search(query: string) {
      const terms = query.toLowerCase().split(/\s+/);
      const notes: Note[] = [];
      let skipped = 0;
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (!f.isFile() || !/^[a-f0-9]{12}\.json$/.test(f.name)) continue;
        try {
          const note = get(f.name.slice(0, 12));
          const haystack = (format(note) + " " + (note.git?.head ?? "")).toLowerCase();
          if (terms.every(t => haystack.includes(t))) notes.push(note);
        } catch { skipped++; }
      }
      return { notes: notes.sort((a, b) => b.created.localeCompare(a.created)), skipped };
    },
    get,
    remove(id: string) { unlinkSync(path(id)); },
  };
}

export function registerMemory(pi: ExtensionAPI, w: Workspace) {
  function pin(ctx: ExtensionContext, value: string) {
    const text = cleanText(value).trim();
    const active = pins(ctx.sessionManager.getBranch());
    if (!text || text.length > 800) throw Error("固定内容需 1–800 字符，长记录请摘录后 /pin");
    if ([...active.values()].includes(text)) throw Error("已固定相同内容");
    if (active.size >= 8) throw Error("最多 8 条，请先 /unpin ID");
    pi.appendEntry(PIN, { text });
    ctx.ui.notify("Pinned · " + ctx.sessionManager.getLeafId(), "info");
  }

  function command(name: string, description: string, run: (s: string, ctx: ExtensionContext) => void | Promise<void>) {
    pi.registerCommand(name, { description, async handler(args, ctx) {
      try {
        if (!ctx.isIdle()) throw Error("请等当前任务结束");
        await run(cleanText(args).trim(), ctx);
      } catch (e) { ctx.ui.notify(cleanText(String(e)), "warning"); }
    } });
  }
  command("pin", "固定到当前会话分支 · /pin TEXT", (s, ctx) => pin(ctx, s));
  command("pins", "列出当前分支的固定项", (_, ctx) => {
    const rows = [...pins(ctx.sessionManager.getBranch())].map(([id, s]) => id + " · " + s);
    ctx.ui.notify(rows.join("\n") || "No pins", "info");
  });
  command("unpin", "取消固定 · /unpin ID", (id, ctx) => {
    if (!pins(ctx.sessionManager.getBranch()).has(id)) throw Error("未找到固定项，请用 /pins 查看 ID");
    pi.appendEntry(PIN, { remove: id });
    ctx.ui.notify("Unpinned · " + id, "info");
  });
  command("memory", "项目记忆 · add | experiment | search | show | pin | remove", async (s, ctx) => {
    const [, op, rest] = s.match(/^(\S+)(?:\s+([\s\S]+))?$/) ?? [];
    const arg = rest ?? "";
    const book = notebook(w);
    if ((op === "add" || op === "experiment") && arg) {
      const n = book.add(op === "add" ? "note" : op, arg, await revision(w));
      return ctx.ui.notify("Saved · " + n.id + " · " + label(n.git), "info");
    }
    if (!op || (op === "search" && arg)) {
      const { notes, skipped } = book.search(arg);
      const rows = notes.slice(0, 20).map(n => format(n).replace(/\s+/g, " ").slice(0, 200));
      ctx.ui.notify(cleanText(["Memory · " + w.name + " · " + notes.length + " matches · " + skipped +
        " skipped", ...rows, "/memory show ID   /memory pin ID"].join("\n")), "info");
      return;
    }
    if (op === "show") return ctx.ui.notify(cleanText(format(book.get(arg))), "info");
    if (op === "pin") return pin(ctx, format(book.get(arg)));
    if (op === "remove") {
      const n = book.get(arg);
      if (await ctx.ui.confirm("删除此项目记录？", cleanText(format(n)))) {
        book.remove(n.id);
        ctx.ui.notify("Removed · " + n.id, "info");
      }
      return;
    }
    throw Error("/memory [add TEXT | experiment TEXT | search WORDS | show ID | pin ID | remove ID]");
  });
}
