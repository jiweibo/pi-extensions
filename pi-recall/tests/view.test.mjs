import { test } from "node:test";
import assert from "node:assert/strict";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { compositeTuiLine, stripTerminalSequences as plain, visibleWidth } from "@earendil-works/pi-tui";
import register from "../index.ts";

initTheme("dark");
const message = (role, content, other = {}) => ({type:"message", message:{role, content, ...other}});
const theme = {
  bold: text => "\x1b[1m" + text + "\x1b[22m",
  fg: (_, text) => "\x1b[34m" + text + "\x1b[39m",
  bg: (_, text) => "\x1b[44m" + text + "\x1b[49m",
};

async function open(branch, args = "") {
  let command, view, closed = false;
  const tui = {terminal:{rows:24}, requestRender(){}};
  register({registerCommand: (name, spec) => { assert.equal(name,"recall"); command = spec; }});
  await command.handler(args, {
    mode:"tui", sessionManager:{getBranch: () => branch},
    ui:{custom(build, options) {
      assert.equal(options.overlay, true);
      assert.equal(options.overlayOptions.width, "100%");
      assert.equal(options.overlayOptions.maxHeight, "100%");
      assert.equal(options.overlayOptions.margin, 0);
      view = build(tui, theme, {}, () => { closed = true; });
    }},
  });
  function screen(cols = 88, rows = 24) {
    tui.terminal.rows = rows;
    const frame = view.render(cols);
    assert.equal(frame.length, rows, "every terminal row must be repainted");
    return frame.map(line => {
      assert.equal(visibleWidth(line), cols, "every line must fit and cover the viewport");
      // Use Pi's compositor over a simulated old transcript, including the blank rows.
      const merged = plain(compositeTuiLine("X".repeat(cols), line, 0, cols, cols));
      assert.equal(merged, plain(line));
      return merged.trimEnd();
    });
  }
  return {screen, key: key => view.handleInput(key), closed: () => closed, invalidate: () => view.invalidate()};
}

test("long to short, then resize: the underlying transcript never shows through", async () => {
  const long = Array.from({length: 100}, (_, i) => "输出行 " + i).join("\n");
  const v = await open([message("user","仅一行"),message("assistant",long)]);
  assert.match(v.screen(116,32)[0], /1\/2/);
  v.key("G");
  assert.match(v.screen(116,32).join("\n"), /输出行 99/);
  assert.match(v.screen(56,15).join("\n"), /输出行 99/);
  v.key("\x1b[D");
  for (const [w,h] of [[56,15],[28,8],[120,36],[40,12],[80,24]]) {
    v.invalidate();
    const lines = v.screen(w,h);
    assert.match(lines[0], /回看\s+2\/2/);
    assert.match(lines.at(-1), /Esc 返回/);
    assert.doesNotMatch(lines.at(-1), /…/);
    assert.deepEqual(lines.slice(1,-1).map(l => l.trim()).filter(l => l && !/^─+$/.test(l)), ["仅一行"]);
  }
  v.key("\x1b[C");
  assert.match(v.screen().join("\n"), /输出行 0/);
  v.key("\x1b");
  assert.ok(v.closed());
});

test("Markdown is readable and the source view preserves the original message", async () => {
  const text = "## GDN 精度\n\n**检查**数值\n\n| 版本 | 状态 |\n| --- | --- |\n| A | 通过 |";
  const v = await open([message("assistant",text)],"gdn");
  const body = () => v.screen().slice(1,-1).join("\n");
  assert.match(body(), /▸\s*GDN 精度/);
  assert.match(body(), /│.*通过.*│/);
  assert.doesNotMatch(body(), /\*\*检查\*\*/);
  v.key("m");
  assert.match(body(), /\*\*检查\*\*/);
  assert.match(body(), /## GDN 精度/);
  v.key("m");
  assert.doesNotMatch(body(), /## GDN 精度/);
  const marker = await open([message("assistant",text)], "**检查**");
  assert.match(marker.screen().slice(1).join("\n"), /\*\*检查\*\*/);
});

test("a match in the middle is visible after formatting and scroll keys stay bounded", async () => {
  const v = await open([message("assistant","first\n" + "row\n".repeat(75) + "**Find_Me**\n" + "more\n".repeat(50) + "last")], "find_me");
  assert.match(v.screen(45,10).slice(1).join("\n"), /Find_Me/);
  v.key("g");
  assert.match(v.screen(45,10).join("\n"), /first/);
  v.key("\x1b[6~");
  assert.doesNotMatch(v.screen(45,10).join("\n"), /first/);
  v.key("G");
  assert.match(v.screen(45,10).join("\n"), /last/);
  v.key("q");
  assert.ok(v.closed());
});

test("tool logs stay literal, with terminal commands and non-text blocks removed", async () => {
  const v = await open([message("toolResult",[
    {type:"text",text:"\x1b[2J**raw**\x1b]0;SECRET\x07\n日志"},
    {type:"thinking",thinking:"SECRET"}, {type:"image",data:"SECRET"}
  ],{toolName:"bash\nlog"})], "--tools");
  v.key("m");
  const frame = v.screen().join("\n");
  assert.match(frame, /bash log/);
  assert.match(frame, /\*\*raw\*\*/);
  assert.doesNotMatch(frame, /SECRET|排版|原文/);
});

test("Unicode, long query and tiny panes respect exact terminal dimensions", async () => {
  const query = "中🙂文".repeat(10);
  const v = await open([message("user",query + "e\u0301")],query);
  for (const cols of [1,2,5,8,16,24,35,36,47,48,80,132]) {
    for (const rows of [1,2,3,7,11,12,24]) v.screen(cols,rows);
  }
  v.key("\x03");
  assert.ok(v.closed());
});
