import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync, symlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager, estimateTokens } from "@earendil-works/pi-coding-agent";
import { registerContext, stats, project } from "../context.ts";
import { instructions, foldBuild, planEdits } from "../compaction.ts";
import { pins, notebook, cleanText } from "../memory.ts";
import { workspace } from "../transport.ts";

const tmp = mkdtempSync(join(tmpdir(), "piw-ctx-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const git = { head: "a".repeat(40), branch: "dev" };
function target(name) {
  return workspace({projects:{[name]: {host:"host",root:"/work"}}},name,tmp);
}
function harness(s = SessionManager.inMemory(), name = "test") {
  const commands = {}, events = {}, out = [];
  const ctx = { sessionManager:s, mode:"rpc", isIdle:()=>true, getContextUsage:()=>undefined,
    ui:{ notify:(text, level)=>{out.push([text,level]);}, confirm:async()=>false } };
  registerContext({
    registerCommand:(name,c)=>commands[name]=c.handler,
    on:(name,h)=>events[name]=h,
    appendEntry:(name,data)=>s.appendCustomEntry(name,data),
  },target(name));
  return {s,ctx,out,events, run:async (name,args="") => {
    await commands[name](args,ctx); return out.at(-1)?.[0];
  }, sent:()=>JSON.stringify(events.context({messages:s.buildSessionProjection().messages},ctx).messages) };
}

let seq = 0;
const user = (s,text="question") => s.appendMessage({role:"user",content:text,timestamp:++seq});
function tool(s,name,args,text,options={}) {
  const id = "tool-" + ++seq;
  s.appendMessage({role:"assistant",stopReason:"toolUse",timestamp:++seq,
    content:[{type:"toolCall",id,name,arguments:args}]});
  return s.appendMessage({role:"toolResult",toolName:name,toolCallId:id,isError:false,timestamp:++seq,
    content:[{type:"text",text}],...options});
}
function apply(s, stale) {
  const edits = planEdits(s.buildSessionProjection().entries, stale);
  for (const e of edits) s.appendContextEdit(e.targetId,e.replacement);
  return edits;
}
const code = "x".repeat(360);
const makeLog = extra => Array.from({length:300},(_,i) => i===140 ? extra :
  "Compiling fixture file number " + (i+1)).join("\n");

test("pins persist through real Pi JSONL compaction and reopen, unpin and branch rewind are local",async()=>{
  const s = SessionManager.create(tmp,join(tmp,"sessions"));
  const root = user(s);
  const a = harness(s);
  await a.run("pin","不可把模拟数据当作实测");
  const pin = s.getLeafId();
  const keep = user(s,"next");
  s.appendCompaction("short",keep,15000);
  const b = harness(SessionManager.open(s.getSessionFile()));
  assert.match(await b.run("pins"),new RegExp(pin));
  assert.equal(b.sent().split("不可把模拟数据当作实测").length,2);
  assert.ok(!JSON.stringify(b.s.buildSessionProjection().messages).includes("不可把模拟数据当作实测"));
  await b.run("unpin",pin);
  assert.doesNotMatch(b.sent(),/不可把/);
  b.s.branch(keep);
  assert.match(b.sent(),/不可把/);
  b.s.branch(root);
  assert.equal(await b.run("pins"),"No pins");
});

test("empty, duplicate, oversize, non-idle and over-budget pins are rejected",async()=>{
  const {s,run,ctx} = harness();
  for(const arg of ["", " ", "a".repeat(801)]) await run("pin",arg);
  ctx.isIdle=()=>false;
  await run("pin","blocked");
  assert.equal(pins(s.getBranch()).size,0);
  ctx.isIdle=()=>true;
  for(let i=0;i<10;i++) await run("pin",String(i));
  await run("pin","0");
  assert.equal(pins(s.getBranch()).size,8);
  await run("unpin","bad-id");
  assert.equal(pins(s.getBranch()).size,8);
});

test("workspace notes coexist, are private, searchable by metadata and isolated by workspace",()=>{
  const w = target("one"), a = notebook(w), b = notebook(target("two"));
  const n = a.add("experiment","GDN 单请求 精度",git);
  a.add("note","GDN other",null);
  const path = join(dirname(w.sessions),"memory",n.id+".json");
  assert.equal(statSync(path).mode & 0o777,0o600);
  assert.equal(statSync(dirname(path)).mode & 0o777,0o700);
  assert.deepEqual(notebook(w).search("gdn 精度 EXPERIMENT dev " + git.head).notes,[n]);
  assert.equal(a.search("gdn").notes.length,2);
  assert.deepEqual(b.search("").notes,[]);
  assert.throws(()=>b.get(n.id));
  assert.throws(()=>a.get("../outside"));
  assert.throws(()=>a.remove("../outside"));
  assert.throws(()=>a.add("note","a".repeat(2001),git));
  writeFileSync(join(dirname(path),"123456789012.json"),"malformed");
  symlinkSync(path,join(dirname(path),"ffeeddccbbaa.json"));
  assert.throws(()=>a.get("ffeeddccbbaa"));
  assert.equal(a.search("").skipped,1);
  assert.equal(a.search("").notes.length,2);
});

test("memory is local until explicitly pinned, remove requires confirmation and leaves the pin intact",async()=>{
  const {run,ctx,sent} = harness(undefined,"private");
  const n = notebook(target("private")).add("experiment","UNSENT_TRIAL",git);
  assert.match(await run("memory","search trial"),/UNSENT_TRIAL/);
  assert.doesNotMatch(sent(),/UNSENT_TRIAL/);
  await run("memory","remove "+n.id);
  assert.match(await run("memory","show "+n.id),/UNSENT_TRIAL/);
  await run("memory","pin "+n.id);
  assert.match(sent(),/UNSENT_TRIAL/);
  ctx.ui.confirm=async()=>true;
  await run("memory","remove "+n.id);
  assert.match(await run("memory"),/0 matches/);
  assert.match(sent(),/UNSENT_TRIAL/);
  assert.doesNotMatch(harness(undefined,"private").sent(),/UNSENT_TRIAL/);
});

test("automatic build edits preserve evidence, call IDs and the original across compaction",async()=>{
  const {s,run} = harness();
  user(s);
  const raw = makeLog("HIDDEN_IN_PROMPT\nwarning: synthetic\nTTFT 2 ms\nmax_abs_diff=0.1\nthroughput 55 tokens/s");
  const id = tool(s,"bash",{command:"cd x && cmake --build ."},raw);
  const before = s.getEntry(id).message;
  assert.equal(apply(s).length,1);
  assert.equal(apply(s).length,0);
  const after = s.buildSessionProjection().messages.at(-1);
  assert.equal(before.toolCallId,after.toolCallId);
  assert.ok(estimateTokens(after)<estimateTokens(before));
  const short = after.content[0].text;
  for (const x of ["number 1","number 300","warning: synthetic","TTFT 2 ms","max_abs_diff=0.1","55 tokens/s",id])
    assert.ok(short.includes(x));
  assert.ok(!short.includes("HIDDEN_IN_PROMPT"));
  assert.match(await run("ctx","logs"),new RegExp("build · /ctx raw "+id));
  const keep=user(s);
  s.appendCompaction("checkpoint",keep,10000);
  assert.equal(await run("ctx","raw "+id),raw);
  s.branch(s.getBranch()[0].id);
  assert.match(await run("ctx","raw "+id),/当前分支没有/);
});

test("errors, failures, short logs, diagnostic-heavy output, unrelated commands and images stay intact",()=>{
  const s=SessionManager.inMemory();
  const normal=makeLog("fine");
  tool(s,"bash",{command:"ninja"},normal,{isError:true});
  for(const x of ["CUDA error","Traceback","Build FAILED","RuntimeError","编译错误","segmentation fault","exception"])
    tool(s,"bash",{command:"make"},makeLog(x));
  for(const command of ["echo make", "make && python test.py", "make | tee foo", "make; cat x", "echo 1; make"])
    tool(s,"bash",{command},normal);
  tool(s,"bash",{command:"make"},"short");
  tool(s,"bash",{command:"make"},normal,{content:[{type:"image",mimeType:"image/jpeg",data:"xx"}]});
  assert.equal(apply(s).length,0);
  assert.equal(foldBuild("make","warning: here\n".repeat(500),"X"),undefined);
  assert.equal(cleanText("go\u001b[31mred\u001b[0m\u0007"),"gored");
});

test("read deduplication retains newest copy and only matches identical successful path, range and content",()=>{
  const s = SessionManager.inMemory();
  const read=(args={},text=code,options)=>tool(s,"read",{path:"file",...args},text,options);
  const id=read();
  read({path:"other"}); read({limit:10}); read({offset:2}); read({},code,{isError:true});
  read({},code,{content:[{type:"image",mimeType:"image/png",data:"xx"}]});
  const second=read();
  read();
  read({},code+"2");
  read();
  const edits=apply(s);
  assert.deepEqual(edits.map(e=>e.targetId),[id,second]);
  assert.equal(apply(s).length,0);
  const projected=s.buildSessionProjection().messages;
  const results=projected.filter(m=>m.role==="toolResult");
  assert.equal(results.length,10);
  assert.equal(results.at(-1).content[0].text,code);
  assert.equal(s.getEntry(id).message.content[0].text,code);
});

test("Git marker masks only earlier successful reads on first request and commits stale markers on turn end",()=>{
  const {s,ctx,events} = harness();
  const old=tool(s,"read",{path:"old"},"OLD_CONTENT");
  tool(s,"read",{path:"fail"},"OLD_ERROR",{isError:true});
  tool(s,"bash",{command:"pwd"},"/cwd");
  s.appendCustomEntry("piw.git.v1",git);
  tool(s,"read",{path:"old"},"NEW_CONTENT");
  const {entries,messages}=s.buildSessionProjection();
  const sent=JSON.stringify(project(messages,s.getBranch(),true));
  assert.ok(sent.includes(git.head) && sent.includes("NEW_CONTENT") && sent.includes("OLD_ERROR") && sent.includes("/cwd"));
  assert.ok(!sent.includes("OLD_CONTENT") && sent.includes("piw stale"));
  const draft={type:"custom",customType:"other"};
  const event={entries:[draft],outcome:"completed",context:{contextEntries:entries}};
  const result=events.turn_end(event,ctx);
  assert.equal(result.entries[0],draft);
  assert.equal(result.entries[1].targetId,old);
  assert.equal(events.turn_end({...event,outcome:"aborted"},ctx),undefined);
  assert.equal(events.turn_end({...event,outcome:"error"},ctx),undefined);
  assert.equal(s.getEntry(old).message.content[0].text,"OLD_CONTENT");
});

test("usage reports unknowns, estimated breakdown, tool reductions and excluded bash",async()=>{
  const {s,ctx,run}=harness();
  s.appendMessage({role:"system",content:"test rules",timestamp:++seq});
  user(s,"hello");
  s.appendMessage({role:"bashExecution",command:"true",output:"private",timestamp:++seq,excludeFromContext:true});
  tool(s,"bash",{command:"ninja"},makeLog("ordinary"));
  apply(s);
  ctx.getContextUsage=()=>({tokens:null,percent:null,contextWindow:128000});
  const out=await run("ctx","stats");
  assert.match(out,/Pi window · \? \/ 128000/);
  assert.match(out,/system \+ tools · ~3/);
  assert.match(out,/bashExecution · ~0 · 0.0%/);
  const [,before,after]=out.match(/tool results ~(\d+) → ~(\d+)/);
  assert.ok(+before>+after && +after>0);
  ctx.getContextUsage=()=>({tokens:32000,percent:25,contextWindow:128000});
  assert.match(stats(ctx,false,false),/25.0%/);
});

test("compact delegates to Pi with structured instructions, handles short sessions and enforces idle state",async()=>{
  const {run,ctx,out}=harness();
  let calls=0;
  ctx.compact=opts=>{
    calls++;
    assert.equal(opts.customInstructions,instructions);
    assert.match(opts.customInstructions,/exact measurements with units/);
    opts.onError(Error("Nothing to compact"));
  };
  await run("ctx","compact");
  assert.match(out.at(-1)[0],/Nothing to compact/);
  ctx.isIdle=()=>false;
  await run("ctx","compact");
  assert.equal(calls,1);
});

test("repeatable synthetic fixture estimates using the Pi token heuristic",()=>{
  const text=Array.from({length:300},(_,i) => "Compiling fixture file number " + (i+1) +
    (i===149?"\nHIDDEN_RAW_MIDDLE\nwarning: TEST_METRIC 13.5 ms":"")).join("\n")+"\n";
  const estimate = text=>estimateTokens({role:"toolResult",content:[{type:"text",text}]});
  const short=foldBuild("./ninja",text,"1234abcd");
  assert.doesNotMatch(short,/HIDDEN_RAW_MIDDLE/);
  assert.match(short,/warning: TEST_METRIC 13.5 ms/);
  assert.ok(estimate(short)<estimate(text)*0.1);
  console.log("Pi estimate (synthetic tool output only)",estimate(text),"->",estimate(short));
});
