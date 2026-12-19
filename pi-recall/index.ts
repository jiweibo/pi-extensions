// Pi 1.10.0 · /recall [关键词]    /recall --tools [关键词]
// 查看当前分支中已记录的文本。仅在本次打开时读取，不写文件、不调用模型。
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { matchesKey, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

// 仅保留可显示文本，避免历史输出里的终端控制序列在回看时再次生效。
function clean(text: string) {
  return stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/\t/g, "    ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

function search(branch: SessionEntry[], query: string, tools: boolean) {
  const hits: { label: string; body: string }[] = [];
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const m = entry.message;
    let label: string, text: string;
    if (tools && m.role === "bashExecution") {
      label = "Shell";
      text = m.command + "\n" + m.output;
    } else if (m.role === "user" || m.role === "assistant" || (tools && m.role === "toolResult")) {
      label = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : clean(m.toolName);
      // 不显示图片、模型思考块或工具参数。
      text = typeof m.content === "string" ? m.content :
        m.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
    } else continue;

    const body = clean(text);
    if (body.trim() && body.toLowerCase().includes(query)) hits.push({ label, body });
  }
  return hits.reverse(); // 最近的消息排第一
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
      const query = (tools ? args.trim().slice(7) : args).trim().toLowerCase();
      const hits = search(ctx.sessionManager.getBranch(), query, tools);
      if (!hits.length) {
        ctx.ui.notify("当前分支没有匹配的消息。", "info");
        return;
      }

      // 用浮层独立分页，不依赖 tmux 历史，也不向对话插入消息。
      await ctx.ui.custom<void>((tui, theme, _keys, done) => {
        let index = 0, top = -1, page = 1, columns = 0;
        let lines: string[] = [];
        const clamp = () => { top = Math.max(0, Math.min(top, lines.length - page)); };
        return {
          invalidate() { columns = 0; },
          render(width) {
            const hit = hits[index]!;
            page = Math.max(1, Math.floor(tui.terminal.rows * 0.8) - 2);
            const w = Math.max(1, width - 2);
            if (w !== columns) {
              columns = w;
              lines = wrapTextWithAnsi(hit.body, w);
              if (top < 0) {
                const first = lines.findIndex(line => line.toLowerCase().includes(query));
                top = Math.max(0, first - 2);
              }
            }
            clamp();
            const row = (s: string) => truncateToWidth(" " + s, width, "…", true);
            const title = `回看 ${index + 1}/${hits.length} · ${hit.label} · 行 ${top + 1}–${Math.min(top + page, lines.length)}/${lines.length}`;
            return [
              theme.fg("accent", row(title)),
              ...lines.slice(top, top + page).map(row),
              theme.fg("muted", row("Esc 退出   ← 更早   → 更新   ↑↓ 滚动   PgUp/PgDn 翻页   g/G 首尾")),
            ];
          },
          handleInput(data) {
            if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "ctrl+c")) return done();
            if (matchesKey(data, "left") || matchesKey(data, "right")) {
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
      }, { overlay: true, overlayOptions: { width: "94%" } });
    },
  });
}
