// Pi 1.10.0 · /recall [关键词]    /recall --tools [关键词]
// 查看当前分支中已记录的文本。仅在本次打开时读取，不写文件、不调用模型。
import { getMarkdownTheme, type ExtensionAPI, type SessionEntry, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

// 仅保留可显示文本，避免历史输出里的终端控制序列在回看时再次生效。
function clean(text: string) {
  return stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/\t/g, "    ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

function search(branch: SessionEntry[], query: string, tools: boolean) {
  const hits: { label: string; body: string; assistant: boolean }[] = [];
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const m = entry.message;
    let label: string, text: string;
    if (tools && m.role === "bashExecution") {
      label = "Shell";
      text = m.command + "\n" + m.output;
    } else if (m.role === "user" || m.role === "assistant" || (tools && m.role === "toolResult")) {
      label = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : m.toolName;
      // 不显示图片、模型思考块或工具参数。
      text = typeof m.content === "string" ? m.content :
        m.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
    } else continue;

    const body = clean(text);
    if (body.trim() && body.toLowerCase().includes(query))
      hits.push({ label: clean(label).replace(/\n/g, " "), body, assistant: m.role === "assistant" });
  }
  return hits.reverse(); // 最近的消息排第一
}

// Keep complete shortcuts. In a narrow split, drop lower-priority hints instead of clipping a key.
function shortcuts(theme: Theme, width: number, multiple: boolean, display: string) {
  const keys: [string, string][] = [["Esc", "返回"], ["↑↓", "滚动"]];
  if (multiple) keys.push(["←", "更早"], ["→", "更新"]);
  if (display) keys.push(["m", display]);
  keys.push(["PgUp/Dn", "翻页"], ["g/G", "首尾"]);
  let text = width > 40 ? "  " : " ";
  for (const [key, label] of keys) {
    const hint = theme.fg("accent", key) + " " + theme.fg("muted", label);
    if (visibleWidth(text + hint) > width) break;
    text += hint + (width >= 85 ? "    " : "  ");
  }
  return truncateToWidth(text, width, "", true);
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("recall", {
    description: "回看当前会话分支的消息，支持 /recall [--tools] [关键词]",
    async handler(args, ctx) {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("请在 Pi 交互终端使用 /recall。", "warning");
        return;
      }
      const tools = /^--tools(?:\s|$)/.test(args.trim());
      const keyword = clean(tools ? args.trim().slice(7) : args).replace(/\n/g, " ").trim();
      const query = keyword.toLowerCase();
      const hits = search(ctx.sessionManager.getBranch(), query, tools);
      if (!hits.length) {
        ctx.ui.notify("当前分支没有匹配的消息。", "info");
        return;
      }

      // Pi composites overlays on top of the transcript. Paint every cell, even for one-line hits.
      await ctx.ui.custom<void>((tui, theme, _keys, done) => {
        let index = 0, top = -1, page = 1, columns = 0;
        let raw = false, markdown = false;
        let lines: readonly string[] = [];
        const clamp = () => { top = Math.max(0, Math.min(top, lines.length - page)); };
        const matches = (s: string) => !!query && stripTerminalSequences(s).toLowerCase().includes(query);
        return {
          invalidate() { columns = 0; },
          render(width) {
            const hit = hits[index]!;
            const height = Math.max(1, tui.terminal.rows);
            const spacious = height >= 12;
            const pad = width >= 48 ? 2 : width >= 6 ? 1 : 0;
            const w = Math.max(1, width - 2 * pad);
            const atEnd = top > 0 && top + page >= lines.length;
            page = Math.max(1, height - (spacious ? 4 : 2));
            if (w !== columns) {
              const previous = lines.length;
              columns = w;
              markdown = hit.assistant && !raw && w >= 16;
              if (markdown) {
                try {
                  lines = new Markdown(hit.body, 0, 0, getMarkdownTheme()).render(w);
                  // A matched URL or Markdown delimiter can disappear during rendering.
                  if (!lines.length || (query && !lines.some(matches))) markdown = false;
                } catch { markdown = false; }
              }
              if (!markdown) lines = wrapTextWithAnsi(hit.body, w);
              if (top < 0) {
                const first = query ? lines.findIndex(matches) : 0;
                top = Math.max(0, first - Math.min(2, page - 1));
              } else if (previous) top = Math.round(top * lines.length / previous);
            }
            if (atEnd) top = lines.length - page;
            clamp();
            const gap = " ".repeat(pad);
            const title = gap + theme.bold(`回看  ${index + 1}/${hits.length}`) + "   " + hit.label +
              (keyword ? "   " + theme.fg("warning", keyword) : "");
            const count = width < 36 ? "" : `  行 ${top + 1}–${Math.min(top + page, lines.length)}/${lines.length}${gap}`;
            const bar = truncateToWidth(title, width - visibleWidth(count), "…", true) + count;
            const rows: string[] = [];
            if (height >= 2) rows.push(theme.bg("selectedBg", bar));
            if (spacious) rows.push(" ".repeat(width));
            const thumb = Math.max(1, Math.round(page * page / Math.max(page, lines.length)));
            const start = Math.round(top * (page - thumb) / Math.max(1, lines.length - page));
            for (let i = 0; i < page; i++) {
              const line = lines[top + i] ?? "";
              const left = pad && matches(line) ? theme.fg("warning", "▸") + gap.slice(1) : gap;
              const active = i >= start && i < start + thumb;
              const right = pad && lines.length > page ? gap.slice(1) +
                (active ? theme.fg("scrollbarThumb", "┃") : theme.fg("scrollbarTrack", "│")) : gap;
              rows.push(left + truncateToWidth(line, w, "…", true) + right);
            }
            if (spacious) rows.push(theme.fg("borderMuted", "─".repeat(width)));
            const toggle = hit.assistant && w >= 16 && (markdown || raw);
            if (height >= 3) rows.push(shortcuts(theme, width, hits.length > 1, toggle ? (markdown ? "原文" : "排版") : ""));
            return rows;
          },
          handleInput(data) {
            if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "ctrl+c")) return done();
            if (data === "m" && hits[index]!.assistant && columns >= 16 && (markdown || raw)) {
              raw = !raw;
              columns = 0;
            } else if (matchesKey(data, "left") || matchesKey(data, "right")) {
              const next = index + (matchesKey(data, "left") ? 1 : -1);
              if (next < 0 || next >= hits.length) return;
              index = next;
              columns = 0;
              top = -1;
            } else {
              if (matchesKey(data, "up")) top--;
              else if (matchesKey(data, "down")) top++;
              else if (matchesKey(data, "pageUp")) top -= page;
              else if (matchesKey(data, "pageDown")) top += page;
              else if (data === "g" || matchesKey(data, "home")) top = 0;
              else if (data === "G" || matchesKey(data, "end")) top = lines.length;
              else return;
              clamp();
            }
            tui.requestRender();
          },
        };
      }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left", margin: 0 } });
    },
  });
}
