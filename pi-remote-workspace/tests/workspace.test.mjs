import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, mkdirSync, rmSync, symlinkSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { loadConfig, workspace, request, sshArgs } from "../transport.ts";
import register, { completion, remotePath, remoteTools } from "../index.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-workspace-")));
const file = join(tmp, "workspaces.json");
const root = join(tmp, "代码 $(touch INJECTED) ' odd");
const old = { ...process.env };
Object.assign(process.env, { HOME: tmp, PATH: tmp + ":" + process.env.PATH, PI_CODING_AGENT_DIR: tmp });
after(() => {
  for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
  Object.assign(process.env, old);
  rmSync(tmp, { recursive: true, force: true });
});
mkdirSync(root);
writeFileSync(join(tmp,"requests"),"");
const projects = {
  A: { host: "dev-a", root }, B: { host: "dev-b", root }, down: { host: "offline", root },
};
writeFileSync(file, JSON.stringify(projects));
const a = workspace(loadConfig(file), "A");
const b = workspace(projects, "B");
const writeExe = (name, data) => writeFileSync(join(tmp,name), "#!/bin/bash\n" + data, {mode:0o700});
// Intercept the executable, not the worker. No system credentials or network are used.
writeExe("ssh", 'echo request >> "$HOME/requests"\n[[ "${@: -2:1}" == offline ]] && exit 255\nexec /bin/bash -c "${!#}"\n');
const tools = {};
const bash = remoteTools({registerTool: t => { tools[t.name] = t; }}, a);
const invoke = (name,args) => tools[name].execute("example",args);
const fetchText = async p => (await invoke("read",{path:p})).content[0].text;

test("flat config, reserved local, absolute paths and safe SSH aliases", () => {
  assert.deepEqual(loadConfig(file), projects);
  const path = join(tmp, "config.json");
  const check = value => { writeFileSync(path,JSON.stringify(value)); return loadConfig(path); };
  assert.equal(check({dev:{host:"user@dev-server",root:"/home/user/app/"}}).dev.root,"/home/user/app");
  for (const data of [null, [], {local:projects.A}, {"bad name":projects.B},
      ...[{host:"-oProxyCommand=id"},{host:"dev\nother"},{root:"../hello"},{root:"/tmp/.."},
          {root:"/home\0app"},{unknown:1}].map(changes=>({dev:{...projects.A,...changes}}))])
    assert.throws(() => check(data));
  assert.throws(() => workspace(projects,"__proto__"));
  assert.throws(() => workspace(projects,"missing"));
});
test("OpenSSH owns connection sharing and checks known hosts in batch mode", () => {
  const args = sshArgs(a);
  assert.deepEqual(args.slice(-2), ["--","dev-a"]);
  assert.ok(args.includes("-oStrictHostKeyChecking=yes") && args.includes("-oBatchMode=yes"));
  assert.ok(!args.some(arg=>arg.includes("Control") || arg === "-F"));
});
test("remote AGENTS.md is optional and size limited", async () => {
  const f=join(root,"AGENTS.md");
  assert.equal((await request(a,"probe")).agents,null);
  writeFileSync(f,"先验证精度");
  assert.equal((await request(a,"probe")).agents,"先验证精度");
  writeFileSync(f,"a".repeat(66000));
  await assert.rejects(request(a,"probe"),/File too large/);
  rmSync(f);
});
test("real Pi read/write/edit operations, special names, CRLF, executable bit", async () => {
  const path = "子目录/a $(touch INJECTED) ' b.txt";
  await invoke("write",{path,content:"一\r\n二\r\n"});
  assert.match(await fetchText(path), /一/);
  await invoke("edit",{path,edits:[{oldText:"二",newText:"三"}]});
  assert.equal(readFileSync(join(root,path),"utf8"),"一\r\n三\r\n");
  assert.match(await fetchText(join(root,path)),/三/);
  assert.ok(!existsSync(join(root,"INJECTED")));
  writeFileSync(join(root,"x.sh"),"0",{mode:0o700});
  await invoke("write",{path:"x.sh",content:"1"});
  assert.equal(statSync(join(root,"x.sh")).mode & 0o777,0o700);
});
test("large text travels over stdin, stale edit cannot overwrite changes", async () => {
  const text="测试".repeat(80000);
  await invoke("write",{path:"large",content:text});
  await assert.rejects(request(a,"write",{path:"large",text:"bad",expected:"stale"}),/changed/);
  assert.equal(readFileSync(join(root,"large"),"utf8"),text);
});
test("reject outside path, symlink escape and offline writes", async () => {
  assert.throws(()=>remotePath(a,"/tmp/not-this-project"));
  symlinkSync(tmp, join(root,"outside"));
  await assert.rejects(invoke("write",{path:"outside/bad.txt",content:"xx"}),/Outside workspace/);
  await assert.rejects(invoke("read",{path:"../unrelated.txt"}));
  await assert.rejects(request({...a,host:"offline"},"write",{path:"local",text:"x"}),/255/);
  assert.ok(!existsSync(join(tmp,"bad.txt")));
});
test("! and bash run from the remote root and preserve exit status", async () => {
  let output = "";
  const result = await bash.exec("printf %s \"$PWD\"; exit 17", tmp, {onData:b=>output+=b});
  assert.equal(result.exitCode, 17);
  assert.equal(output, root);
  assert.equal((await invoke("bash",{command:"pwd"})).content[0].text.trim(), root);
});
test("timeout and abort reject without retry", async () => {
  await assert.rejects(request(a,"shell",{command:"sleep 1"},{timeout:.05}),/timeout/);
  await assert.rejects(request(a,"probe",{},{signal:AbortSignal.abort()}),/abort/i);
});
test("remote @ path completion with spaces, Unicode and no local fallback", async () => {
  mkdirSync(join(root, "子目录"), {recursive:true});
  writeFileSync(join(root,"子目录/a b.txt"),"remote");
  const provider = completion(a, {getSuggestions(){throw Error("LOCAL");}});
  const get = s=>provider.getSuggestions([s],0,s.length,{signal:new AbortController().signal});
  assert.equal((await get("请看 @子")).items[0].value,"@子目录/");
  assert.match((await get("@子目录/a")).items[0].value,/^@"子目录\/a /);
  assert.equal(await get("@../"),null);
  assert.equal(await get("@outside/"),null);
  assert.equal(await get("@missing"),null);
});
const saved = data => ({ type:"custom", customType:"pi-remote-workspace", data });
function instance(entries = []) {
  const events = {}, commands = {}, tools = {}, notices = [], status = [], active = [], changes = [];
  const dir = join(tmp, "sessions");
  register({
    on: (n,h) => { events[n]=h; },
    registerCommand: (n,h) => { commands[n]=h; },
    registerTool: tool => { tools[tool.name]=tool; },
    setActiveTools: names => active.push(names),
  });
  const ctx = {
    cwd: tmp, mode: "tui", isIdle: () => true,
    sessionManager: {getEntries:()=>entries, getSessionDir:()=>dir},
    ui: { setStatus:(n,v)=>status.push(v), notify:msg=>notices.push(msg), addAutocompleteProvider() {},
      select:async (_,names) => { assert.deepEqual(names,["local","A","B","down"]); return "B"; } },
    newSession:async ({setup})=>{
      const added = [];
      await setup({appendCustomEntry:(customType,data)=>added.push({type:"custom",customType,data})});
      changes.push(added);
    },
    switchSession:async path=>changes.push(path),
  };
  return {events, commands, tools, notices, status, active, changes, ctx,
    start:()=>events.session_start({},ctx), ws:name=>commands.ws.handler(name,ctx)};
}

test("local startup registers only /ws, without any config, SSH or tool override", async () => {
  const before = readFileSync(join(tmp,"requests"),"utf8");
  const local = instance();
  rmSync(file);
  try {
    await local.start();
    assert.deepEqual(Object.keys(local.commands), ["ws"]);
    assert.deepEqual(Object.keys(local.events), ["session_start"]);
    assert.deepEqual(local.tools, {});
    assert.deepEqual(local.active, []);
    assert.deepEqual(local.notices, []);
    await local.ws("A");
    assert.match(local.notices[0], /workspaces.json/);
    assert.deepEqual(local.changes, []);
    assert.equal(readFileSync(join(tmp,"requests"),"utf8"),before);
  } finally { writeFileSync(file,JSON.stringify(projects)); }
});
test("selector creates a marked session after a successful probe, local is unmarked", async () => {
  const local = instance();
  assert.deepEqual(local.commands.ws.getArgumentCompletions("d"),[{value:"down",label:"down"}]);
  await local.ws("");
  assert.deepEqual(local.changes, [[saved(b)]]);
  const remote = instance([saved(b)]);
  await remote.ws("local");
  assert.deepEqual(remote.changes, [[]]);
});
test("busy, unknown, unchanged, offline and non-persistent sessions do not switch", async () => {
  const s = instance([saved(a)]);
  s.ctx.isIdle = () => false;
  await s.ws("B");
  s.ctx.isIdle = () => true;
  await s.ws("A");
  await s.ws("missing");
  await s.ws("down");
  s.ctx.sessionManager.getSessionDir = () => "";
  await s.ws("B");
  assert.deepEqual(s.changes, []);
  assert.match(s.notices.join(" "), /SSH offline/);
  assert.match(s.notices.join(" "), /saved Pi sessions/);
});
test("restore replaces the system cwd, local context and tools with remote equivalents", async () => {
  writeFileSync(join(root,"AGENTS.md"),"A_RULE");
  const s = instance([saved(a)]);
  await s.start();
  assert.ok(s.events.tool_call({toolName:"powershell"}).block);
  assert.equal(s.events.tool_call({toolName:"bash"}), undefined);
  assert.equal(s.events.input().action,"continue");
  assert.deepEqual(s.status, ["SSH A · dev-a"]);
  assert.deepEqual(s.active, [["read","write","edit","bash"]]);
  assert.deepEqual(Object.keys(s.tools).sort(), ["bash","edit","read","write"]);
  const event = { systemPromptOptions:{sections:{},contextFiles:[{path:"local"}]} };
  s.events.before_agent_start(event);
  assert.equal(event.systemPromptOptions.cwd,root);
  assert.deepEqual(event.systemPromptOptions.contextFiles,[{path:join(root,"AGENTS.md"),content:"A_RULE"}]);
});
test("a pending SSH probe blocks local execution and simultaneous switch requests", async () => {
  const s = instance([saved(a)]);
  const pending = s.start();
  assert.ok(s.events.tool_call({toolName:"write"}).block);
  assert.equal(s.events.user_bash().result.exitCode,1);
  assert.equal(s.events.input().action,"handled");
  await pending;
  assert.ok(s.events.user_bash().operations);
  await Promise.all([s.ws("B"),s.ws("B")]);
  assert.deepEqual(s.changes,[[saved(b)]]);
});
test("missing, malformed or changed binding and unavailable SSH fail closed on resume", async () => {
  for (const data of [null, {}, {...a,name:"unknown"}, {...a,host:"different"}, {...a,root:"/new"},
                      workspace(projects,"down")]) {
    const s = instance([saved(data)]);
    const before = readFileSync(join(tmp,"requests"),"utf8");
    await s.start();
    assert.deepEqual(s.active,[[]]);
    assert.ok(s.events.tool_call({toolName:"write"}).block);
    assert.equal(s.events.user_bash().result.exitCode,1);
    assert.equal(s.events.input().action,"handled");
    if (data?.name !== "down") assert.equal(readFileSync(join(tmp,"requests"),"utf8"),before);
  }
  const s = instance([saved(a)]);
  rmSync(file);
  try {
    await s.start();
    assert.ok(s.events.tool_call({toolName:"bash"}).block);
    await s.ws("local");
    assert.deepEqual(s.changes,[[]]);
  } finally { writeFileSync(file,JSON.stringify(projects)); }
});
test("standalone native install is repeatable and guards all files before copying", () => {
  const home = join(tmp,"fresh-home");
  const dir = join(home,".pi/agent/extensions/pi-remote-workspace");
  const install = (...names) => execFileSync("sh", ["../install.sh", ...names],
    {env:{HOME:home, PATH:process.env.PATH},stdio:"pipe"});
  install("pi-remote-workspace");
  install("pi-remote-workspace");
  for (const file of ["index.ts","transport.ts","worker.py"])
    assert.deepEqual(readFileSync(join(dir,file)), readFileSync(file));
  assert.ok(!existsSync(join(home,".local")));
  assert.ok(!existsSync(join(home,".pi/agent/extensions/pi-exit")));
  rmSync(join(dir,"index.ts"));
  writeFileSync(join(dir,"worker.py"), "local changes");
  assert.throws(()=>install());
  assert.equal(readFileSync(join(dir,"worker.py"),"utf8"),"local changes");
  assert.ok(!existsSync(join(dir,"index.ts")));
  assert.ok(!existsSync(join(home,".pi/agent/extensions/pi-exit")));
});
