import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, symlinkSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { loadConfig, workspace, request, sshArgs } from "../transport.ts";
import register, { completion, remotePath, remoteTools } from "../index.ts";

const tmp = mkdtempSync(join(tmpdir(), "piw-"));
const file = join(tmp, "workspaces.json");
const root = join(tmp, "代码 $(touch INJECTED) ' odd");
const script = join(tmp, "init ' test.sh");
const old = { ...process.env };
Object.assign(process.env, { HOME: tmp, PATH: tmp + ":" + process.env.PATH, PIW_CONFIG: file, PIW_STATE: join(tmp, "state") });
after(() => {
  for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
  Object.assign(process.env, old);
  rmSync(tmp, { recursive: true, force: true });
});
mkdirSync(root);
writeFileSync(script, 'conda(){ test "$1" = activate && export CONDA_DEFAULT_ENV="$2"; }\n');
const c = { defaultProject: "A", multiplex: false, projects: {
  A: { host: "dev-a", root, conda: { script, env: "ml" } },
  B: { host: "dev-b", root }, C: { host: "dev-a", root },
} };
writeFileSync(file, JSON.stringify(c));
const a = workspace(loadConfig(file), "A", tmp);
const b = workspace(c, "B", tmp);
const writeExe = (name, data) => writeFileSync(join(tmp,name), "#!/bin/bash\n" + data, {mode:0o700});
// Intercept the executable, not the worker. No system credentials or network are used.
writeExe("ssh", 'echo request >> "$HOME/requests"\n[[ "${@: -2:1}" == offline ]] && exit 255\nexec /bin/bash -c "${!#}"\n');
const tools = {}, hooks = {};
remoteTools({registerTool: t => { tools[t.name] = t; }, on: (n, h) => { hooks[n] = h; }}, a);
const invoke = (name,args) => tools[name].execute("example",args);
const fetchText = async p => (await invoke("read",{path:p})).content[0].text;
const run = (args, opts={}) => execFileSync(process.execPath, ["piw.ts", ...args], {encoding:"utf8",stdio:"pipe",...opts});

test("default project, project/server listing and doctor", () => {
  assert.match(run(["--list"]), /\* A dev-a/);
  assert.ok(!existsSync(join(tmp,"requests")));
  const stdout = run(["--doctor","--host","dev-b"]);
  assert.match(stdout, /B-.*sessions/);
  assert.equal(readFileSync(join(tmp,"requests"),"utf8"),"request\n");
  assert.throws(() => run(["--host","dev-a"]), /Choose --project/);
  assert.throws(() => run(["--project","missing"]), /Unknown project/);
  assert.throws(() => run(["--session-dir","local"]), /Unknown option/);
});
test("project, host and root each contribute to a separate session key", () => {
  for (const x of [b,workspace(c,"C"),workspace({...c,projects:{A:{...a,host:"other"}}},"A",tmp),
      workspace({...c,projects:{A:{...a,root:"/elsewhere"}}},"A",tmp)])
    assert.notEqual(x.key,a.key);
});
test("malformed configuration and unsafe SSH options rejected", () => {
  for (const entry of [{host:"-oProxyCommand=id"},{root:"../hello"},{root:"/"},{agents:1},{conda:{env:"x"}}]) {
    writeFileSync(join(tmp,"bad"),JSON.stringify({...c,projects:{A:{...c.projects.A,...entry}}}));
    assert.throws(() => loadConfig(join(tmp,"bad")));
  }
  assert.throws(() => workspace(c,"__proto__"));
});
test("OpenSSH effective flags, hashed alias separation, private sockets", () => {
  const x = {...a,sockets:join(tmp,"cm"),multiplex:true};
  // A long system tmpdir on macOS is not a suitable test socket path.
  if (Buffer.byteLength(x.sockets) > 32) {
    assert.throws(() => sshArgs(x), /ControlPath too long/);
    return;
  }
  const args = sshArgs(x);
  assert.equal(statSync(x.sockets).mode & 0o777,0o700);
  assert.ok(["-oControlMaster=auto","-oControlPersist=120","-oStrictHostKeyChecking=yes","-oBatchMode=yes"].every(v=>args.includes(v)));
  const cp = w => sshArgs(w).find(k=>k.startsWith("-oControlPath="));
  assert.notEqual(cp(x), cp({...x,host:"dev-b"}));
  assert.match(cp(x),/%C$/);
  const effective=execFileSync("/usr/bin/ssh",["-G","-F","/dev/null",...args],{encoding:"utf8"});
  assert.match(effective,/controlmaster auto/i);
  assert.match(effective,/controlpersist 120/i);
  assert.equal(cp(a),"-oControlPath=none");
});
test("AGENTS root only, opt out and oversized file failure", async () => {
  const f=join(root,"AGENTS.md");
  assert.equal((await request(a,"probe")).agents,null);
  writeFileSync(f,"先验证精度");
  assert.equal((await request(a,"probe")).agents,"先验证精度");
  assert.equal((await request({...a,agents:false},"probe")).agents,null);
  writeFileSync(f,"a".repeat(66000));
  await assert.rejects(request(a,"probe"),/File too large/);
  writeFileSync(f,"A_RULE");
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
test("remote ! and bash activate conda on every command; failed activation blocks command", async () => {
  let output="";
  const sh=hooks.user_bash().operations;
  const result=await sh.exec('printf "%s" "$CONDA_DEFAULT_ENV"; exit 17',a.cwd,{onData:b=>output+=b});
  assert.equal(result.exitCode,17);
  assert.equal(output,"ml");
  assert.match((await invoke("bash",{command:'echo "$CONDA_DEFAULT_ENV"'})).content[0].text,/ml/);
  assert.notEqual((await request({...a,conda:{script:"/no-such-script",env:"x"}},"shell",{command:"touch wrong"})).exitCode,0);
  assert.ok(!existsSync(join(root,"wrong")));
});
test("timeout and abort reject without retry", async () => {
  await assert.rejects(request(a,"shell",{command:"sleep 1"},{timeout:.05}),/timeout/);
  await assert.rejects(request(a,"probe",{},{signal:AbortSignal.abort()}),/abort/i);
});
test("remote @ path completion with spaces, Unicode and no local fallback", async () => {
  const provider = completion(a, {getSuggestions(){throw Error("LOCAL");}});
  const get = s=>provider.getSuggestions([s],0,s.length,{signal:new AbortController().signal});
  assert.equal((await get("请看 @子")).items[0].value,"@子目录/");
  assert.match((await get("@子目录/a")).items[0].value,/^@"子目录\/a /);
  assert.equal(await get("@../"),null);
  assert.equal(await get("@outside/"),null);
  assert.equal(await get("@missing"),null);
});
function launchContext(w, agents=null) {
  const events={}, commands={}, next=join(tmp,"switch");
  process.env.PIW_LAUNCH=join(tmp,"workspace.json");
  writeFileSync(process.env.PIW_LAUNCH,JSON.stringify({w,agents,names:["A","B"],next}));
  register({on:(n,h)=>events[n]=h, registerTool(){}, registerCommand:(n,h)=>commands[n]=h,
    setActiveTools:names=>assert.deepEqual(names,["read","write","edit","bash"])});
  return {events, commands, next};
}

test("only remote context, workspace selection and the exit alias are registered", () => {
  const {events,commands}=launchContext(a,"A_RULE");
  assert.deepEqual(Object.keys(commands).sort(), ["exit","ws"]);
  assert.deepEqual(Object.keys(events).sort(), [
    "before_agent_start","session_before_switch","session_start","tool_call","user_bash"
  ]);
  const status=[];
  const ctx={cwd:a.cwd,mode:"tui",sessionManager:{getSessionDir:()=>a.sessions},
    ui:{setStatus:(n,v)=>status.push([n,v]),notify(){},addAutocompleteProvider(){}}};
  const requests=readFileSync(join(tmp,"requests"),"utf8");
  events.session_start({},ctx);
  for (let i=0;i<3;i++) {
    const event={systemPromptOptions:{sections:{}}};
    events.before_agent_start(event,ctx);
    assert.deepEqual(event.systemPromptOptions.contextFiles,[{path:join(root,"AGENTS.md"),content:"A_RULE"}]);
    assert.equal(event.systemPromptOptions.cwd,root);
  }
  assert.deepEqual(status,[["workspace","SSH A · dev-a"]]);
  assert.equal(readFileSync(join(tmp,"requests"),"utf8"),requests);
  assert.ok(events.tool_call({toolName:"powershell"}).block);
});

test("no cross-project session switch or startup, including identical remote roots", () => {
  const {events}=launchContext(a);
  let stopped=false;
  const ctx={cwd:a.cwd,sessionManager:{getSessionDir:()=>b.sessions},ui:{notify(){}},shutdown(){stopped=true;}};
  events.session_start({},ctx);
  assert.ok(stopped);
  assert.ok(events.session_before_switch({targetSessionFile:join(b.sessions,"b.jsonl")},ctx).cancel);
  assert.equal(events.session_before_switch({targetSessionFile:join(a.sessions,"a.jsonl")},ctx),undefined);
});

test("legacy config uses the same workspace paths and no extra remote operations", async () => {
  const file=join(tmp,"legacy.json");
  writeFileSync(file,JSON.stringify({...c,projects:{A:{...c.projects.A,gpuSeconds:10}}}));
  const legacy=workspace(loadConfig(file),"A",tmp);
  assert.deepEqual(legacy,a);
  const {events}=launchContext(legacy);
  const event={systemPromptOptions:{sections:{},contextFiles:[{path:"local"}]}};
  events.before_agent_start(event);
  assert.deepEqual(event.systemPromptOptions.contextFiles,[]);
  for (const op of ["gpu","jobs","git","submit"])
    await assert.rejects(request(a,op),/Unknown operation/);
});

test("workspace switch is idle-only, accepts selection and ignores unknown or unchanged targets", async()=>{
  const {commands,next}=launchContext(a);
  let quit=false;
  const ctx={mode:"tui",isIdle:()=>false,ui:{notify(){},select:async()=>"B"},shutdown(){quit=true;}};
  assert.equal(commands.ws.getArgumentCompletions("B"),null);
  await commands.ws.handler("B",ctx);
  ctx.isIdle=()=>true;
  await commands.ws.handler("A",ctx);
  await commands.ws.handler("unknown",ctx);
  assert.ok(!quit && !existsSync(next));
  await commands.ws.handler("",ctx);
  assert.ok(quit);
  assert.equal(readFileSync(next,"utf8"),"B");
});
