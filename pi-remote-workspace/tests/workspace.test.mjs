import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readdirSync, mkdtempSync, realpathSync, writeFileSync, readFileSync, mkdirSync, rmSync, symlinkSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  checkSsh, classifySshFailure, SshCheckError, loadConfig, monitorSsh, passwordAuthRequired,
  workspace, WorkspaceConfigError, request, sshArgs, remoteWorkerCommand,
} from "../transport.ts";
import register, { completion, remotePath, remoteTools } from "../index.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-workspace-")));
const file = join(tmp, "workspaces.json");
const root = join(tmp, "代码 $(touch INJECTED) ' odd");
const old = { ...process.env };
// Isolate command discovery even if the runner has real CLIs on PATH.
for (const name of ["bash","sh","sleep","touch","head","ps","cat","dirname","cmp","cp","mkdir","rm","chmod","python3","python"]) {
  const exe = old.PATH.split(":").map(dir => join(dir,name)).find(path => existsSync(path));
  if (exe) symlinkSync(exe,join(tmp,name));
}
Object.assign(process.env, { HOME: tmp, PATH: tmp, PI_CODING_AGENT_DIR: tmp });
after(() => {
  for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
  Object.assign(process.env, old);
  rmSync(tmp, { recursive: true, force: true });
});
// Every mock SSH scenario is isolated so later tests cannot inherit a fake failure mode.
afterEach(() => { delete process.env.SSH_TEST_MODE; });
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
writeExe("ssh", 'echo request >> "$HOME/requests"\n' +
  'echo "$*" >> "$HOME/ssh-argv"\n' +
  'echo "${SSH_ASKPASS-}" >> "$HOME/askpass-path"\n' +
  'if [[ "$SSH_TEST_MODE" == password ]]; then\n' +
  '  [[ "$*" == *"-oBatchMode=yes"* ]] && { echo "Permission denied (publickey,password)." >&2; exit 255; }\n' +
  '  [[ "$($SSH_ASKPASS Password:)" == correct ]] && exit 0\n' +
  '  echo "Permission denied (publickey,password)." >&2; exit 255\n' +
  'fi\n' +
  'if [[ "$SSH_TEST_MODE" == check-timeout || "$SSH_TEST_MODE" == check-abort ]]; then exec sleep 10; fi\n' +
  'if [[ "$SSH_TEST_MODE" == ignore-eof ]]; then echo STALLED; exec sleep 15; fi\n' +
  'if [[ "$SSH_TEST_MODE" == delayed-start ]]; then sleep .2; fi\n' +
  'if [[ "$SSH_TEST_MODE" == host-key ]]; then echo "Host key verification failed." >&2; exit 255; fi\n' +
  'if [[ "$SSH_TEST_MODE" == network ]]; then echo "ssh: connect to host offline port 22: Connection refused" >&2; exit 255; fi\n' +
  '[[ "${@: -2:1}" == offline ]] && exit 255\n' +
  'if [[ "$SSH_TEST_MODE" == python-fallback || "$SSH_TEST_MODE" == no-python ]]; then\n' +
  '  command="${!#}"\n' +
  '  command="${command//python3/__missing_python3}"\n' +
  '  [[ "$SSH_TEST_MODE" == no-python ]] && command="${command//python/__missing_python}"\n' +
  '  exec /bin/bash -c "$command"\n' +
  'fi\nexec /bin/bash -c "${!#}"\n');
const tools = {};
const bash = remoteTools({registerTool: t => { tools[t.name] = t; }}, a);
const invoke = (name,args) => tools[name].execute("example",args);
const fetchText = async p => (await invoke("read",{path:p})).content[0].text;

test("flat config, reserved local, absolute paths and safe SSH aliases", () => {
  assert.deepEqual(loadConfig(file), projects);
  const path = join(tmp, "config.json");
  const check = value => { writeFileSync(path,JSON.stringify(value)); return loadConfig(path); };
  assert.equal(check({dev:{host:"user@dev-server",root:"/home/user/app/"}}).dev.root,"/home/user/app");
  assert.equal(check({dev:{host:"user@dev-server",root:"/home/user/app",python:"/opt/conda/bin/python"}}).dev.python,"/opt/conda/bin/python");
  assert.throws(() => check({dev:{host:"user@dev-server",root:"/home/user/app",python:"python\n--version"}}));
  for (const data of [null, [], {local:projects.A}, {"bad name":projects.B},
      ...[{host:"-oProxyCommand=id"},{host:"dev\nother"},{root:"../hello"},{root:"/tmp/.."},
          {root:"/home\0app"},{unknown:1}].map(changes=>({dev:{...projects.A,...changes}}))])
    assert.throws(() => check(data));
  assert.throws(() => workspace(projects,"__proto__"));
  assert.throws(() => workspace(projects,"missing"));
});
test("configuration errors identify the file, workspace and wrong fields without printing values", () => {
  const path = join(tmp, "invalid.json");
  const check = (value, expected) => {
    writeFileSync(path, JSON.stringify(value));
    assert.throws(() => loadConfig(path), error => {
      assert.ok(error.message.includes(path));
      for (const pattern of expected) assert.match(error.message, pattern);
      assert.doesNotMatch(error.message, /not-for-output|\x1b|\u202e/);
      return true;
    });
  };
  check([], [/顶层.*对象/]);
  check({local:projects.A}, [/local.*保留/]);
  check({"bad\u202e\x1b[2J":projects.A}, [/工作区名/]);
  check({dev:null}, [/dev.*对象/]);
  check({dev:{}, other:{...projects.A, root:"/a/.."}}, [/dev\.host.*缺少|缺少.*dev\.host/, /dev\.root/, /other\.root.*根目录/]);
  check({"6000d-vllm":{host:"not-for-output:22", root:"~/not-for-output", python:1, port:22, password:"not-for-output"}},
    [/6000d-vllm\.host.*SSH/, /6000d-vllm\.root.*绝对路径/, /6000d-vllm\.python.*字符串/, /6000d-vllm\.port/, /6000d-vllm\.password/]);
  check({dev:{...projects.A, "key\x1b[2J":"not-for-output"}}, [/dev.*不支持/]);
});

test("JSON diagnostics give one-based locations and never echo parser excerpts", () => {
  const path = join(tmp, "broken.json");
  for (const [text, pattern] of [
    [" \n", /文件为空/],
    ['{\r\n  "A": {"host":"a",\r\n  }\r\n}', /第 3 行.*第 3 列.*逗号/],
    ['{\n  "A": {"host":"a"\n    "root":"/x"}\n}', /第 3 行.*第 5 列.*逗号/],
    ['{\n  "A": not-for-output\n}', /第 2 行.*第 \d+ 列/],
    ['{\n  // not-for-output\n}', /第 2 行.*第 3 列.*注释/],
    ['{\n  "A":', /第 2 行.*第 7 列/],
  ]) {
    writeFileSync(path, text);
    assert.throws(() => loadConfig(path), error => {
      assert.ok(error.message.includes(path));
      assert.match(error.message, pattern);
      assert.doesNotMatch(error.message, /not-for-output|Unexpected token/);
      return true;
    });
  }
});

// Keep the last target identical to saved(a): a silent overwrite would pass
// both field validation and the session identity check and reach SSH.
const duplicateConfigs = [
  ['{\r\n  "A":{"host":"hidden-first","root":"/old"},\r\n    "A":' + JSON.stringify(projects.A) + '}',
    /第 3 行，第 5 列.*工作区名「A」重复.*首次.*第 2 行，第 3 列.*改名/],
  ...['"host"', '"ho\\u0073t"'].map(key => [
    '{"A":{\n  "host":"hidden-first",\n    ' + key + ' : "dev-a","root":' + JSON.stringify(root) + '}}',
    /第 3 行，第 5 列.*字段「A\.host」重复.*首次.*第 2 行，第 3 列.*只保留一个/,
  ]),
];

test("duplicate JSON keys report both locations after decoding, without printing values", () => {
  const path = join(tmp, "duplicates.json");
  for (const [source, pattern] of [
    ...duplicateConfigs,
    ['{"A":{},"\\u0041":{}}', /第 1 行，第 9 列.*工作区名「A」重复.*首次.*第 1 行，第 2 列/],
    ['{"B":{"root":"/old","root":"/new"}}', /B\.root.*重复/],
    ['{"B":{"python":"same","python":"same"}}', /B\.python.*重复/],
    ['{"B":{"bad\\u001b\\u202e":1,"bad\\u001b\\u202e":2}}', /B\.bad.*重复/],
    ['{"A":{"host":"a","host":"b",}}', /删除最后一项后的逗号/],
  ]) {
    writeFileSync(path, source);
    assert.throws(() => loadConfig(path), error => {
      assert.ok(error instanceof WorkspaceConfigError);
      assert.ok(error.message.includes(path));
      assert.match(error.message, pattern);
      assert.doesNotMatch(error.message.slice(error.message.indexOf(path) + path.length), /hidden-first|dev-a|\/old|\/new|same|\x1b|\u202e/);
      return true;
    });
  }
});

test("key scopes are independent and JSON-looking string values are opaque", () => {
  const path = join(tmp, "valid.json");
  const value = { host: "dev", root: '/a/{"host":"b","host":"c"}/\\', python: 'say "root": }' };
  writeFileSync(path, JSON.stringify({A:value, B:value}).replace('"host"', '"\\u0068ost"'));
  assert.deepEqual(loadConfig(path), {A:value, B:value});
});

test("OpenSSH owns connection sharing and checks known hosts in batch mode", () => {
  const args = sshArgs(a);
  assert.deepEqual(args.slice(-2), ["--","dev-a"]);
  assert.ok(args.includes("-oStrictHostKeyChecking=yes") && args.includes("-oBatchMode=yes"));
  assert.ok(!args.some(arg=>arg.includes("Control") || arg === "-F"));
});
test("detects password authentication without prompting for key-only failures", () => {
  assert.equal(passwordAuthRequired("Permission denied (publickey,password)."), true);
  assert.equal(passwordAuthRequired("Permission denied (publickey,keyboard-interactive)."), true);
  assert.equal(passwordAuthRequired("Permission denied (publickey)."), false);
  assert.equal(passwordAuthRequired("Permission denied, please try again."), true);
  assert.ok(sshArgs(a, false).includes("-oBatchMode=no"));
});
function requestCount() {
  return readFileSync(join(tmp, "requests"), "utf8").trim().split("\n").filter(Boolean).length;
}
function lastMockAskpass() {
  const lines = readFileSync(join(tmp, "askpass-path"), "utf8").trimEnd().split("\n");
  return lines.at(-1) || undefined;
}
function setSshTestMode(mode) {
  process.env.SSH_TEST_MODE = mode;
  rmSync(join(tmp, "ssh-argv"), { force: true });
  rmSync(join(tmp, "askpass-path"), { force: true });
}

test("checkSsh caps OpenSSH prompts and keeps the password out of argv", async () => {
  setSshTestMode("password");
  const before = requestCount();
  assert.equal(await checkSsh(a), "password");
  const first = readFileSync(join(tmp, "ssh-argv"), "utf8").trim();
  assert.ok(first.includes("-oNumberOfPasswordPrompts=1"));
  assert.ok(first.includes("-oBatchMode=yes"));
  assert.equal(requestCount() - before, 1, "one preflight owns one OpenSSH process");

  const beforePassword = requestCount();
  assert.equal(await checkSsh(a, "wrong"), "password");
  const passwordArgv = readFileSync(join(tmp, "ssh-argv"), "utf8").trim();
  assert.ok(passwordArgv.includes("-oBatchMode=no"));
  assert.doesNotMatch(passwordArgv, /wrong/);
  assert.equal(requestCount() - beforePassword, 1, "outer retry loop owns retries");
  assert.equal(existsSync(lastMockAskpass()), false, "askpass directory is removed after auth failure");
});

test("checkSsh timeout kills the mock client and cleans the askpass helper", async () => {
  setSshTestMode("check-timeout");
  const before = requestCount();
  const started = Date.now();
  await assert.rejects(checkSsh(a, "correct", { timeout: 0.05 }), error => {
    assert.ok(error instanceof SshCheckError);
    assert.equal(error.kind, "timeout");
    return true;
  });
  assert.ok(Date.now() - started < 1500, "a hung preflight must obey its total timeout");
  assert.equal(requestCount() - before, 1, "timeout does not retry SSH");
  assert.equal(existsSync(lastMockAskpass()), false, "askpass directory is removed after timeout");
});

test("checkSsh cancellation kills the mock client and cleans the askpass helper", async () => {
  setSshTestMode("check-abort");
  const controller = new AbortController();
  const pending = checkSsh(a, "correct", { signal: controller.signal, timeout: 2 });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(pending, error => {
    assert.ok(error instanceof SshCheckError);
    assert.equal(error.kind, "cancelled");
    return true;
  });
  assert.equal(existsSync(lastMockAskpass()), false, "askpass directory is removed after cancellation");
});

test("already-aborted checkSsh does not spawn or create an askpass helper", async () => {
  setSshTestMode("success");
  const controller = new AbortController();
  controller.abort();
  const before = requestCount();
  await assert.rejects(checkSsh(a, "correct", { signal: controller.signal }), error => {
    assert.ok(error instanceof SshCheckError);
    assert.equal(error.kind, "cancelled");
    return true;
  });
  assert.equal(requestCount(), before);
  assert.equal(existsSync(join(tmp, "askpass-path")), false);
});

test("classifies host-key, network and auth failures without retrying them", async () => {
  assert.equal(classifySshFailure("Host key verification failed.", 255), "host-key");
  assert.equal(classifySshFailure("ssh: connect to host x port 22: Connection refused", 255), "network");
  assert.equal(classifySshFailure("Permission denied (publickey).", 255), "auth-key");
  assert.equal(classifySshFailure("Permission denied (publickey,password).", 255), "auth-password");
  assert.equal(classifySshFailure("no matching cipher found", 255), "protocol");
  setSshTestMode("host-key");
  await assert.rejects(checkSsh(a), error => {
    assert.ok(error instanceof SshCheckError);
    assert.equal(error.kind, "host-key");
    return true;
  });
  setSshTestMode("network");
  await assert.rejects(checkSsh(a), error => {
    assert.ok(error instanceof SshCheckError);
    assert.equal(error.kind, "network");
    return true;
  });
});

test("checks the workspace virtual environment before PATH and accepts an explicit interpreter", async () => {
  const bin = join(root, ".venv/bin/python3");
  mkdirSync(join(root, ".venv/bin"), { recursive: true });
  writeFileSync(bin, "#!/bin/sh\nexec python3 \"$@\"\n", { mode: 0o700 });
  try {
    const program = remoteWorkerCommand("print(\"ok\")", a);
    assert.match(program, /\.venv\/bin\/python3/);
    assert.deepEqual(await request(a, "probe"), { agents: null, memory: null });
    const configured = { ...a, python: "/opt/custom/python" };
    assert.match(remoteWorkerCommand("print(\"ok\")", configured), /\/opt\/custom\/python/);
  } finally {
    rmSync(join(root, ".venv"), { recursive: true, force: true });
  }
});
test("falls back to python when python3 is unavailable and reports a clear missing-runtime error", async () => {
  const worker = "print(\"ok\")";
  const program = remoteWorkerCommand(worker, a);
  assert.match(program, /python3/);
  assert.match(program, /python/);
  assert.match(program, /Python 3 not found/);
  const previous = process.env.SSH_TEST_MODE;
  process.env.SSH_TEST_MODE = "python-fallback";
  try {
    assert.deepEqual(await request(a, "probe"), { agents: null, memory: null });
    process.env.SSH_TEST_MODE = "no-python";
    await assert.rejects(request(a, "probe"), /Python 3 not found/);
  } finally {
    if (previous === undefined) delete process.env.SSH_TEST_MODE;
    else process.env.SSH_TEST_MODE = previous;
  }
});
test("uses SSH_ASKPASS for a password check without putting the password in argv", async () => {
  const previous = process.env.SSH_TEST_MODE;
  process.env.SSH_TEST_MODE = "password";
  try {
    assert.equal(await checkSsh(a), "password");
    assert.equal(await checkSsh(a, "correct"), "ready");
    assert.equal(await checkSsh(a, "wrong"), "password");
  } finally {
    if (previous === undefined) delete process.env.SSH_TEST_MODE;
    else process.env.SSH_TEST_MODE = previous;
  }
});
test("AGENTS.md takes precedence and agents.md is the fallback", async () => {
  const w = { ...a, root: mkdtempSync(join(tmp, "rules-")) };
  const upper = join(w.root, "AGENTS.md"), lower = join(w.root, "agents.md");
  assert.deepEqual(await request(w, "probe"), { agents: null, memory: null });
  writeFileSync(lower, "lowercase rules");
  const fallback = (await request(w, "probe")).agents;
  assert.equal(fallback.content, "lowercase rules");
  if (!existsSync(upper)) assert.equal(fallback.name, "agents.md");
  writeFileSync(upper, "先验证精度");
  assert.deepEqual((await request(w, "probe")).agents, { name: "AGENTS.md", content: "先验证精度" });
  writeFileSync(upper, "a".repeat(65537));
  await assert.rejects(request(w, "probe"), /File too large/);
  rmSync(upper);
  symlinkSync(file, upper);
  await assert.rejects(request(w, "probe"), /Outside workspace/);
});
test("memory is limited by UTF-8 bytes, with no truncation, recursive loading or implicit writes", async () => {
  const w = { ...a, root: mkdtempSync(join(tmp, "notes-")) };
  const memory = join(w.root, "MEMORY.md");
  mkdirSync(join(w.root, ".pi/memory"), { recursive: true });
  writeFileSync(join(w.root, ".pi/memory/extra.md"), "manual only");
  assert.deepEqual(await request(w, "probe"), { agents: null, memory: null });
  assert.ok(!existsSync(memory));
  const atLimit = "字".repeat(5461) + "!";
  writeFileSync(memory, atLimit);
  assert.equal((await request(w, "probe")).memory, atLimit);
  writeFileSync(memory, atLimit + "x");
  const result = await request(w, "probe");
  assert.equal(result.memory, null);
  assert.match(result.warning, /MEMORY.md.*16384/);
  assert.equal(readFileSync(memory, "utf8"), atLimit + "x");
  writeFileSync(memory, Buffer.from([255]));
  assert.match((await request(w, "probe")).warning, /Skipped MEMORY.md/);
  rmSync(memory);
  symlinkSync(file, memory);
  const outside = await request(w, "probe");
  assert.equal(outside.memory, null);
  assert.match(outside.warning, /Outside workspace/);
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

// Inspect only PIDs printed by our synthetic jobs. An orphan may be a zombie
// until init reaps it, but a sleeping or running process still owns resources.
function running(pid) {
  assert.ok(Number.isInteger(pid) && pid > 1);
  const ps = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
  if (ps.error) throw ps.error;
  assert.ok(ps.status === 0 || ps.status === 1, ps.stderr);
  return ps.status === 0 && !ps.stdout.trim().startsWith("Z");
}

async function assertStopped(...pids) {
  for (let i = 0; i < 20 && pids.some(running); i++) await delay(25);
  for (const pid of pids) assert.equal(running(pid), false, "still alive: " + pid);
}

test("Esc stops the leader and a TERM-resistant child but preserves a concurrent command", async () => {
  const before = requestCount();
  const keep = new AbortController();
  const ready = Promise.withResolvers();
  const other = bash.exec('echo $$; for i in {1..300}; do [[ -f release ]] && exit 23; sleep .05; done', tmp,
    { signal: keep.signal, onData: b => ready.resolve(Number(b.toString().trim())) });
  try {
    const otherPid = await Promise.race([ready.promise, other.then(() => assert.fail("peer exited early"))]);
    const controller = new AbortController();
    let output = "";
    const command = `trap 'echo graceful > term; exit 0' TERM
      bash -c 'trap "" TERM; echo "PIDS $PPID $$"; exec sleep 15' &
      wait`;
    const task = request(a, "shell", {command}, {
      password: "synthetic-only", signal: controller.signal, timeout: 5,
      onData: b => { output += b; if (output.includes("\n")) controller.abort(); },
    });
    await assert.rejects(task, {message:"aborted"});
    const match = output.match(/PIDS (\d+) (\d+)/);
    assert.ok(match, output);
    assert.doesNotMatch(output, /未确认/);
    await assertStopped(Number(match[1]), Number(match[2]));
    assert.equal(readFileSync(join(root, "term"), "utf8").trim(), "graceful");
    assert.equal(existsSync(lastMockAskpass()), false);
    assert.ok(running(otherPid));
    writeFileSync(join(root, "release"), "");
    assert.equal((await other).exitCode, 23);
    assert.equal(requestCount() - before, 2, "cancellation opens no extra SSH connection");
  } finally {
    keep.abort();
    await other.catch(() => {});
  }
});

test("a timeout still stops a background writer after its shell has exited", async () => {
  let output = "";
  const command = `bash -c 'trap "" TERM; echo $$; exec sleep 15' & exit 7`;
  await assert.rejects(bash.exec(command, tmp, {timeout: 1, onData: b => output += b}), {message:"timeout:1"});
  await assertStopped(Number(output.trim()));
});

test("an aborted shell with closed output cannot leave a silent process", async () => {
  const controller = new AbortController();
  let output = "";
  // Keep the PID separate from diagnostics on the combined stdout/stderr channel.
  const marker = join(root, "silent.pid");
  const task = bash.exec("echo $$ > silent.pid; echo READY; exec sleep 15 >/dev/null 2>&1", tmp, {
    signal: controller.signal, timeout: 5,
    onData: b => {
      output += b;
      if (output.includes("READY\n") && !controller.signal.aborted)
        setTimeout(() => controller.abort(), 150);
    },
  });
  await assert.rejects(task, {message:"aborted"});
  await assertStopped(Number(readFileSync(marker, "utf8").trim()));
  assert.doesNotMatch(output, /未确认/);
});

test("the worker handles channel EOF even if the SSH client stops reading output", async () => {
  const worker = spawn("python3", ["-I", "worker.py"], {stdio:"pipe", timeout: 5000, killSignal:"SIGKILL"});
  const exit = once(worker, "exit");
  const marker = join(root, "producer.pid");
  const command = 'trap "" TERM; echo $$ > producer.pid; exec head -c 16000000 /dev/zero';
  worker.stdin.write(JSON.stringify({op:"shell", root, data:{command}}) + "\n");
  // Leave stdout paused until its buffer fills, then cancel on stdin alone.
  await once(worker.stdout, "readable");
  await delay(100);
  worker.stdin.end();
  assert.deepEqual(await exit, [130, null]);
  await assertStopped(Number(readFileSync(marker, "utf8")));
});

test("a pre-aborted shell never connects and a late worker skips a cancelled request", async () => {
  const before = requestCount();
  const command = "touch too-late";
  await assert.rejects(request(a, "shell", {command}, {signal: AbortSignal.abort()}), /abort/i);
  assert.equal(requestCount(), before);
  setSshTestMode("delayed-start");
  await assert.rejects(request(a, "shell", {command}, {timeout: .05}), {message:"timeout:0.05"});
  assert.ok(!existsSync(join(root, "too-late")));
});

test("a stuck SSH channel has a bounded fallback and reports unconfirmed cleanup", async () => {
  setSshTestMode("ignore-eof");
  const controller = new AbortController();
  const started = Date.now();
  let output = "";
  await assert.rejects(request(a, "shell", {command: "true"}, {
    signal: controller.signal, password: "synthetic-only", timeout: 5,
    onData: b => { output += b; controller.abort(); },
  }), {message:"aborted"});
  assert.match(output, /STALLED[\s\S]*未确认/);
  assert.ok(Date.now() - started < 6000);
  assert.equal(existsSync(lastMockAskpass()), false);
});

test("shell stdin is EOF, multiline commands and large combined output keep their exit status", async () => {
  const chunks = [];
  const command = "if read -r line; then exit 99; fi\nprintf 'err\\n' >&2\nhead -c 200000 /dev/zero\nexit 19";
  const result = await bash.exec(command, tmp, {timeout: 4, onData: b => chunks.push(b)});
  assert.equal(result.exitCode, 19);
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([Buffer.from("err\n"), Buffer.alloc(200000)]));
  assert.equal((await request(a, "shell", { command: "kill -TERM $$" })).exitCode, 143);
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
const theme = {
  fg: (token, text) => {
    const color = { accent: 35, warning: 33, error: 31, dim: 90, text: 37, muted: 36 }[token];
    assert.ok(color, "unexpected theme token " + token);
    return "\x1b[" + color + "m" + text + "\x1b[39m";
  },
  bold: text => "\x1b[1m" + text + "\x1b[22m",
};
const shutdowns = new Set();
afterEach(() => {
  for (const events of shutdowns) events.session_shutdown?.({reason: "quit"});
  shutdowns.clear();
});
function instance(entries = [], sessionDir = join(tmp, "sessions")) {
  const events = {}, commands = {}, tools = {}, notices = [], status = [], active = [], changes = [];
  shutdowns.add(events);
  const selections = [];
  register({
    on: (n,h) => { events[n]=h; },
    registerCommand: (n,h) => { commands[n]=h; },
    getCommands: () => ctx.skills ?? [],
    registerTool: tool => { tools[tool.name]=tool; },
    setActiveTools: names => active.push(names),
  });
  const ctx = {
    cwd: tmp, mode: "tui", isIdle: () => true,
    sessionManager: {getEntries:()=>entries, getSessionDir:()=>sessionDir},
    ui: { theme, setStatus:(n,v)=>{ assert.equal(n,"workspace"); status.push(v); },
      notify:msg=>notices.push(msg), addAutocompleteProvider() {},
      select:async (prompt,names) => {
        if (prompt.startsWith("Workspace ·")) {
          assert.deepEqual(names,["local","A","B","down"]);
          return "B";
        }
        selections.push({prompt,names});
        return prompt.startsWith("本机执行") ? names[1] : names[0];
      } },
    newSession:async ({setup,withSession})=>{
      const added = [];
      await setup({appendCustomEntry:(customType,data)=>added.push({type:"custom",customType,data})});
      changes.push(added);
      await withSession?.(ctx);
      return {cancelled:false};
    },
    switchSession:async (path,options)=>{
      changes.push(path);
      await options?.withSession?.(ctx);
      return {cancelled:false};
    },
  };
  return {events, commands, tools, notices, status, active, changes, selections, ctx,
    start:()=>events.session_start({},ctx), ws:name=>commands.ws.handler(name,ctx)};
}

function savedSession(sessionDir, target, title) {
  const session = SessionManager.create(tmp, sessionDir);
  session.newSession();
  session.appendCustomEntry("pi-remote-workspace", target);
  session.appendSessionInfo(title);
  session.appendMessage({ role:"user", content:title, timestamp:Date.now() });
  return session.getSessionFile();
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
    assert.deepEqual(local.status, []);
    await local.ws("A");
    assert.match(local.notices[0], /workspaces.json/);
    assert.deepEqual(local.changes, []);
    assert.equal(readFileSync(join(tmp,"requests"),"utf8"),before);
  } finally { writeFileSync(file,JSON.stringify(projects)); }
});
test("the singular workspace.json is diagnosed without being used as a connection target", async () => {
  const wrong = join(tmp, "workspace.json");
  const before = requestCount();
  rmSync(file);
  writeFileSync(wrong, JSON.stringify(projects));
  try {
    const s = instance();
    await s.start();
    assert.equal(s.notices.length, 1);
    assert.match(s.notices[0], /workspace\.json.*workspaces\.json/);
    await s.ws("A");
    assert.ok(s.notices.at(-1).includes(file));
    assert.deepEqual(s.changes, []);
    assert.equal(requestCount(), before);
    writeFileSync(file, JSON.stringify(projects));
    const fixed = instance();
    await fixed.start();
    assert.deepEqual(fixed.notices, []);
  } finally {
    rmSync(wrong, {force:true});
    writeFileSync(file, JSON.stringify(projects));
  }
});

test("bad configuration is visible on startup and /ws, stays quiet during completion and blocks remote restore", async () => {
  await checkInvalidConfig(JSON.stringify({...projects, B:{host:"dev-b",root:"relative"}}), /B\.root.*绝对路径/);
});

test("duplicate keys block SSH on startup, switch and restore until corrected", async () => {
  for (const [source, pattern] of duplicateConfigs) await checkInvalidConfig(source, pattern);
});

async function checkInvalidConfig(source, pattern) {
  const before = requestCount();
  writeFileSync(file, source);
  try {
    const s = instance(), errors = [];
    s.ctx.ui.notify = (message, kind) => errors.push([message,kind]);
    await s.start();
    assert.equal(errors.length, 1);
    assert.equal(errors[0][1], "error");
    assert.match(errors[0][0], pattern);
    assert.ok(errors[0][0].includes(file));
    for (const prefix of ["", "A", "A "]) s.commands.ws.getArgumentCompletions(prefix);
    assert.equal(errors.length, 1);
    for (const name of ["", "A", "A --new", "A --resume"]) await s.ws(name);
    assert.equal(errors.length, 5);
    for (const [message] of errors.slice(1)) assert.match(message, pattern);
    assert.deepEqual(s.changes, []);
    const resumed = instance([saved(a)]);
    await resumed.start();
    assert.match(resumed.notices[0], pattern);
    assert.match(resumed.notices[0], /\/reload/);
    assert.match(stripTerminalSequences(resumed.status.at(-1)), /配置错误/);
    assert.deepEqual(resumed.active, [[]]);
    assert.ok(resumed.events.tool_call({toolName:"write"}).block);
    assert.equal(resumed.events.user_bash().result.exitCode, 1);
    assert.equal(requestCount(), before);
    await resumed.ws("local --new");
    assert.deepEqual(resumed.changes, [[]]);
    assert.equal(requestCount(), before);
    writeFileSync(file, JSON.stringify(projects));
    await s.ws("A --new");
    assert.deepEqual(s.changes, [[saved(a)]]);
    assert.ok(requestCount() > before);
  } finally { writeFileSync(file, JSON.stringify(projects)); }
}

test("read errors and unknown workspace names include actionable context", async () => {
  const missing = join(tmp, "missing", "workspaces.json");
  assert.throws(() => loadConfig(missing), e => e.message.includes(missing) && /找不到文件.*host.*root/.test(e.message));
  assert.throws(() => loadConfig(tmp), /普通 JSON 文件/);
  const s = instance();
  const before = requestCount();
  await s.ws("missing");
  assert.ok(s.notices[0].includes(file));
  assert.match(s.notices[0], /未找到工作区.*missing/);
  assert.equal(requestCount(), before);
  assert.deepEqual(s.changes, []);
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
test("--resume lists only the selected workspace sessions and switches directly", async () => {
  const sessionDir = mkdtempSync(join(tmp, "resume-"));
  const first = savedSession(sessionDir, b, "B first task");
  savedSession(sessionDir, a, "A task must stay hidden");
  const second = savedSession(sessionDir, b, "B second task");
  const remote = instance([saved(a)], sessionDir);
  await remote.ws("B --resume");
  assert.ok(remote.changes[0] === first || remote.changes[0] === second);
  assert.equal(remote.selections.length, 1);
  assert.equal(remote.selections[0].names.length, 2);
  assert.ok(remote.selections[0].names.every(label => !label.includes("A task must stay hidden")));
  assert.match(remote.notices.at(-1), /已恢复工作区 B/);
  rmSync(sessionDir, { recursive:true, force:true });

  const emptyDir = mkdtempSync(join(tmp, "resume-empty-"));
  const current = instance([saved(a)], emptyDir);
  await current.ws("A --resume");
  assert.deepEqual(current.changes, []);
  assert.match(current.notices.at(-1), /没有可恢复的会话/);
  rmSync(emptyDir, { recursive:true, force:true });
  assert.equal(current.commands.ws.getArgumentCompletions("A --r")[0].value, "A --resume");
});
test("--new keeps the current target or explicitly selects a new one, with no copied chat", async () => {
  const remote = instance([saved(a), { type: "message", message: { role: "user", content: "previous" } }]);
  await remote.ws("--new");
  await remote.ws("A --new");
  await remote.ws(" B   --new  ");
  await remote.ws("local --new");
  assert.deepEqual(remote.changes, [[saved(a)], [saved(a)], [saved(b)], []]);
  const suggest = remote.commands.ws.getArgumentCompletions;
  assert.deepEqual(suggest("--r")[0], { value: "--resume", label: "--resume" });
  assert.equal(suggest("--n")[0].value, "--new");
  assert.equal(suggest("A --n")[0].value, "A --new");
  assert.deepEqual(suggest("A --new"), []);
  const local = instance();
  rmSync(file);
  try {
    await local.ws("--new");
    assert.deepEqual(local.changes, [[]]);
  } finally { writeFileSync(file, JSON.stringify(projects)); }
});
test("--new never silently changes targets or falls back to local after a failed preflight", async () => {
  const s = instance([saved({ ...a, root: "/moved" })]);
  const before = readFileSync(join(tmp, "requests"), "utf8");
  await s.ws("--new");
  assert.match(s.notices[0], /Workspace changed/);
  for (const arg of ["--new B", "B --bad", "--new --new", "A B --new", "missing --new"])
    await s.ws(arg);
  assert.equal(readFileSync(join(tmp, "requests"), "utf8"), before);
  await s.ws("down --new");
  assert.match(s.notices.at(-1), /SSH offline/);
  assert.deepEqual(s.changes, []);
  await s.ws("A --new");
  assert.deepEqual(s.changes, [[saved(a)]]);
});
test("project notes are distinct from instructions and refreshed only on session start", async () => {
  const memory = join(root, "MEMORY.md");
  const prompt = async s => {
    const event = { systemPromptOptions: { sections: {}, contextFiles: [{path:"local"}] } };
    await s.events.before_agent_start(event);
    return event.systemPromptOptions;
  };
  try {
    writeFileSync(memory, "cached project notes");
    const s = instance([saved(a)]);
    await s.start();
    const before = readFileSync(join(tmp, "requests"), "utf8");
    writeFileSync(memory, "changed on remote");
    assert.match((await prompt(s)).sections.remote_memory, /cached project notes/);
    assert.doesNotMatch((await prompt(s)).sections.remote_memory, /changed on remote/);
    assert.equal(readFileSync(join(tmp, "requests"), "utf8"), before);
    const next = instance([saved(a)]);
    await next.start();
    assert.match((await prompt(next)).sections.remote_memory, /changed on remote/);
    writeFileSync(memory, "x".repeat(16385));
    const large = instance([saved(a)]);
    await large.start();
    assert.equal((await prompt(large)).sections.remote_memory, undefined);
    assert.match(large.notices[0], /Skipped MEMORY.md/);
    assert.ok(large.events.user_bash().operations);
  } finally { rmSync(memory, {force:true}); }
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
  assert.equal(stripTerminalSequences(s.status.at(-1)), "SSH A · dev-a:" + root + " · Hybrid");
  assert.deepEqual(s.active, [["read","write","edit","bash","local_exec"]]);
  assert.deepEqual(Object.keys(s.tools).sort(), ["bash","edit","local_exec","local_skill_read","read","write"]);
  const event = { systemPromptOptions:{sections:{},contextFiles:[{path:"local"}]} };
  await s.events.before_agent_start(event);
  assert.equal(event.systemPromptOptions.cwd,root);
  assert.deepEqual(event.systemPromptOptions.contextFiles,[{path:join(root,"AGENTS.md"),content:"A_RULE"}]);
});
test("the themed workspace name survives narrow footers and failed or cancelled switches", async () => {
  const s = instance([saved(a)]);
  await s.start();
  const ready = theme.bold(theme.fg("accent", "SSH A")) + theme.fg("dim", " · ") +
    theme.fg("text", a.host) + theme.fg("muted", ":" + a.root) + theme.fg("accent", " · Hybrid");
  assert.deepEqual(s.status, [theme.fg("warning", "SSH connecting · A"), ready]);
  for (const width of [12, 20, 32, 48]) {
    const clipped = truncateToWidth(ready, width, "...");
    assert.ok(visibleWidth(clipped) <= width);
    assert.ok(stripTerminalSequences(clipped).startsWith("SSH A"));
  }
  await s.ws("down");
  assert.deepEqual(s.status.slice(-2), [theme.fg("warning", "SSH connecting · down"), ready]);
  await s.ws("B --resume");  // No saved B sessions. Keep A.
  assert.equal(s.status.at(-1), ready);
  assert.deepEqual(s.changes, []);
  s.ctx.newSession = async () => ({cancelled:true});
  await s.ws("B --new");
  assert.equal(s.status.at(-1), ready);
  s.ctx.newSession = async () => ({cancelled:false});
  await s.ws("B --new");
  assert.equal(s.status.at(-1), theme.fg("warning", "SSH connecting · B"), "old footer stays untouched after replacement");
  const local = instance();
  await local.ws("down");
  assert.deepEqual(local.status, [theme.fg("warning", "SSH connecting · down"), undefined]);
});
test("an active workspace turns red on SSH loss and recovers without replaying commands", async () => {
  const s = instance([saved(a)]);
  await s.start();
  const ready = s.status.at(-1);
  const exec = command => s.events.user_bash().operations.exec(command, tmp, {onData() {}});
  const before = requestCount();
  setSshTestMode("network");
  assert.equal((await exec("touch no-replay")).exitCode, 255);
  assert.equal(s.status.at(-1), theme.fg("error", "SSH unavailable · A · 网络异常"));
  assert.equal(requestCount() - before, 1);
  const count = s.status.length;
  assert.deepEqual(s.active.at(-1), ["local_exec"]);
  assert.ok(s.events.tool_call({toolName:"bash"}).block);
  assert.equal(s.events.user_bash().result.exitCode, 1);
  assert.equal(s.events.input().action, "continue");
  assert.equal(requestCount() - before, 1);
  assert.equal(s.status.length, count, "blocked calls do not redraw the same status");
  await s.ws("down");
  assert.equal(s.status.at(-1), theme.fg("error", "SSH unavailable · A · 网络异常"));
  setSshTestMode("success");
  await s.ws("A");
  assert.equal((await exec("true")).exitCode, 0);
  assert.equal(s.status.at(-1), ready);
  assert.ok(!existsSync(join(root, "no-replay")) && !existsSync(join(tmp, "no-replay")));
});

test("remote file tools and silent @ completion share live SSH status", async () => {
  const s = instance([saved(a)]);
  let provider;
  s.ctx.ui.addAutocompleteProvider = create => { provider = create({}); };
  await s.start();
  const ready = s.status.at(-1);
  const path = "footer-file";
  const read = () => s.tools.read.execute("read", {path});
  writeFileSync(join(root, path), "text");
  for (const [name, params] of [["read", {path}], ["write", {path, content:"new"}],
       ["edit", {path, edits:[{oldText:"text",newText:"new"}]}]]) {
    setSshTestMode("host-key");
    await assert.rejects(s.tools[name].execute("failed", params));
    assert.equal(s.status.at(-1), theme.fg("error", "SSH unavailable · A · 主机密钥验证失败"));
    setSshTestMode("success");
    await s.ws("A");
    await read();
    assert.equal(s.status.at(-1), ready);
  }
  setSshTestMode("network");
  const suggest = () => provider.getSuggestions(["@footer"], 0, 7, {signal:new AbortController().signal});
  assert.equal(await suggest(), null);
  assert.equal(s.status.at(-1), theme.fg("error", "SSH unavailable · A · 网络异常"));
  setSshTestMode("success");
  assert.equal(await suggest(), null);
  await s.ws("A");
  assert.ok((await suggest()).items.length);
  assert.equal(s.status.at(-1), ready);
  assert.equal(readFileSync(join(root, path), "utf8"), "text");
});

// Keep a real clock for waiting on the mock SSH process while advancing only
// the monitor and its deadline with the test clock.
const sleepReal = delay;
async function eventually(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate() && Date.now() < deadline) await sleepReal(10);
  assert.ok(predicate(), "timed out waiting for mock SSH");
}

test("idle probe is bounded, recovers, and stops on shutdown without touching local or RPC sessions", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const tick = ms => t.mock.timers.tick(ms);
  const local = instance(), rpc = instance([saved(b)]), s = instance([saved(a)]);
  rpc.ctx.mode = "rpc";
  await local.start();
  await rpc.start();
  await s.start();
  const ready = s.status.at(-1);
  const before = requestCount();
  setSshTestMode("check-timeout");
  tick(14999);
  assert.equal(requestCount(), before);
  tick(1);
  await eventually(() => requestCount() === before + 1);
  assert.match(readFileSync(join(tmp, "ssh-argv"), "utf8"), /-oBatchMode=yes .* -- dev-a true\n$/);
  await s.ws("A"); // Share the in-flight check.
  tick(8000);
  await eventually(() => s.status.at(-1) === theme.fg("error", "SSH unavailable · A · 连接超时"));
  assert.equal(requestCount(), before + 1);
  setSshTestMode("success");
  tick(15000);
  await eventually(() => s.status.at(-1) === ready);
  assert.equal(requestCount(), before + 2);
  setSshTestMode("check-abort");
  tick(15000);
  await eventually(() => requestCount() === before + 3);
  s.events.session_shutdown({reason:"reload"});
  tick(90000);
  await sleepReal(50);
  assert.equal(requestCount(), before + 3);
  assert.equal(s.status.at(-1), ready);
  assert.deepEqual(s.notices, []);
  assert.deepEqual(rpc.status, []);
  assert.deepEqual(local.status, []);
});

test("failed authentication suspends background retries and never prompts for a password", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const s = instance([saved(a)]);
  await s.start();
  const ready = s.status.at(-1);
  const before = requestCount();
  setSshTestMode("password");
  t.mock.timers.tick(15000);
  await eventually(() => s.status.at(-1) !== ready);
  assert.match(stripTerminalSequences(s.status.at(-1)), /SSH unavailable · A · .*认证.*reconnect/);
  t.mock.timers.tick(90000);
  await sleepReal(30);
  assert.equal(requestCount(), before + 1);
  assert.deepEqual(s.notices, []);
  setSshTestMode("success");
  await s.ws("A");
  assert.equal(s.status.at(-1), ready);
  assert.deepEqual(s.changes, []);
});

test("password-based checks reuse the session credential and clean up askpass", async () => {
  setSshTestMode("password");
  const states = [];
  const monitor = monitorSsh(a, "correct", state => states.push(state));
  try {
    await monitor.check();
    assert.deepEqual(states, ["ready"]);
    assert.doesNotMatch(readFileSync(join(tmp, "ssh-argv"), "utf8"), /correct/);
    assert.equal(existsSync(lastMockAskpass()), false);
  } finally { monitor.stop(); }
});

test("a preflight failure only affects the footer of its own target", async () => {
  const s = instance([saved(a)]);
  await s.start();
  const ready = s.status.at(-1);
  setSshTestMode("network");
  await s.ws("B --new");
  assert.equal(s.status.at(-1), ready);
  await s.ws("--new");
  assert.equal(s.status.at(-1), theme.fg("error", "SSH unavailable · A · 网络异常"));
  setSshTestMode("success");
  await s.ws("A");
  assert.equal(s.status.at(-1), ready);
  assert.deepEqual(s.changes, []);
});

test("ordinary failures, an explicit exit 255 and cancelled requests do not mark SSH offline", async () => {
  const s = instance([saved(a)]);
  await s.start();
  const count = s.status.length;
  const exec = (command, opts) => s.events.user_bash().operations.exec(command, tmp, {onData() {}, ...opts});
  await assert.rejects(s.tools.read.execute("missing", {path:"missing-file"}));
  assert.equal((await exec("exit 17")).exitCode, 17);
  await assert.rejects(exec("sleep 5", {timeout:.05}), /timeout/);
  const controller = new AbortController();
  await assert.rejects(exec("echo ready; sleep 5", {
    signal:controller.signal, onData() { controller.abort(); },
  }), /aborted/);
  const before = requestCount();
  assert.equal((await exec("echo 'Permission denied' >&2; exit 255")).exitCode, 255);
  await eventually(() => requestCount() === before + 2);
  await sleepReal(40);
  assert.equal(s.status.length, count);
  assert.deepEqual(s.notices, []);
});

test("late results cannot replace a newer SSH state or write into another session", async () => {
  const states = [];
  const monitor = monitorSsh(a, undefined, state => states.push(state));
  try {
    const stale = monitor.observe();
    monitor.observe()("network");
    stale("ready");
    setSshTestMode("check-abort");
    const check = monitor.check();
    monitor.observe()("ready");
    await check;
    const late = monitor.observe();
    monitor.stop();
    late("network");
    assert.deepEqual(states, ["network", "ready"]);
  } finally { monitor.stop(); }
});

test("unavailable status uses the error color without rendering untrusted session text", async () => {
  const offline = instance([saved(workspace(projects,"down"))]);
  await offline.start();
  assert.equal(offline.status.at(-1), theme.fg("error", "SSH unavailable · down · Offline · /ws --reconnect"));
  const invalid = instance([saved({...a, name:"fake\x1b[2J", host:"untrusted"})]);
  await invalid.start();
  assert.deepEqual(invalid.status, [theme.fg("error", "SSH unavailable")]);
  const rpc = instance([saved(a)]);
  rpc.ctx.mode = "rpc";
  await rpc.start();
  assert.deepEqual(rpc.status, []);
  assert.ok(rpc.events.user_bash().operations);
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
    assert.deepEqual(s.active, data?.name === "down" ? [["local_exec"]] : [[]]);
    assert.ok(s.events.tool_call({toolName:"write"}).block);
    assert.equal(s.events.user_bash().result.exitCode,1);
    assert.equal(s.events.input().action,data?.name === "down" ? "continue" : "handled");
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
test("standalone native install is repeatable, supports explicit overwrite and guards all files before copying", () => {
  const home = join(tmp,"fresh-home");
  const dir = join(home,".pi/agent/extensions/pi-remote-workspace");
  const install = (...names) => execFileSync("sh", ["../install.sh", ...names],
    {env:{HOME:home, PATH:process.env.PATH},stdio:"pipe"});
  install("pi-remote-workspace");
  install("pi-remote-workspace");
  for (const file of ["index.ts","permissions.ts","local.ts","transport.ts","worker.py"])
    assert.deepEqual(readFileSync(join(dir,file)), readFileSync(file));
  assert.ok(!existsSync(join(home,".local")));
  assert.ok(!existsSync(join(home,".pi/agent/extensions/pi-exit")));
  rmSync(join(dir,"index.ts"));
  writeFileSync(join(dir,"worker.py"), "local changes");
  assert.throws(()=>install());
  assert.equal(readFileSync(join(dir,"worker.py"),"utf8"),"local changes");
  assert.ok(!existsSync(join(dir,"index.ts")));
  assert.ok(!existsSync(join(home,".pi/agent/extensions/pi-exit")));
  install("--force", "pi-remote-workspace");
  for (const file of ["index.ts","permissions.ts","local.ts","transport.ts","worker.py"])
    assert.deepEqual(readFileSync(join(dir,file)), readFileSync(file));
});

const skillDir = join(tmp, "skills", "docs-query");
const guide = join(skillDir, "SKILL.md");
mkdirSync(join(skillDir,"references"), {recursive:true});
writeFileSync(guide, "Local guide");
writeFileSync(join(skillDir,"references","api.md"), "Local reference");
symlinkSync(file, join(skillDir,"references","escape.md"));
writeFileSync(join(skillDir, ".env"), "synthetic");
symlinkSync(join(skillDir, ".env"), join(skillDir, "references", "inside.md"));
const grantDir = join(tmp,"pi-remote-workspace","permissions");
const list = ["lookup","--format","plain"];
const view = ["lookup","42"];
const fixture = 'echo "$1" >> "$HOME/local-log"\nprintf "%s" "$*"\n';

const terminal = {columns:process.stdout.columns, rows:process.stdout.rows};
afterEach(() => Object.assign(process.stdout,terminal));

function hybrid(t, target = a) {
  // Keep the mock terminal independent of the runner's PTY and TMPDIR length.
  Object.assign(process.stdout,{columns:240,rows:40});
  const s = instance([saved(target)]);
  s.ctx.cwd = join(tmp,"checkout");
  s.ctx.skills = ["docs-query","generic","project"].map(name => ({
    name:"skill:" + name, source:"skill", sourceInfo:{path:guide, scope:name === "project" ? "project" : "user"},
  }));
  s.prompt = async (prompt = "") => {
    const options = { sections:{}, contextFiles:[{path:"local"}],
      skills:s.ctx.skills.map(c => ({name:c.name.slice(6), description:"test", disableModelInvocation:c.manual})) };
    await s.events.before_agent_start({systemPromptOptions:options, messageType:"user", prompt});
    return options;
  };
  s.exec = (args, command="fixture-cli", signal, options) => s.tools.local_exec.execute("test",{command,args,...options},signal,undefined,s.ctx);
  s.read = (skill,path) => s.tools.local_skill_read.execute("read",{skill,path});
  if (!existsSync(join(tmp,"fixture-cli"))) writeExe("fixture-cli",fixture);
  t.after(() => {
    for (const name of ["fixture-cli","native-cli","redirect-cli","fresh-tool","local-log","pi-remote-workspace"])
      rmSync(join(tmp,name),{recursive:true,force:true});
  });
  return s;
}

test("flat workspaces remain valid, removed routing cannot authorize programs", async () => {
  await checkInvalidConfig(JSON.stringify({...projects, skillRouting:{local:["*"], commands:[]}}), /skillRouting/);
  assert.deepEqual(loadConfig(file), projects);
});

test("mixed operations, user guides, manual invocation and reference boundaries", async t => {
  const s = hybrid(t);
  await s.start();
  const options = await s.prompt();
  assert.deepEqual(s.active.at(-1), ["read","write","edit","bash","local_skill_read","local_exec"]);
  assert.match(stripTerminalSequences(s.status.at(-1)),/Hybrid/);
  assert.match(options.sections.skills,/docs-query/);
  assert.match(options.sections.skills,/local_exec/);
  assert.doesNotMatch(options.sections.skills,/"project"|"fixture-cli"/);
  assert.deepEqual(options.skills,[]);
  assert.ok(!options.sections.skills.includes(guide));
  assert.equal((await s.read("docs-query")).content[0].text,"Local guide");
  assert.equal((await s.read("docs-query","references/api.md")).content[0].text,"Local reference");
  writeFileSync(join(skillDir,"references","指南 v2.1.md"),"Versioned guide");
  assert.equal((await s.read("docs-query","references/指南 v2.1.md")).content[0].text,"Versioned guide");
  assert.equal(s.tools.local_exec.executionMode,"sequential");
  for (const path of [file,"../SKILL.md","references/escape.md","references/inside.md","references/../SKILL.md","scripts/run.sh",".env"])
    await assert.rejects(s.read("docs-query",path));
  await assert.rejects(s.read("project"));
  s.ctx.skills[0].manual = true;
  assert.doesNotMatch((await s.prompt()).sections.skills,/docs-query/);
  await assert.rejects(s.read("docs-query"));
  await s.prompt(`<skill name="docs-query" location="${guide}">\nLocal guide\n</skill>`);
  assert.equal((await s.read("docs-query")).content[0].text,"Local guide");
  const before = requestCount();
  assert.equal((await s.exec(list)).content[0].text,list.join(" "));
  assert.equal(requestCount(),before);
  assert.equal((await s.tools.bash.execute("pwd",{command:"pwd"})).content[0].text.trim(),root);
  await s.prompt();
  await assert.rejects(s.read("docs-query"));
});

test("exact grants bind argument boundaries, workspace and program, persist privately and revoke", async t => {
  const s = hybrid(t);
  await s.start();
  await s.prompt();
  const binary = join(tmp,"native-cli");
  symlinkSync("/bin/echo",binary);
  const args = ["scan","private fixture"];
  s.ctx.ui.select = async (title,choices) => {
    assert.ok(title.includes(JSON.stringify(["native-cli",...args])));
    assert.match(title,/模型说明 test/);
    assert.match(choices[2],/完全相同/);
    return choices[2];
  };
  await s.exec(args,"native-cli",undefined,{reason:"test"});
  const path = join(grantDir,readdirSync(grantDir)[0]);
  assert.equal(statSync(path).mode & 0o777,0o600);
  assert.ok(!readFileSync(path,"utf8").includes("private fixture"));
  const next = hybrid(t);
  await next.start();
  next.ctx.ui.select = async () => undefined;
  await next.exec(args,"native-cli");
  for (const changed of [["scan","private","fixture"],["scan","other"],[...args,"--write"],args.slice().reverse()])
    await assert.rejects(next.exec(changed,"native-cli"),/declined/);
  next.ctx.mode = "rpc";
  await assert.rejects(next.exec(args,"native-cli"),/交互终端/);
  next.ctx.mode = "tui";
  const other = hybrid(t,b);
  await other.start();
  other.ctx.ui.select = async () => undefined;
  await assert.rejects(other.exec(args,"native-cli"),/declined/);
  rmSync(binary);
  symlinkSync("/usr/bin/printf",binary);
  await assert.rejects(next.exec(args,"native-cli"),/declined/);
  rmSync(binary);
  symlinkSync("/bin/echo",binary);
  const manager = instance();
  manager.ctx.ui.confirm = async () => true;
  await manager.ws("permissions");
  assert.match(manager.notices.at(-1),/已撤销/);
  assert.ok(!existsSync(path));
  await assert.rejects(next.exec(args,"native-cli"),/declined/);
});

test("literal argv, default deny, cancellation, scripts and interpreters never reuse approval", async t => {
  const s = hybrid(t);
  await s.start();
  await s.prompt();
  const before = requestCount();
  for (const command of ["./fixture-cli","../fixture-cli",join(tmp,"fixture-cli"),"fixture-cli --flag","-i"])
    await assert.rejects(s.exec(list,command),/CLI name/);
  for (const arg of ["a\nb","x\0","x\x1b[2J","\u202eabc","x".repeat(1025)])
    await assert.rejects(s.exec([arg]),/Invalid/);
  await assert.rejects(s.exec(list,"missing"),/找不到/);
  await assert.rejects(s.exec(list,undefined,AbortSignal.abort()),/abort/i);
  assert.equal(s.selections.length,0);
  s.ctx.ui.select = async (_,choices) => {
    assert.deepEqual(choices,["拒绝","允许本次"]);
    return choices[0];
  };
  await assert.rejects(s.exec(list),/declined/);
  await assert.rejects(s.exec(["-c","true"],"bash"),/declined/);
  // The runner's real Python may be group-writable. Isolate launcher
  // classification from the separate file-mode guard below.
  for (const name of ["python3.12","gawk"]) {
    symlinkSync("/bin/echo",join(tmp,name));
    t.after(()=>rmSync(join(tmp,name),{force:true}));
    await assert.rejects(s.exec(["--version"],name),/declined/);
  }
  symlinkSync("/bin/echo",join(tmp,"native-cli"));
  await assert.rejects(s.exec(["run","script.py"],"native-cli"),/declined/);
  await assert.rejects(s.exec(["--eval","example"],"native-cli"),/declined/);
  assert.ok(!existsSync(join(tmp,"local-log")));
  const args = ["a b","$(touch SHOULD_NOT_EXIST)","; echo nope","*"];
  let calls = 0;
  s.ctx.ui.select = async (title,choices) => {
    assert.ok(title.includes(JSON.stringify(["fixture-cli",...args])));
    assert.equal(choices.length,2);
    calls++;
    return choices[1];
  };
  for (let i=0;i<2;i++) assert.equal((await s.exec(args)).content[0].text,args.join(" "));
  assert.equal(calls,2);
  assert.ok(!existsSync(join(tmp,"SHOULD_NOT_EXIST")));
  assert.ok(!existsSync(grantDir));
  assert.equal(requestCount(),before);
});

test("long approval pages reveal the full argv before offering execution", async t => {
  const s = hybrid(t);
  await s.start();
  let shown = "", pages = 0;
  const size = [process.stdout.columns,process.stdout.rows];
  try {
    process.stdout.columns = 40;
    process.stdout.rows = 24;
    s.ctx.ui.select = async (title,choices) => {
      shown += title.replaceAll("\n","");
      assert.ok(title.split("\n").length <= 8);
      if (choices.includes("允许本次")) {
        assert.ok(shown.includes("END_OF_ARGS"));
        assert.ok(shown.includes("fixture-cli"));
        return "允许本次";
      }
      assert.deepEqual(choices,["拒绝","下一页"]);
      pages++;
      return "下一页";
    };
    await s.exec(["文".repeat(990),"END_OF_ARGS"]);
    assert.ok(pages > 1);
    process.stdout.columns = 24;
    await assert.rejects(s.exec(list),/放大终端/);
  } finally {
    [process.stdout.columns,process.stdout.rows] = size;
  }
});

test("approved symlink keeps the CLI entry point and shows the canonical target", async t => {
  const s = hybrid(t);
  await s.start();
  writeExe("fixture-cli",'printf "%s" "$0"');
  const alias = join(tmp,"redirect-cli");
  symlinkSync(join(tmp,"fixture-cli"),alias);
  assert.equal((await s.exec([],"redirect-cli")).content[0].text,alias);
  assert.ok(s.selections.at(-1).prompt.includes(join(tmp,"fixture-cli")));
});

test("project programs and executable replacement during approval fail closed", async t => {
  const s = hybrid(t);
  mkdirSync(s.ctx.cwd,{recursive:true});
  t.after(()=>rmSync(s.ctx.cwd,{recursive:true,force:true}));
  await s.start();
  writeExe("checkout/tool",fixture);
  symlinkSync(join(s.ctx.cwd,"tool"),join(tmp,"redirect-cli"));
  await assert.rejects(s.exec(list,"redirect-cli"),/Unsafe/);
  chmodSync(join(tmp,"fixture-cli"),0o770);
  await assert.rejects(s.exec(list),/Unsafe/);
  assert.equal(s.selections.length,0);
  chmodSync(join(tmp,"fixture-cli"),0o700);
  s.ctx.ui.select = async () => {
    writeExe("fixture-cli",fixture+"# changed\n");
    return "允许本次";
  };
  await assert.rejects(s.exec(list),/程序已变化/);
  assert.ok(!existsSync(join(tmp,"local-log")));
});

test("hot discovery uses an unknown skill and CLI without probing, registration or reload", async t => {
  const s = hybrid(t);
  s.ctx.skills = [];
  s.ctx.cwd = tmp;
  await s.start();
  const before = requestCount();
  const dir = join(tmp,".agents/skills/new-tool"), child = join(dir,"nested-tool");
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(child,{recursive:true});
  writeFileSync(join(dir,"SKILL.md"),"---\ndescription: new guide\n---\nHot guide");
  writeFileSync(join(child,"SKILL.md"),"---\ndescription: nested guide\n---\nRun fresh-tool");
  const prompt = (await s.prompt()).sections.skills;
  assert.match(prompt,/new-tool/);
  assert.match(prompt,/nested-tool/);
  assert.match((await s.read("nested-tool")).content[0].text,/fresh-tool/);
  await assert.rejects(s.exec(list,"fresh-tool"),/找不到/);
  writeExe("fresh-tool",fixture);
  assert.ok(!existsSync(join(tmp,"local-log")));
  assert.equal((await s.exec(list,"fresh-tool")).content[0].text,list.join(" "));
  writeFileSync(join(child,"helper.sh"),'printf "%s" "$PWD"');
  assert.equal((await s.exec(["helper.sh"],"bash",undefined,{skill:"nested-tool"})).content[0].text,child);
  await assert.rejects(s.exec(list,"fresh-tool",undefined,{skill:"project"}),/Unavailable/);
  rmSync(dir,{recursive:true});
  rmSync(join(tmp,"fresh-tool"));
  assert.doesNotMatch((await s.prompt()).sections.skills,/new-tool/);
  await assert.rejects(s.read("nested-tool"));
  await assert.rejects(s.exec(["helper.sh"],"bash",undefined,{skill:"nested-tool"}),/Unavailable/);
  await assert.rejects(s.exec(list,"fresh-tool"),/找不到/);
  assert.deepEqual(s.active.at(-1),["read","write","edit","bash","local_exec"]);
  assert.equal(requestCount(),before);
});

test("CLI auth errors are sanitized and never retried", async t => {
  const s = hybrid(t);
  await s.start();
  const before = requestCount();
  for (const output of ['echo "401 PRIVATE" >&2; exit 1', `echo '{"code":401,"ok":false,"message":"token expired PRIVATE"}'`]) {
    writeExe("fixture-cli",'echo called >> "$HOME/local-log"\n'+output);
    await assert.rejects(s.exec(view), e=>e.message.includes("重新登录 fixture-cli") && !e.message.includes("PRIVATE"));
  }
  assert.equal(readFileSync(join(tmp,"local-log"),"utf8"),"called\ncalled\n");
  assert.equal(requestCount(),before);
});

test("cancelled SSH password keeps local operations, blocks remote execution and reconnects in place", async t => {
  const s = hybrid(t);
  setSshTestMode("password");
  s.ctx.ui.custom = async () => undefined;
  let provider;
  s.ctx.ui.addAutocompleteProvider = create => { provider = create({}); };
  await s.start();
  const options = await s.prompt();
  assert.equal(s.events.input().action,"continue");
  assert.deepEqual(s.active.at(-1), ["local_skill_read","local_exec"]);
  assert.equal(s.events.tool_call({toolName:"local_exec"}), undefined);
  const before = requestCount();
  for (const toolName of ["read","write","edit","bash","other"]) assert.ok(s.events.tool_call({toolName}).block);
  assert.equal(s.events.user_bash().result.exitCode,1);
  assert.equal(await provider.getSuggestions(["@x"],0,2,{}),null);
  await s.exec(view);
  assert.deepEqual(options.contextFiles,[]);
  assert.match(options.sections.remote_workspace,/offline/);
  assert.equal(requestCount(),before);
  setSshTestMode("success");
  const restored = instance([saved(a)]);
  s.ctx.reload = () => restored.start();
  await s.ws("reconnect");
  assert.ok(restored.events.user_bash().operations);
  assert.deepEqual(s.changes, []);
});
test("offline picker performs no preflight and a changed host cannot enable local tools", async t => {
  const s = hybrid(t,{...a,host:"unexpected"});
  const before = requestCount();
  await s.start();
  assert.deepEqual(s.active,[[]]);
  assert.equal(s.tools.local_exec,undefined);
  const dir = mkdtempSync(join(tmp,"pick-"));
  const path = savedSession(dir,a,"Offline history");
  const picker = instance([],dir);
  setSshTestMode("network");
  await picker.ws("A --resume");
  assert.deepEqual(picker.changes,[path]);
  assert.equal(requestCount(),before);
});

test("an invalid project policy does not downgrade to offline mode", async t => {
  const s = hybrid(t);
  const path = join(root,"AGENTS.md");
  const previous = existsSync(path) && readFileSync(path);
  t.after(() => previous ? writeFileSync(path,previous) : rmSync(path));
  writeFileSync(path,Buffer.from([255]));
  await s.start();
  assert.deepEqual(s.active,[[]]);
  assert.equal(s.events.input().action,"handled");
  assert.equal(s.tools.local_exec,undefined);
});
