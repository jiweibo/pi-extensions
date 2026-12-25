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

const answer = (text, stopReason = "stop") =>
  message("assistant", [{type:"text", text}], {stopReason});

test("Enter on a user hit opens the completed answer even without the keyword", async () => {
  const v = await open([
    message("user", "复查 GDN 跳变"),
    answer("我先查看日志", "toolUse"),
    message("toolResult", "内部日志", {toolName:"bash"}),
    answer("**定位到归约顺序**"),
    message("user", "下一轮"), answer("不相关"),
  ], "gdn");
  assert.match(v.screen().at(-1), /Tab 提问.*Enter 回答/);
  v.key("\r");
  const frame = v.screen().join("\n");
  assert.match(frame, /回答\s+1\/1.*复查 GDN 跳变/);
  assert.match(frame, /定位到归约顺序/);
  assert.doesNotMatch(frame, /不相关|内部日志|先查看|\*\*/);
  v.key("m");
  assert.match(v.screen().join("\n"), /\*\*定位到归约顺序\*\*/);
  v.key("\x1b");
  assert.match(v.screen().join("\n"), /搜索提问\s+gdn/);
  v.key("\x1b");
  assert.match(v.screen()[0], /回看.*用户/);
  v.key("\x1b");
  assert.ok(v.closed());
});

test("Tab searches only prompts and keeps identical prompts paired by position", async () => {
  const v = await open([
    message("user", "测量 Qwen"), answer("旧结果"),
    message("user", "无关"), answer("仅回答包含 Qwen"),
    message("user", [{type:"text",text:"测量 Qwen"}]), answer("新结果"),
  ]);
  v.key("\t");
  assert.match(v.screen()[0], /提问\s+1\/3/);
  v.key("q");
  v.key("w");
  assert.equal(v.closed(), false);
  assert.match(v.screen()[0], /提问\s+1\/2/);
  assert.doesNotMatch(v.screen().join("\n"), /无关|新结果|旧结果/);
  v.key("\x1b[B");
  v.key("\r");
  assert.match(v.screen().join("\n"), /旧结果/);
  v.key("\x1b[C");
  assert.match(v.screen().join("\n"), /新结果/);
  v.key("\x1b[D");
  v.key("\x1b");
  assert.match(v.screen()[0], /提问\s+2\/2/);
  v.key("x");
  v.key("\r");
  assert.match(v.screen().join("\n"), /没有匹配的提问/);
  v.key("\x7f");
  assert.match(v.screen()[0], /提问\s+1\/2/);
  v.key("\x15");
  v.key("无关");
  v.key("\r");
  assert.match(v.screen().join("\n"), /仅回答包含 Qwen/);
  v.key("q");
  assert.ok(v.closed());
});

test("pending, interrupted, image-only and consecutive requests never borrow a reply", async () => {
  const v = await open([
    message("user", "早期"), answer("有效回答"),
    message("user", "随后"), answer("中间结果", "toolUse"),
    message("user", [{type:"image",data:"hidden"}]), answer("图片的回答"),
    message("user", "连续提问"), message("user", "被打断"), answer("半截", "aborted"),
    message("user", "等待"), answer("出错", "error"),
  ]);
  v.key("\t");
  assert.match(v.screen()[0], /提问\s+1\/5/);
  v.key("\r");
  for (let i = 0; i < 4; i++) {
    assert.match(v.screen().join("\n"), /暂无完整回答/);
    v.key("\x1b[D");
  }
  assert.match(v.screen().join("\n"), /有效回答/);
});

test("leaving a short answer restores the exact original scroll position and format", async () => {
  const v = await open([
    message("user","第一轮"), answer("短回答"),
    message("user","第二轮"), answer(Array.from({length:100}, (_, i) => "**第" + i + "行**").join("\n")),
  ]);
  v.screen();
  v.key("m");
  v.screen();
  v.key("\x1b[6~");
  const before = v.screen();
  v.key("\t");
  v.key("\x1b[B");
  v.key("\r");
  assert.match(v.screen().join("\n"), /短回答/);
  v.key("\x1b");
  v.key("\t");
  assert.deepEqual(v.screen(), before);
});

test("list and answer fill tiny panes, page safely and accept pasted Unicode", async () => {
  const v = await open(Array.from({length:24}, (_, i) =>
    [message("user", "中文🙂问题 " + i), answer("消息 " + i)]).flat());
  v.key("\t");
  v.key("\x1b[200~中文🙂\x1b[201~");
  for (const w of [1,2,6,11,16,28,68]) for (const h of [1,2,3,4,8,15]) v.screen(w,h);
  v.screen(48, 8);
  v.key("\x1b[6~");
  assert.match(v.screen(48,8).join("\n"), /▸ 中文🙂问题 18/);
  v.key("\r");
  assert.match(v.screen().join("\n"), /消息 18/);
  for (const w of [1,2,6,16,28,68]) for (const h of [1,2,3,7,15]) v.screen(w,h);
  v.key("\x1b");
  v.key("\x03");
  assert.ok(v.closed());
});

test("tool-only hits cannot masquerade as questions, and long prompts show the match", async () => {
  const v = await open([
    message("user", "长问题🙂".repeat(30) + "\n精度差异"),
    message("toolResult", "日志标记", {toolName:"用户"}),
    answer("回归结果"),
  ], "--tools 日志标记");
  v.key("\r");
  assert.match(v.screen()[0], /回看/);
  v.key("\t");
  assert.match(v.screen().join("\n"), /没有匹配的提问/);
  v.key("\x15");
  v.key("精度");
  assert.match(v.screen(32,7).join("\n"), /▸ …精度差异/);
  v.key("\r");
  assert.match(v.screen().join("\n"), /回归结果/);
  v.key("\x1b");
  v.key("\x1b");
  assert.match(v.screen()[0], /回看.*日志标记/);
});
