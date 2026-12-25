import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { initTheme, SessionManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import register from "../index.ts";

const user = content => ({ role: "user", content, timestamp: Date.now() });
const text = text => ({ type: "text", text });
const done = (body, reason = "stop") => ({
  type: "done", reason, message: { content: [{ type: "thinking", thinking: "secret" }, text(body)] },
});

function setup(stream = async function* () { yield done("完成"); }) {
  const s = { calls: [], notes: [], renders: 0, session: SessionManager.inMemory() };
  register({
    registerCommand(name, command) { assert.equal(name, "btw"); s.command = command; },
    on(event, cb) { assert.equal(event, "session_shutdown"); s.shutdown = cb; },
  });
  s.ctx = {
    mode: "tui", isIdle: () => false, model: { id: "mock", maxTokens: 8192 },
    sessionManager: s.session,
    modelRegistry: { streamSimple(model, context, opts) {
      s.calls.push({ model, context, opts, payload: JSON.parse(context.messages[0].content) });
      return stream();
    } },
    ui: {
      input: async () => s.input, notify: message => s.notes.push(message),
      custom(factory, options) {
        assert.equal(options.overlay, true);
        return new Promise(resolve => {
          s.options = options.overlayOptions;
          const tui = s.tui = { terminal: { rows: 16 }, requestRender() { s.renders++; } };
          const theme = { bold: s => s, fg: (_, s) => s, bg: (_, s) => s };
          s.view = factory(tui, theme, {}, resolve);
        });
      },
    },
  };
  s.start = async args => { s.pending = s.command.handler(args, s.ctx); await tick(); };
  s.close = async (key = "\x1b") => { s.view.handleInput(key); await s.pending; };
  s.screen = () => s.view.render(70).join("\n");
  return s;
}

test("uses the edited active branch, no tools or transcript writes even when busy", async () => {
  const s = setup();
  const sm = s.session;
  const old = sm.appendMessage(user("secret"));
  sm.appendContextEdit(old, { content: "修改后" });
  const removed = sm.appendMessage(user("secret"));
  sm.appendContextEdit(removed, null);
  sm.appendMessage(user('<skill name="review" location="/secret">\nsecret\n</skill>\n\n请检查'));
  sm.appendMessage(user([text("图片说明"), { type: "image", data: "secret" }]));
  sm.appendMessage({ role: "toolResult", content: [text("secret")] });
  sm.appendMessage({ role: "assistant", stopReason: "aborted", content: [text("secret")] });
  sm.appendMessage({ role: "assistant", stopReason: "stop", content: [
    { type: "thinking", thinking: "secret" }, text("答复"), { type: "toolCall", name: "secret" },
  ] });
  const before = JSON.stringify(sm.getEntries());
  await s.start("  为什么？ ");
  const [{ model, context, opts, payload }] = s.calls;
  assert.equal(model, s.ctx.model);
  assert.equal(payload.question, "为什么？");
  assert.deepEqual(payload.history.map(t => t.text), ["修改后", "请检查", "图片说明", "答复"]);
  assert.equal(context.tools, undefined);
  assert.doesNotMatch(JSON.stringify(context), /secret/);
  assert.equal(opts.cacheRetention, "none");
  assert.equal(opts.disableContinuation, true);
  assert.notEqual(opts.sessionId, sm.getSessionId());
  assert.match(s.screen(), /完成/);
  assert.doesNotMatch(s.screen(), /secret/);
  await s.close();
  assert.equal(JSON.stringify(sm.getEntries()), before);
});

test("no-context bypasses session access, and each question starts fresh", async () => {
  const s = setup();
  s.ctx.sessionManager = undefined;
  s.input = "临时";
  await s.start("--no-context");
  await s.close("q");
  await s.start("--no-context 新问题");
  await s.close();
  assert.deepEqual(s.calls.map(c => c.payload), [
    { history: [], question: "临时" }, { history: [], question: "新问题" },
  ]);
  assert.notEqual(s.calls[0].opts.sessionId, s.calls[1].opts.sessionId);
});

test("limits history by count and size, keeping the newest text", async () => {
  const s = setup();
  for (let i = 0; i < 20; i++) s.session.appendMessage(user("line " + i));
  await s.start("Q");
  assert.equal(s.calls[0].payload.history.length, 12);
  assert.equal(s.calls[0].payload.history[0].text, "line 8");
  await s.close();
  for (let i = 0; i < 4; i++) s.session.appendMessage(user("x".repeat(6000) + i));
  await s.start("Q");
  const rows = s.calls[1].payload.history;
  assert.equal(rows.length, 3);
  assert.ok(rows.every(t => t.text.length <= 4000));
  assert.ok(rows.at(-1).text.endsWith("3"));
  await s.close();
});

test("Esc aborts just this request, ignores late tokens and releases the busy guard", async () => {
  const gate = Promise.withResolvers();
  const s = setup(async function* () {
    yield { type: "thinking_delta", delta: "secret" };
    yield { type: "text_delta", delta: "流式显示" };
    await gate.promise;
    yield done("late");
  });
  await s.start("Q");
  assert.match(s.screen(), /流式显示/);
  assert.doesNotMatch(s.screen(), /secret/);
  await s.command.handler("duplicate", s.ctx);
  assert.equal(s.calls.length, 1);
  await s.close();
  assert.ok(s.calls[0].opts.signal.aborted);
  const renders = s.renders;
  gate.resolve();
  await tick();
  assert.equal(s.renders, renders);
  await s.start("next");
  s.shutdown();
  await s.pending;
  assert.ok(s.calls[1].opts.signal.aborted);
});

test("sanitizes, pads every row, scrolls and reflows across narrow terminals", async () => {
  const s = setup(async function* () {
    yield done("\x1b[31m开头\x1b[0m\n" + "测试 🙂\n".repeat(30) + "末尾", "length");
  });
  await s.start("test\x07");
  for (const w of [1, 4, 8, 17, 50, 95]) {
    const rows = s.view.render(w);
    assert.equal(rows.length, 16);
    assert.ok(rows.every(row => visibleWidth(row) === w), "width " + w);
    assert.doesNotMatch(rows.join("").replaceAll("\x1b[0m", ""), /[\x07\x1b]/);
  }
  assert.match(s.screen(), /开头/);
  s.view.handleInput("G");
  assert.match(s.screen(), /末尾[\s\S]+输出上限/);
  s.view.handleInput("g");
  assert.match(s.screen(), /开头/);
  await s.close();
});

test("failed or empty replies are visible without exposing provider details", async () => {
  for (const stream of [() => { throw Error("secret"); }, async function* () {
    yield { type: "error", error: { errorMessage: "secret" } };
  }, async function* () { yield done(""); }]) {
    const s = setup(stream);
    await s.start("Q");
    assert.match(s.screen(), /请求失败|未返回文本/);
    assert.doesNotMatch(s.screen(), /secret/);
    await s.close();
  }
});

test("cancelled input, invalid flag, missing model and non-TUI never call a provider", async () => {
  const s = setup();
  await s.command.handler("", s.ctx);
  await s.command.handler("--no-contex typo", s.ctx);
  await s.command.handler("Q", { ...s.ctx, model: undefined });
  await s.command.handler("Q", { ...s.ctx, mode: "print" });
  assert.equal(s.calls.length, 0);
  assert.equal(s.notes.length, 3);
});

test("standalone installation protects local changes", () => {
  const home = mkdtempSync(join(tmpdir(), "btw-"));
  const install = () => execFileSync("sh", ["../install.sh", "pi-btw"],
    { env: { HOME: home, PATH: process.env.PATH }, stdio: "pipe" });
  try {
    install();
    const file = join(home, ".pi/agent/extensions/pi-btw/index.ts");
    assert.deepEqual(readFileSync(file), readFileSync("index.ts"));
    writeFileSync(file, "modified");
    assert.throws(install);
    assert.equal(readFileSync(file, "utf8"), "modified");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("ambiguous, incomplete and wrapped skill blocks never expose instructions", async () => {
  const s = setup();
  const open = '<skill name="review" location="/secret">';
  s.session.appendMessage(user("保留此问题"));
  s.session.appendMessage(user(open + "\nexample\n</skill>\n\nsecret tail\n</skill>\n\n检查"));
  s.session.appendMessage(user(open + "\nsecret partial"));
  s.session.appendMessage(user([text("prefix"), text(open + "\nsecret body\n</skill>")]));
  s.session.appendMessage(user(open + "\nsecret\n</skill>\n\n正常提问"));
  await s.start("Q");
  assert.doesNotMatch(JSON.stringify(s.calls[0].context), /secret/);
  assert.deepEqual(s.calls[0].payload.history.map(t => t.text), ["保留此问题", "正常提问"]);
  await s.close();
});

test("history truncation does not split surrogate pairs", async () => {
  const s = setup();
  s.session.appendMessage(user("🙂" + "a".repeat(3998)));
  s.session.appendMessage(user("x🙂" + "b".repeat(3998)));
  await s.start("Q");
  const history = s.calls[0].payload.history;
  assert.ok(history.every(t => t.text.isWellFormed() && t.text.length <= 4000));
  assert.ok(history[0].text.startsWith("🙂"));
  assert.equal(history[1].text, "…" + "b".repeat(3998));
  await s.close();
});

test("shutdown dismisses a pending question before any model call", async () => {
  const s = setup();
  let inputSignal;
  s.ctx.ui.input = (_title, _placeholder, options) => {
    inputSignal = options?.signal;
    return new Promise(resolve => inputSignal?.addEventListener("abort", () => resolve(undefined)));
  };
  await s.start("");
  s.shutdown();
  assert.ok(inputSignal?.aborted);
  await s.pending;
  assert.equal(s.calls.length, 0);
});

test("only the retained messages on the selected branch enter the request", async () => {
  const s = setup();
  const sm = s.session;
  const root = sm.appendMessage(user("before compaction"));
  sm.appendMessage(user("sibling"));
  sm.branch(root);
  const kept = sm.appendMessage(user("old"));
  sm.appendContextEdit(kept, { content: "edited" });
  sm.appendCompaction("summary", kept, 123);
  sm.appendMessage(user("latest"));
  await s.start("Q");
  assert.deepEqual(s.calls[0].payload.history.map(t => t.text), ["edited", "latest"]);
  await s.close();
});

test("a short answer covers every cell including after a resize", async () => {
  const s = setup();
  await s.start("检查");
  assert.deepEqual(s.options, { width: "100%", maxHeight: "100%", margin: 0, anchor: "top-left" });
  for (const [rows, cols] of [[24, 96], [7, 30], [36, 142], [2, 8], [1, 1]]) {
    s.tui.terminal.rows = rows;
    s.view.invalidate();
    const frame = s.view.render(cols);
    assert.equal(frame.length, rows);
    assert.ok(frame.every(line => visibleWidth(line) === cols));
  }
  s.tui.terminal.rows = 16;
  assert.match(s.screen(), /\/btw --last/);
  await s.close();
});

test("reopen retains the reading position without needing a model or reading main messages", async () => {
  const s = setup(async function* () { yield done("line\n".repeat(40) + "LAST_ROW"); });
  await s.start("临时问题");
  s.screen();
  s.view.handleInput("G");
  assert.match(s.screen(), /LAST_ROW/);
  await s.close();
  const previous = s.view;
  s.ctx.model = undefined;
  s.ctx.sessionManager.buildSessionProjection = () => assert.fail("read transcript");
  await s.start("--last");
  assert.notEqual(s.view, previous);
  assert.match(s.screen(), /LAST_ROW/);
  s.view.handleInput("g");
  assert.match(s.screen(), /临时问题/);
  await s.close();
  assert.equal(s.calls.length, 1);
  assert.equal(s.session.getEntries().length, 0);
});

test("partial answers can be recovered without restarting a cancelled stream", async () => {
  const gate = Promise.withResolvers();
  const s = setup(async function* () {
    yield { type: "text_delta", delta: "已收到的内容" };
    await gate.promise;
    yield done("不该显示");
  });
  await s.start("--no-context 临时问题");
  await s.close("q");
  gate.resolve();
  await tick();
  await s.start("--last");
  assert.match(s.screen(), /已收到的内容/);
  assert.match(s.screen(), /已取消/);
  assert.doesNotMatch(s.screen(), /不该显示|回答中/);
  await s.close();
  assert.equal(s.calls.length, 1);
});

test("only the latest five are kept, switching and clearing do not send prompts", async () => {
  const s = setup();
  for (let n = 1; n <= 6; n++) {
    await s.start("question-" + n);
    await s.close();
  }
  await s.start("--last");
  assert.match(s.screen(), /question-6/);
  for (let n = 0; n < 6; n++) s.view.handleInput("\x1b[D");
  assert.match(s.screen(), /question-2/);
  s.view.handleInput("\x1b[C");
  assert.match(s.screen(), /question-3/);
  await s.close();
  await s.command.handler("--clear", s.ctx);
  await s.command.handler("--last", s.ctx);
  assert.match(s.notes.at(-1), /没有/);
  assert.equal(s.calls.length, 6);
  assert.ok(s.calls.every(c => c.payload.history.length === 0));
});

test("a different session and shutdown both discard temporary questions", async () => {
  const s = setup();
  await s.command.handler("--last", s.ctx);
  assert.match(s.notes.at(-1), /没有/);
  await s.start("private");
  await s.close();
  s.ctx.sessionManager = SessionManager.inMemory();
  await s.command.handler("--last", s.ctx);
  assert.match(s.notes.at(-1), /没有/);
  await s.start("private2");
  s.shutdown();
  await s.pending;
  await s.command.handler("--last", s.ctx);
  assert.match(s.notes.at(-1), /没有/);
  assert.equal(s.calls.length, 2);
});

test("reopening after reflow keeps the visible paragraph and the end of the answer", async () => {
  initTheme("dark", false);
  const paragraphs = Array.from({ length: 50 }, (_, i) => "P" + i + " " + "正文".repeat(15));
  const s = setup(async function* () { yield done(paragraphs.join("\n\n")); });
  await s.start("Q");
  const screen = width => s.view.render(width).join("\n");
  screen(90);
  s.view.handleInput("\x1b[6~");
  s.view.handleInput("\x1b[6~");
  const first = screen(90).match(/P\d+/)[0];
  assert.notEqual(first, "P0");
  await s.close();
  await s.start("--last");
  assert.equal(screen(30).match(/P\d+/)[0], first);
  screen(90);
  s.view.handleInput("G");
  assert.match(screen(90), /P49/);
  await s.close();
  await s.start("--last");
  assert.match(screen(30), /P49/);
  await s.close();
  assert.equal(s.calls.length, 1);
});

test("switch then jump or toggle before the next frame uses the selected reply", async () => {
  initTheme("dark", false);
  let n = 0;
  const s = setup(async function* () { yield done(n++ ? "短" : "正文\n".repeat(80) + "**END**"); });
  await s.start("long");
  await s.close();
  await s.start("short");
  s.screen();
  s.view.handleInput("\x1b[D");
  s.view.handleInput("G");
  assert.match(s.screen(), /END/);
  assert.doesNotMatch(s.screen(), /\*\*END\*\*/);
  s.view.handleInput("m");
  assert.match(s.screen(), /\*\*END\*\*/);
  await s.close();
  assert.equal(s.calls.length, 2);
});
