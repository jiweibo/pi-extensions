// Pi 1.10.0 · /recall [关键词]    /recall --tools [关键词]
// 查看当前分支中已记录的文本。仅在本次打开时读取，不写文件、不调用模型。
import { getMarkdownTheme, type ExtensionAPI, type SessionEntry, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Input, Markdown, matchesKey, sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

// 仅保留可显示文本，避免历史输出里的终端控制序列在回看时再次生效。
function clean(text: string) {
  return stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/\t/g, "    ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

type Turn = { question: string; answer?: string };
type Hit = { label: string; body: string; assistant: boolean; turn?: Turn };

function search(branch: SessionEntry[], query: string, tools: boolean) {
  const hits: Hit[] = [];
  const turns: Turn[] = [];
  let turn: Turn | undefined;
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const m = entry.message;
    // Even an image-only prompt ends the previous turn.
    if (m.role === "user") turn = undefined;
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
    if (!body.trim()) continue;
    // Pair before filtering. The final reply need not contain the search term.
    if (m.role === "user") {
      turn = { question: body.replace(/\s+/g, " ").trim() };
      turns.push(turn);
    } else if (turn && m.role === "assistant" && m.stopReason === "stop") {
      turn.answer = body;
    }
    if (!query || body.toLowerCase().includes(query)) {
      hits.push({
        label: clean(label).replace(/\n/g, " "), body,
        assistant: m.role === "assistant", turn: m.role === "user" ? turn : undefined,
      });
    }
  }
  return { hits: hits.reverse(), turns: turns.reverse() };
}

// Keep complete shortcuts. In a narrow split, drop lower-priority hints instead of clipping a key.
function shortcuts(theme: Theme, width: number, keys: [string, string][]) {
  let text = width > 40 ? "  " : " ";
  for (const [key, label] of keys) {
    const hint = theme.fg("accent", key) + " " + theme.fg("muted", label);
    if (visibleWidth(text + hint) > width) break;
    text += hint + (width >= 85 ? "    " : "  ");
  }
  return truncateToWidth(text, width, "", true);
}

function questionList(theme: Theme, turns: Turn[], keyword: string) {
  const input = new Input({ prompt: "搜索提问  ", placeholder: "输入关键词", placeholderStyle: s => theme.fg("dim", s) });
  input.focused = true;
  input.setValue(keyword);
  const query = () => input.getValue().trim().replace(/\s+/g, " ").toLowerCase();
  function filter() {
    const term = query();
    return term ? turns.filter(t => t.question.toLowerCase().includes(term)) : turns;
  }
  let results = filter(), selected = 0, page = 1;
  function move(delta: number) {
    selected = Math.max(0, Math.min(results.length - 1, selected + delta));
  }
  return {
    get current() { return results[selected]; },
    get position() { return `${results.length ? selected + 1 : 0}/${results.length}`; },
    get length() { return results.length; },
    move,
    select(turn: Turn) {
      if (!results.includes(turn)) {
        input.setValue(keyword);
        results = filter();
      }
      selected = Math.max(0, results.indexOf(turn));
    },
    handleInput(data: string) {
      if (matchesKey(data, "up")) move(-1);
      else if (matchesKey(data, "down")) move(1);
      else if (matchesKey(data, "pageUp")) move(-page);
      else if (matchesKey(data, "pageDown")) move(page);
      else {
        const before = input.getValue();
        if (matchesKey(data, "ctrl+u")) input.setValue("");
        else input.handleInput(data);
        const value = clean(input.getValue());
        if (value !== input.getValue()) input.setValue(value);
        if (value !== before) {
          results = filter();
          selected = 0;
        }
      }
    },
    render(width: number, height: number) {
      const rows: string[] = [];
      const fit = (s: string) => truncateToWidth(s, width, "…", true);
      if (height >= 4) rows.push(theme.bg("selectedBg", fit(theme.bold(`  提问  ${this.position}`))));
      if (height >= 2) rows.push(fit(input.render(width)[0]!));
      page = height - rows.length - (height >= 3 ? 1 : 0);
      const start = Math.max(0, Math.min(selected - Math.floor(page / 2), results.length - page));
      const term = query();
      for (let i = start; i < start + page; i++) {
        const turn = results[i];
        if (!turn) {
          rows.push(fit(!results.length && i === 0 ? "  没有匹配的提问" : ""));
          continue;
        }
        const prefix = (i === selected ? "▸ " : "  ") + (turn.answer ? "" : "[暂无回答] ");
        let preview = turn.question;
        // Long prompts often share a preamble. Keep the matching phrase in view.
        if (term) {
          const column = visibleWidth(preview.slice(0, preview.toLowerCase().indexOf(term)));
          const space = width - visibleWidth(prefix);
          if (column > 0 && column + visibleWidth(term) >= space)
            preview = "…" + sliceByColumn(preview, column, width, true);
        }
        const line = fit(prefix + preview);
        rows.push(i === selected ? theme.bg("selectedBg", line) : line);
      }
      if (height >= 3) rows.push(shortcuts(theme, width, [
        ["Enter", "回答"], ["↑↓", "选择"], ["Esc", "返回"], ["Ctrl+U", "清空"], ["Ctrl+C", "退出"],
      ]));
      return rows;
    },
  };
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("recall", {
    description: "回看当前分支的消息，按 Tab 搜索提问和查看回答。/recall [--tools] [关键词]",
    async handler(args, ctx) {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("请在 Pi 交互终端使用 /recall。", "warning");
        return;
      }
      const tools = /^--tools(?:\s|$)/.test(args.trim());
      const keyword = clean(tools ? args.trim().slice(7) : args).replace(/\n/g, " ").trim();
      const query = keyword.toLowerCase();
      const { hits, turns } = search(ctx.sessionManager.getBranch(), query, tools);
      if (!hits.length) {
        ctx.ui.notify("当前分支没有匹配的消息。", "info");
        return;
      }

      // Pi composites overlays on top of the transcript. Paint every cell, even for one-line hits.
      await ctx.ui.custom<void>((tui, theme, _keys, done) => {
        const questions = questionList(theme, turns, keyword);
        let mode: "messages" | "questions" | "answer" = "messages";
        let index = 0, top = -1, page = 1, columns = 0;
        let raw = false, markdown = false;
        let lines: readonly string[] = [];
        let saved = { top, raw, lines, page };
        function show(next: typeof mode) {
          if (mode === "messages") saved = { top, raw, lines, page };
          mode = next;
          columns = 0;
          if (next === "messages") {
            // Resize calculations must use the original message, not the last answer.
            ({ top, raw, lines, page } = saved);
          } else {
            top = -1;
            raw = false;
          }
        }
        const clamp = () => { top = Math.max(0, Math.min(top, lines.length - page)); };
        const matches = (s: string) => mode === "messages" && !!query && stripTerminalSequences(s).toLowerCase().includes(query);
        return {
          invalidate() { columns = 0; },
          render(width) {
            const height = Math.max(1, tui.terminal.rows);
            if (mode === "questions") return questions.render(width, height);
            const turn = mode === "answer" ? questions.current : undefined;
            const hit: Hit = turn ? {
              label: turn.question, body: turn.answer ?? "该提问暂无完整回答。", assistant: !!turn.answer,
            } : hits[index]!;
            const highlight = !turn && !!query;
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
                  if (!lines.length || (highlight && !lines.some(matches))) markdown = false;
                } catch { markdown = false; }
              }
              if (!markdown) lines = wrapTextWithAnsi(hit.body, w);
              if (top < 0) {
                const first = highlight ? lines.findIndex(matches) : 0;
                top = Math.max(0, first - Math.min(2, page - 1));
              } else if (previous) top = Math.round(top * lines.length / previous);
            }
            if (atEnd) top = lines.length - page;
            clamp();
            const gap = " ".repeat(pad);
            const title = gap + theme.bold(turn ? `回答  ${questions.position}` : `回看  ${index + 1}/${hits.length}`) +
              "   " + hit.label + (highlight ? "   " + theme.fg("warning", keyword) : "");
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
            const keys: [string, string][] = [["Esc", turn ? "提问" : "返回"]];
            if (!turn) keys.push(["Tab", "提问"]);
            if (hit.turn) keys.push(["Enter", "回答"]);
            keys.push(["↑↓", "滚动"]);
            if ((turn ? questions.length : hits.length) > 1) keys.push(["←", "更早"], ["→", "更新"]);
            if (toggle) keys.push(["m", markdown ? "原文" : "排版"]);
            keys.push(["PgUp/Dn", "翻页"], ["g/G", "首尾"]);
            if (height >= 3) rows.push(shortcuts(theme, width, keys));
            return rows;
          },
          handleInput(data) {
            const esc = matchesKey(data, "escape");
            const enter = matchesKey(data, "enter");
            const hit = hits[index]!;
            if (matchesKey(data, "ctrl+c") || (mode !== "questions" && data === "q")) return done();
            if (mode === "messages" && esc) return done();
            if (esc || matchesKey(data, "tab")) {
              show(mode === "questions" ? "messages" : "questions");
            } else if (mode === "questions") {
              if (enter && questions.current) show("answer");
              else questions.handleInput(data);
            } else if (mode === "messages" && enter && hit.turn) {
              questions.select(hit.turn);
              show("answer");
            } else if (data === "m" && (mode === "answer" ? questions.current.answer : hit.assistant) &&
                       columns >= 16 && (markdown || raw)) {
              raw = !raw;
              columns = 0;
            } else if (matchesKey(data, "left") || matchesKey(data, "right")) {
              const delta = matchesKey(data, "left") ? 1 : -1;
              if (mode === "answer") {
                const before = questions.current;
                questions.move(delta);
                if (questions.current === before) return;
              } else {
                if (!hits[index + delta]) return;
                index += delta;
              }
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
