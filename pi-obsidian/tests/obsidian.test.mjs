import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initTheme } from "@earendil-works/pi-coding-agent";
import register, { dialogue } from "../index.ts";

const tmp = mkdtempSync(join(tmpdir(), "pi-obsidian-"));
const old = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = tmp;
initTheme("dark");
after(() => {
  if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = old;
  rmSync(tmp, { recursive: true, force: true });
});

const config = join(tmp, "obsidian.json"), guide = join(tmp, "SKILL.md");
writeFileSync(guide, "---\nname: obsidian-markdown\n---\nTEST_FORMAT_GUIDE");
const text = text => ({ type: "text", text });
const user = content => ({ type: "message", id: "q", message: { role: "user", content } });
const reply = (content, stopReason = "stop") => ({ type: "message", id: "a",
  message: { role: "assistant", content: typeof content === "string" ? [text(content)] : content, stopReason } });
const remote = name => ({ type: "custom", customType: "pi-remote-workspace", data: { name, host: "secret.host", root: "/private/project" } });
const read = file => readFileSync(file, "utf8");

function fixture(branch = [user("Question"), reply("Result")], markers = []) {
  const vault = mkdtempSync(join(tmp, "Vault with spaces "));
  writeFileSync(config, JSON.stringify({ vault }));
  const notices = [], requests = [], events = {};
  const skill = { name: "skill:obsidian-markdown", source: "skill", sourceInfo: { path: guide, scope: "user" } };
  let command;
  register({
    on: (name, handler) => { events[name] = handler; },
    registerCommand: (name, spec) => { assert.equal(name,"obsidian"); command = spec; },
    getCommands: () => [skill],
  });
  const ctx = {
    mode: "tui", isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: {
      getBranch: () => branch, getEntries: () => [...markers, ...branch, user("unrelated-branch")],
      getLeafId: () => "leaf", getSessionId: () => "original-session",
    },
    model: { id: "mock" },
    modelRegistry: {
      async complete(...args) {
        requests.push(args);
        return reply([{ type:"thinking", thinking:"SECRET" }, text("# Summary\n\n[[Kernel]]")]).message;
      },
    },
    ui: {
      notify: (message, level) => notices.push({message, level}),
      custom: build => new Promise(resolve => {
        const loader = build({requestRender(){}}, {fg:(_,value)=>value}, {}, value => {
          loader.dispose();
          resolve(value);
        });
      }),
    },
  };
  return { vault, ctx, notices, requests, skill, events, run: (args="") => command.handler(args,ctx) };
}

test("dialogue keeps visible text only, not tools, reasoning, images or unsuccessful output", () => {
  const turns = dialogue([
    user([text("visible"), {type:"image", data:"IMAGE"}]),
    {type:"message", message:{role:"system",content:"SYSTEM"}},
    {type:"message", message:{role:"toolResult",content:[text("TOOL")]}},
    {type:"message", message:{role:"bashExecution",output:"TERMINAL"}},
    {type:"compaction",summary:"INTERNAL"},
    ...["pending","aborted","error","toolUse","length"].map(reason => reply("INCOMPLETE",reason)),
    reply([{type:"thinking",thinking:"THOUGHT"},{type:"toolCall",arguments:{}},text("answer")]),
  ]);
  assert.deepEqual(turns, [{role:"user", text:"visible"},{role:"assistant", text:"answer"}]);
});

test("context edits, removed messages and expanded skill prompts are respected", () => {
  assert.deepEqual(dialogue([user("secret"),reply("removed"),
    {type:"context_edit",targetId:"q",replacement:{content:"edited"}},
    {type:"context_edit",targetId:"a",replacement:null}]), [{role:"user",text:"edited"}]);
  assert.deepEqual(dialogue([user('<skill name="sample" location="/private/SKILL.md">\nINTERNAL\n</skill>\n\nJust this')]),
    [{role:"user",text:"Just this"}]);
});

test("last answer preserves Markdown, exclusive creation never overwrites even a symlink", async () => {
  const body = "# 笔记\n\n```mermaid\nflowchart TD\n  A --> B\n```\n\n| x |\n|---|\n| y |\n";
  const f = fixture([user("secret question"),reply(body)]);
  await f.run();
  const dir = join(f.vault,"Pi/local"), original = join(dir,"笔记.md");
  assert.ok(read(original).endsWith(body));
  assert.doesNotMatch(read(original), /secret question/);
  const external = join(tmp, "outside.md");
  writeFileSync(external,"untouched");
  symlinkSync(external,join(dir,"笔记 (2).md"));
  await f.run();
  assert.equal(read(external),"untouched");
  assert.ok(read(join(dir,"笔记 (3).md")).endsWith(body));
  assert.equal(f.requests.length,0);
});

test("log is chronological and scoped to the current branch and workspace", async () => {
  const f = fixture([user("first"),reply("second"),user("third")],[remote("vllm")]);
  writeFileSync(config,JSON.stringify({vault:f.vault,folder:"开发/记录"}));
  await f.run("--log GDN 复盘.md");
  const note = read(join(f.vault,"开发/记录/vllm/GDN 复盘.md"));
  assert.match(note,/workspace: "vllm"/);
  assert.match(note,/first[\s\S]+second[\s\S]+third/);
  assert.doesNotMatch(note,/unrelated-branch|secret.host|private\/project/);
  assert.equal(f.requests.length,0);
});

test("titles are filenames, including long UTF-8 titles and attempted directory traversal", async () => {
  const f = fixture();
  for (const title of ["../../outside","/tmp/demo: #x [a] | ^bb", "🧠".repeat(120)]) await f.run(title);
  const files = readdirSync(join(f.vault,"Pi/local"));
  assert.equal(files.length,3);
  assert.ok(files.every(n => !n.startsWith(".") && !/[#|^:[\]]/.test(n) && Buffer.byteLength(n) < 255));
  assert.ok(!existsSync(join(f.vault,"outside.md")));
});

test("unsafe paths and malformed workspace markers cannot escape the Vault", async () => {
  const f = fixture();
  for (const folder of ["../out","notes/../../out","/tmp",".obsidian","hidden/.sync","bad\\dir"]) {
    writeFileSync(config,JSON.stringify({vault:f.vault,folder}));
    await f.run();
    assert.equal(f.notices.at(-1).level,"error");
  }
  assert.deepEqual(readdirSync(f.vault),[]);
  for (const name of ["..","local","bad/name","../../other",null]) {
    const bad = fixture(undefined,[remote(name)]);
    await bad.run();
    assert.deepEqual(readdirSync(bad.vault),[]);
  }
  const link = fixture();
  const outside = mkdtempSync(join(tmp,"external-"));
  mkdirSync(join(link.vault,"Pi"));
  symlinkSync(outside,join(link.vault,"Pi/local"));
  await link.run();
  assert.equal(link.notices[0].level,"error");
  assert.deepEqual(readdirSync(outside),[]);
});

test("invalid arguments, missing model, busy and empty states do not write notes", async () => {
  const f = fixture([user("no answer")]);
  await f.run();
  await f.run("--unknown");
  await f.run("--log --summary");
  f.ctx.model = undefined;
  await f.run("--summary");
  f.ctx.isIdle = () => false;
  await f.run("--log");
  f.ctx.isIdle = () => true;
  f.ctx.hasPendingMessages = () => true;
  await f.run("--log");
  assert.equal(f.notices.length,6);
  assert.deepEqual(readdirSync(f.vault),[]);
  assert.equal(f.requests.length,0);
});

test("summary uses the active model, separate session and local user guide, without tools", async () => {
  const f = fixture(undefined,[remote("api")]);
  await f.run("--summary");
  assert.equal(f.requests.length,1,JSON.stringify(f.notices));
  const [model, request, options] = f.requests[0];
  assert.equal(model,f.ctx.model);
  assert.match(request.systemPrompt,/TEST_FORMAT_GUIDE/);
  assert.equal(request.tools,undefined);
  assert.doesNotMatch(JSON.stringify(request),/secret.host|private\/project|unrelated-branch|Vault with spaces/);
  assert.notEqual(options.sessionId,"original-session");
  const note = read(join(f.vault,"Pi/api/Summary.md"));
  assert.match(note,/\[\[Kernel\]\]/);
  assert.doesNotMatch(note,/SECRET/);
});

test("project skills cannot override the user guide and provider failures create no file", async () => {
  const f = fixture();
  f.skill.sourceInfo.scope = "project";
  await f.run("--summary");
  assert.equal(f.requests.length,0);
  f.skill.sourceInfo.scope = "user";
  f.ctx.modelRegistry.complete = async () => { throw Error("PROVIDER_ERROR_PRIVATE"); };
  await f.run("--summary");
  assert.match(f.notices.at(-1).message,/总结失败/);
  assert.doesNotMatch(f.notices.at(-1).message,/PROVIDER_ERROR_PRIVATE/);
  assert.deepEqual(readdirSync(f.vault),[]);
});

test("discard late summaries on branch or session changes and shutdown", async () => {
  for (const change of ["leaf","session","shutdown"]) {
    const f = fixture();
    f.ctx.modelRegistry.complete = async () => {
      if (change === "leaf") f.ctx.sessionManager.getLeafId = () => "new-leaf";
      if (change === "session") f.ctx.sessionManager.getSessionId = () => "new-session";
      if (change === "shutdown") f.events.session_shutdown();
      return reply("stale").message;
    };
    await f.run("--summary");
    assert.deepEqual(readdirSync(f.vault),[]);
    if (change !== "shutdown") assert.match(f.notices.at(-1).message,/会话已改变/);
  }
});
