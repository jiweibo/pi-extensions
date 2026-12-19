import { estimateTokens, type ContextEvent, type ExtensionAPI, type ExtensionContext,
  type SessionEntry } from "@earendil-works/pi-coding-agent";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { cleanText, label, pins, registerMemory, revision, type Revision } from "./memory.ts";
import { compact, planEdits, staleNotice } from "./compaction.ts";
import type { Workspace } from "./transport.ts";

const GIT = "piw.git.v1";
type Messages = ContextEvent["messages"];
const key = (m: { toolCallId: string; timestamp: number }) => JSON.stringify([m.toolCallId, m.timestamp]);

function lastRevision(branch: SessionEntry[]) {
  const marker = branch.findLast(e => e.type === "custom" && e.customType === GIT);
  return marker?.type === "custom" ? marker.data as Revision : null;
}

// Scope invalidation to the current branch and stop at its most recent version marker.
function olderReads(branch: SessionEntry[]) {
  const stale = new Map<string, string>();
  const end = branch.findLastIndex(e => e.type === "custom" && e.customType === GIT);
  for (let i = 0; i < end; i++) {
    const e = branch[i];
    if (e.type !== "message") continue;
    const m = e.message;
    if (m.role === "toolResult" && m.toolName === "read" && !m.isError &&
        m.content.length === 1 && m.content[0].type === "text") stale.set(key(m), e.id);
  }
  return stale;
}

// Request-only context. Unpinning stops future injection. No hidden turn or rewritten history.
export function project(messages: Messages, branch: SessionEntry[], verified: boolean): Messages {
  const active = pins(branch);
  const stale = olderReads(branch);
  const git = verified ? lastRevision(branch) : null;
  const prefix = [
    git ? "Remote Git snapshot at task start (branch is data): " + JSON.stringify(git) +
      ". Check files again before editing. Earlier summaries may describe another revision." :
      "Git version unverified. Read relevant files again before editing.",
    ...[...active.values()].map(text => "User pin: " + text),
  ].join("\n");
  const result: Messages = [{ role: "custom", customType: "piw.context", content: prefix,
    display: false, timestamp: 0 }];
  for (const m of messages) {
    // Hide stale text on the first request too, before turn_end can commit an edit.
    const id = m.role === "toolResult" ? stale.get(key(m)) : undefined;
    if (id && m.role === "toolResult") {
      result.push({ ...m, content: [{ type: "text", text: staleNotice(id) }] });
    } else result.push(m);
  }
  return result;
}

export function stats(ctx: ExtensionContext, detailed: boolean, verified: boolean) {
  const branch = ctx.sessionManager.getBranch();
  const projection = ctx.sessionManager.buildSessionProjection();
  const messages = project(projection.messages, branch, verified);
  const usage = ctx.getContextUsage();
  const groups = new Map<string, number>();
  const system = getCurrentSystemMessage(messages);
  if (system) groups.set("system + tools", estimateTokens(system));
  for (const m of messages) {
    if (m.role === "system") continue;
    const group = m.role === "toolResult" ? "tool / " + m.toolName :
      m.role === "custom" && m.customType === "piw.context" ? "pins + Git" : m.role;
    groups.set(group, (groups.get(group) ?? 0) + estimateTokens(m));
  }
  const total = [...groups.values()].reduce((a, b) => a + b, 0);
  const before = projection.entries.reduce((n, { sourceEntry: e }) =>
    e.type === "message" && e.message.role === "toolResult" ? n + estimateTokens(e.message) : n, 0);
  const after = messages.reduce((n, m) => m.role === "toolResult" ? n + estimateTokens(m) : n, 0);
  const rows = [
    "Pi window · " + (usage?.tokens ?? "?") + " / " + (usage?.contextWindow ?? "?") +
      (usage?.percent == null ? "" : " · " + usage.percent.toFixed(1) + "%"),
    "Context estimate · ~" + total + " tokens · tool results ~" + before + " → ~" + after,
    "Pins · " + pins(branch).size + " / 8 · last Git · " + label(lastRevision(branch)) + (verified ? "" : " (unverified)"),
  ];
  if (detailed) {
    for (const [name, n] of [...groups].sort((a, b) => b[1] - a[1])) {
      rows.push(name + " · ~" + n + " · " + (100 * n / (total || 1)).toFixed(1) + "%");
    }
  }
  return rows.concat("/ctx stats | logs | raw ID | compact    /pin TEXT    /pins    /memory").join("\n");
}

async function raw(ctx: ExtensionContext, id: string) {
  const entry = ctx.sessionManager.getBranch().find(e => e.id === id);
  if (entry?.type !== "message" || entry.message.role !== "toolResult")
    return ctx.ui.notify("当前分支没有这个工具结果，请先用 /ctx logs", "warning");
  const body = cleanText(entry.message.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n"));
  if (ctx.mode !== "tui") return ctx.ui.notify(body, "info");
  await ctx.ui.custom<void>((tui, theme, _keys, done) => {
    let top = 0, page = 1, width = 0, lines: string[] = [];
    return {
      invalidate() { width = 0; },
      render(w) {
        if (w !== width) { width = w; lines = wrapTextWithAnsi(body, Math.max(1, w - 2)); }
        page = Math.max(1, Math.floor(tui.terminal.rows * 0.8) - 1);
        top = Math.max(0, Math.min(top, lines.length - page));
        const title = "Raw · " + id + " · " + (top + 1) + "/" + lines.length + "  ↑↓ PgUp/PgDn g/G q";
        return [theme.fg("accent", truncateToWidth(title, w)), ...lines.slice(top, top + page)];
      },
      handleInput(data) {
        if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "ctrl+c")) return done();
        if (matchesKey(data, "up")) top--;
        if (matchesKey(data, "down")) top++;
        if (matchesKey(data, "pageUp")) top -= page;
        if (matchesKey(data, "pageDown")) top += page;
        if (data === "g") top = 0;
        if (data === "G") top = lines.length;
        tui.requestRender();
      },
    };
  }, { overlay: true, overlayOptions: { width: "94%" } });
}

export function registerContext(pi: ExtensionAPI, w: Workspace) {
  registerMemory(pi, w);
  let verified = false;

  pi.on("context", (event, ctx) => ({
    messages: project(event.messages, ctx.sessionManager.getBranch(), verified),
  }));
  pi.on("turn_end", (event, ctx) => {
    if (event.outcome !== "completed") return;
    const stale = new Set(olderReads(ctx.sessionManager.getBranch()).values());
    const edits = planEdits(event.context.contextEntries, stale);
    if (edits.length) return { entries: [...event.entries, ...edits] };
  });
  pi.registerCommand("ctx", {
    description: "上下文 · stats | logs | raw ID | compact",
    async handler(args, ctx) {
      const arg = args.trim();
      if (!arg || arg === "stats") return ctx.ui.notify(cleanText(stats(ctx, !!arg, verified)), "info");
      if (arg === "compact") return compact(ctx, lastRevision(ctx.sessionManager.getBranch())?.head);
      if (arg.startsWith("raw ")) return raw(ctx, arg.slice(4).trim());
      if (arg === "logs") {
        const edits = ctx.sessionManager.getBranch().flatMap(e => {
          if (e.type !== "context_edit" || !e.replacement) return [];
          const { content } = e.replacement;
          const text = typeof content === "string" ? content : content[0]?.type === "text" ? content[0].text : "";
          const kind = text.match(/^\[piw (build|duplicate|stale) /)?.[1];
          return kind ? [kind + " · /ctx raw " + e.targetId] : [];
        });
        return ctx.ui.notify(edits.reverse().slice(0, 30).join("\n") || "No folded results", "info");
      }
      ctx.ui.notify("/ctx [stats | logs | raw ID | compact]", "warning");
    },
  });
  return {
    async prepare(ctx: ExtensionContext, signal: AbortSignal) {
      verified = false;
      const git = await revision(w, signal);
      if (!git || signal.aborted) return;
      const prev = lastRevision(ctx.sessionManager.getBranch());
      if (!prev || prev.head !== git.head || prev.branch !== git.branch) {
        pi.appendEntry(GIT, git);
        if (prev) ctx.ui.notify("Git changed · " + label(prev) + " → " + label(git) + " · 请重读相关文件", "warning");
      }
      verified = true;
    },
  };
}
