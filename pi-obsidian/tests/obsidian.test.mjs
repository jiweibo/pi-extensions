import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initTheme } from "@earendil-works/pi-coding-agent";
import register, { cliCandidates, dialogue, discoverVault, parseObsidianCliState } from "../index.ts";

const tmp = mkdtempSync(join(tmpdir(), "pi-obsidian-"));
const old = process.env.PI_CODING_AGENT_DIR;
const oldCli = process.env.OBSIDIAN_CLI;
const oldTestVault = process.env.PI_TEST_VAULT;
const oldTestFolder = process.env.PI_TEST_FOLDER;
const cli = join(tmp, "obsidian-cli");
writeFileSync(cli, `#!/bin/sh
case "$*" in
  "vault info=path") printf '%s\\n' "$PI_TEST_VAULT" ;;
  "eval code="*) printf '=> {"path":"%s","newFileLocation":"folder","newFileFolderPath":%s}\\n' "$PI_TEST_VAULT" "$PI_TEST_FOLDER" ;;
  *) exit 2 ;;
esac
`);
chmodSync(cli, 0o700);
process.env.PI_CODING_AGENT_DIR = tmp;
process.env.OBSIDIAN_CLI = cli;
initTheme("dark");
after(() => {
  if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = old;
  if (oldCli === undefined) delete process.env.OBSIDIAN_CLI;
  else process.env.OBSIDIAN_CLI = oldCli;
  if (oldTestVault === undefined) delete process.env.PI_TEST_VAULT;
  else process.env.PI_TEST_VAULT = oldTestVault;
  if (oldTestFolder === undefined) delete process.env.PI_TEST_FOLDER;
  else process.env.PI_TEST_FOLDER = oldTestFolder;
  rmSync(tmp, { recursive: true, force: true });
});

const guide = join(tmp, "SKILL.md");
writeFileSync(guide, "---\nname: obsidian-markdown\n---\nTEST_FORMAT_GUIDE");
const text = text => ({ type: "text", text });
const user = content => ({ type: "message", id: "q", message: { role: "user", content } });
const reply = (content, stopReason = "stop") => ({ type: "message", id: "a",
  message: { role: "assistant", content: typeof content === "string" ? [text(content)] : content, stopReason } });
const remote = name => ({ type: "custom", customType: "pi-remote-workspace", data: { name, host: "secret.host", root: "/private/project" } });
const read = file => readFileSync(file, "utf8");

function fixture(branch = [user("Question"), reply("Result")], markers = []) {
  const vault = mkdtempSync(join(tmp, "Vault with spaces "));
  process.env.PI_TEST_VAULT = vault;
  process.env.PI_TEST_FOLDER = JSON.stringify("Pi");
  const notices = [], requests = [], menus = [], events = {};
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
      select: async (_, choices) => {
        menus.push(choices);
        return choices.find(choice => choice.startsWith("默认  "));
      },
      custom: build => new Promise(resolve => {
        const loader = build({requestRender(){}}, {fg:(_,value)=>value}, {}, value => {
          loader.dispose();
          resolve(value);
        });
      }),
    },
  };
  return { vault, ctx, notices, requests, menus, skill, events, run: (args="") => command.handler(args,ctx) };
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

test("parses the JSON result emitted by Obsidian eval", () => {
  assert.deepEqual(parseObsidianCliState("Obsidian CLI\n{\"path\":\"/tmp/Vault\",\"newFileLocation\":\"folder\",\"newFileFolderPath\":\"Notes\"}\n"), {
    path: "/tmp/Vault", newFileLocation: "folder", newFileFolderPath: "Notes",
  });
  assert.equal(parseObsidianCliState("not json"), undefined);
});

test("eval accepts prefixed and quoted JSON, never JSON from an error", () => {
  const state = { path: "/tmp/My Vault", newFileLocation: "folder", newFileFolderPath: "技术" };
  const json = JSON.stringify(state);
  for (const result of [json, JSON.stringify(json)]) {
    assert.deepEqual(parseObsidianCliState("Ready\r\n\x1b[32m=> " + result + "\x1b[0m\r\n"), state);
  }
  assert.equal(parseObsidianCliState("Error: " + json), undefined);
  assert.equal(parseObsidianCliState(json + "\nError: not ready"), undefined);
});

test("uses the native path and applies settings only from the same Vault", async () => {
  const vault = realpathSync(mkdtempSync(join(tmp, "CLI 笔记 Vault ")));
  const calls = [];
  const found = await discoverVault(async args => {
    calls.push(args);
    if (args[0] === "vault") return "2026-02-10 21:58:49 Loading updated app package /private/x\r\n" + vault + "\r\n";
    return "=> " + JSON.stringify({path: vault, newFileLocation: "folder", newFileFolderPath: "技术/记录"});
  });
  assert.deepEqual(calls[0], ["vault", "info=path"]);
  assert.equal(calls[1][0], "eval");
  assert.deepEqual(found, { root: vault, folder: "技术/记录" });
  await assert.rejects(discoverVault(async ([name]) => name === "vault" ? vault : JSON.stringify({path: tmp})), /路径不一致/);
});

test("macOS discovery respects explicit overrides and checks the registered and bundled CLI after PATH", () => {
  assert.deepEqual(cliCandidates("darwin", "/custom path/obsidian"), ["/custom path/obsidian"]);
  assert.deepEqual(cliCandidates("darwin", ""), ["obsidian", "/usr/local/bin/obsidian",
    "/Applications/Obsidian.app/Contents/MacOS/obsidian-cli"]);
  assert.deepEqual(cliCandidates("linux", ""), ["obsidian"]);
});

test("optional eval errors and timeouts cannot block a known Vault", async () => {
  const root = realpathSync(tmp);
  for (const response of ["", "Error: unavailable", "invalid json", null]) {
    const found = await discoverVault(async ([cmd]) => {
      if (cmd === "vault") return root;
      if (response === null) throw Error("timed out");
      return response;
    });
    assert.deepEqual(found, { root, folder: "Pi" });
  }
});

test("empty, ambiguous and inaccessible paths fail closed without eval, even for exit zero", async () => {
  for (const value of ["", "Error: no vault", "relative", "/", tmp + "\n" + tmp, tmp + "/missing", "Error: failed\n" + tmp]) {
    let calls = 0;
    await assert.rejects(discoverVault(async () => { calls++; return value; }), /Vault 路径/);
    assert.equal(calls, 1);
  }
});

test("a missing or non-executable CLI cannot fall back to OBSIDIAN_VAULT or trigger a summary", async () => {
  const previous = process.env.OBSIDIAN_VAULT;
  process.env.OBSIDIAN_VAULT = tmp;
  try {
    const f = fixture();
    process.env.OBSIDIAN_CLI = join(tmp, "missing-cli");
    await f.run("--log");
    assert.match(f.notices.at(-1).message, /找不到 OBSIDIAN_CLI/);
    process.env.OBSIDIAN_CLI = guide;
    await f.run("--summary");
    assert.match(f.notices.at(-1).message, /无权执行/);
    assert.equal(f.requests.length, 0);
    assert.deepEqual(readdirSync(f.vault), []);
  } finally {
    process.env.OBSIDIAN_CLI = cli;
    if (previous === undefined) delete process.env.OBSIDIAN_VAULT;
    else process.env.OBSIDIAN_VAULT = previous;
  }
});

test("native path failures stop before writing or requesting the model, with no raw CLI output", async () => {
  const f = fixture();
  const script = join(tmp, "failed-cli");
  process.env.OBSIDIAN_CLI = script;
  try {
    for (const [command, diagnostic] of [
      ['echo "Error: PRIVATE" >&2; exit 1', /调用失败/],
      ['echo "Error: PRIVATE"', /未返回唯一/],
      ['exec sleep 12', /响应超时/],
    ]) {
      writeFileSync(script, "#!/bin/sh\n" + command + "\n", { mode: 0o700 });
      await f.run("--summary");
      assert.match(f.notices.at(-1).message, diagnostic);
      assert.doesNotMatch(f.notices.at(-1).message, /PRIVATE|obsidian-markdown/);
    }
    assert.equal(f.requests.length, 0);
    assert.deepEqual(readdirSync(f.vault), []);
  } finally { process.env.OBSIDIAN_CLI = cli; }
});

test("remote --log uses the local native path without skill or eval, --to skips eval entirely", async () => {
  const f = fixture(undefined, [remote("vllm")]);
  f.skill.sourceInfo.scope = "project";
  const script = join(tmp, "path-only");
  writeFileSync(script, `#!/bin/sh
case "$*" in
  "vault info=path") echo "$PI_TEST_VAULT" ;;
  "eval code="*) echo "attempt" >> "$0.calls"; echo "Error: disabled"; exit 1 ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  process.env.OBSIDIAN_CLI = script;
  try {
    await f.run("--log Record");
    assert.match(read(join(f.vault, "Pi/vllm/Record.md")), /Question/);
    await f.run("--log --to Notes Direct");
    assert.match(read(join(f.vault, "Notes/Direct.md")), /Result/);
    assert.equal(read(script + ".calls"), "attempt\n");
    assert.equal(f.requests.length, 0);
    assert.equal(f.menus.length, 1);
  } finally { process.env.OBSIDIAN_CLI = cli; }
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
  process.env.PI_TEST_FOLDER = JSON.stringify("开发/记录");
  await f.run("--log GDN 复盘.md");
  const note = read(join(f.vault,"开发/记录/vllm/GDN 复盘.md"));
  assert.match(note,/workspace: "vllm"/);
  assert.match(note,/first[\s\S]+second[\s\S]+third/);
  assert.doesNotMatch(note,/unrelated-branch|secret.host|private\/project/);
  assert.equal(f.requests.length,0);
});

test("answer, log and summary wait for confirmation even with a match or an empty Vault", async () => {
  for (const command of ["", "--log", "--summary"]) {
    const f = fixture();
    const menus = [];
    f.ctx.ui.select = async (_, options) => { menus.push(options); return undefined; };
    await f.run(command);
    assert.deepEqual(menus[0], ["默认  Pi/local", "输入其他目录…"], command);
    assert.deepEqual(readdirSync(f.vault), []);
    const match = command === "--summary" ? "Kernel" : "Result";
    mkdirSync(join(f.vault, match));
    await f.run(command);
    assert.equal(menus[1][0], "推荐  " + match);
    assert.deepEqual(readdirSync(f.vault), [match]);
    assert.deepEqual(readdirSync(join(f.vault, match)), []);
    assert.equal(f.notices.length, 0);
    assert.equal(f.requests.length, command === "--summary" ? 2 : 0);
  }
});

test("explicit --auto opens the same picker as the default", async () => {
  const f = fixture();
  mkdirSync(join(f.vault, "Result"));
  const menus = [];
  f.ctx.ui.select = async (_, options) => { menus.push(options); return undefined; };
  await f.run();
  await f.run("--auto");
  assert.equal(menus.length, 2);
  assert.deepEqual(menus[0], menus[1]);
});

test("--to alone bypasses the picker in all modes and preserves SSH workspace metadata", async () => {
  const f = fixture(undefined, [remote("vllm")]);
  await f.run('--to "技术/AI Infra" GDN 分析');
  await f.run("--log --to '技术/AI Infra/' 记录");
  await f.run("--to . Root");
  for (const name of ["技术/AI Infra/GDN 分析", "技术/AI Infra/记录", "Root"]) {
    const note = read(join(f.vault, name + ".md"));
    assert.match(note, /workspace: "vllm"/);
    assert.match(note, /Result/);
  }
  assert.equal(f.requests.length, 0);
  await f.run("--to 专题/GDN --summary 复盘");
  assert.match(read(join(f.vault,"专题/GDN/复盘.md")), /Summary/);
  assert.doesNotMatch(JSON.stringify(f.requests), /专题|AI Infra/);
  assert.ok(!existsSync(join(f.vault, "Pi")));
  assert.equal(f.menus.length, 0);
  await f.run("Next");
  assert.equal(f.menus.length, 1);
  assert.ok(existsSync(join(f.vault, "Pi/vllm/Next.md")));
});

test("--to rejects conflicting flags, bad paths and symlinks", async () => {
  const f = fixture();
  const outside = mkdtempSync(join(tmp, "elsewhere-"));
  symlinkSync(outside, join(f.vault, "link"));
  for (const args of ["--to", "--to --summary", "--to --auto", "--to A --auto", "--auto --to A",
    "--to A --to B", "--auto --auto", '--to "unfinished', '--to ""', "--to /tmp", "--to ~/tmp",
    "--to A/../../B", "--to ..", "--to A//B", "--to .obsidian", "--to bad\\dir", "--to link/notes"]) {
    await f.run(args);
    assert.equal(f.notices.at(-1)?.level, "error", args);
  }
  assert.deepEqual(readdirSync(outside), []);
  assert.deepEqual(readdirSync(f.vault), ["link"]);
  assert.equal(f.requests.length, 0);
});

test("default picker ranks by title, content and sibling note names, leaving the decision to the user", async () => {
  const f = fixture([user("private"), reply("CUDA 调度，批量推理")], [remote("demo")]);
  for (const dir of ["技术/vLLM", "技术/vLLM/精度", "其他/推理", "CUDA", "私密", ".hidden/GDN", "草稿"]) {
    mkdirSync(join(f.vault, dir), {recursive:true});
  }
  writeFileSync(join(f.vault,"技术/vLLM/精度/GDN 复现.md"), "existing");
  writeFileSync(join(f.vault,"私密/Personal.md"), "GDN 精度 CUDA 推理");
  writeFileSync(join(f.vault,"草稿/GDN.txt"), "");
  symlinkSync(join(f.vault, "私密"), join(f.vault, "GDN"));
  const menus = [];
  f.ctx.ui.select = async (_, options) => { menus.push(options); return options[0]; };
  await f.run("gdn 精度分析");
  assert.equal(menus[0][0], "推荐  技术/vLLM/精度");
  assert.ok(menus[0].includes("推荐  其他/推理"));
  assert.ok(menus[0].includes("推荐  CUDA"));
  assert.doesNotMatch(menus[0].join(" "), /私密|hidden|草稿|GDN/);
  assert.equal(read(join(f.vault,"技术/vLLM/精度/GDN 复现.md")), "existing");
  assert.match(read(join(f.vault,"技术/vLLM/精度/gdn 精度分析.md")), /workspace: "demo"/);
  assert.equal(f.requests.length, 0);
});

test("summary recommendations keep the Vault out of the model request and allow a different folder", async () => {
  const f = fixture();
  mkdirSync(join(f.vault, "Confidential"));
  writeFileSync(join(f.vault, "Confidential/Kernel_PRIVATE.md"), "SECRET");
  let choices;
  f.ctx.ui.select = async (_, options) => { choices = options; return options.at(-1); };
  f.ctx.ui.input = async () => "工作/新 专题";
  await f.run("--summary Review");
  assert.equal(choices[0], "推荐  Confidential");
  assert.equal(f.requests.length,1);
  assert.doesNotMatch(JSON.stringify(f.requests), /Confidential|PRIVATE|SECRET|新 专题/);
  assert.match(read(join(f.vault, "工作/新 专题/Review.md")), /Kernel/);
});

test("no match offers the default and manual input, cancellation writes nothing", async () => {
  const f = fixture();
  const menus = [];
  f.ctx.ui.select = async (_, options) => { menus.push(options); return undefined; };
  await f.run("--log Chat");
  assert.deepEqual(menus[0], ["默认  Pi/local", "输入其他目录…"]);
  f.ctx.ui.select = async (_, options) => options.at(-1);
  f.ctx.ui.input = async () => undefined;
  await f.run("--auto");
  f.ctx.ui.input = async () => "../outside";
  await f.run("--auto");
  assert.equal(f.notices.at(-1).level, "error");
  assert.deepEqual(readdirSync(f.vault), []);
  f.ctx.ui.select = async (_, options) => options[0];
  await f.run("--log Chat");
  assert.match(read(join(f.vault, "Pi/local/Chat.md")), /Question/);
  assert.equal(f.requests.length,0);
});

test("recheck session and symlink protection between recommendation and save", async () => {
  const f = fixture();
  const folder = join(f.vault, "Result"), outside = mkdtempSync(join(tmp, "elsewhere-"));
  mkdirSync(folder);
  f.ctx.ui.select = async (_, options) => {
    rmSync(folder, {recursive:true});
    symlinkSync(outside, folder);
    return options[0];
  };
  await f.run("--auto Test");
  assert.equal(f.notices.at(-1).level, "error");
  assert.deepEqual(readdirSync(outside), []);
  f.ctx.ui.select = async (_, options) => {
    f.ctx.sessionManager.getLeafId = () => "changed";
    return options[0];
  };
  await f.run("--auto Test");
  assert.match(f.notices.at(-1).message, /会话已改变/);
  assert.deepEqual(readdirSync(f.vault), ["Result"]);
});

test("large Vault shows the scan limit and keeps the menu short without truncating the note", async () => {
  const body = "opening " + "x ".repeat(35000) + " concluding";
  const f = fixture([reply(body)]);
  for (let i = 0; i < 1001; i++) mkdirSync(join(f.vault, "Concluding-" + i));
  let prompt, menu;
  f.ctx.ui.select = async (label, options) => {
    prompt = label;
    menu = options;
    return options[0];
  };
  await f.run("--auto Long");
  assert.match(prompt, /部分目录/);
  assert.equal(menu.length, 7);
  const dir = menu[0].slice("推荐  ".length);
  assert.ok(read(join(f.vault, dir, "Long.md")).includes(body));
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
    process.env.PI_TEST_FOLDER = JSON.stringify(folder);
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
