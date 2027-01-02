import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRelaunchScript, buildWaiterCode, encodePowerShellCommand, makeHostShaReaders, makeSelfUpdater } from "./self-update.mjs";

const SHA = "a".repeat(40);

test("makeHostShaReaders: main 이 아니면 로컬 SHA 를 안 준다", async () => {
  const gitFn = async (_d, args) =>
    args[0] === "rev-parse" && args[1] === "--abbrev-ref" ? { ok: true, out: "claude/x" } : { ok: true, out: SHA };
  const r = makeHostShaReaders({ repoDir: "x", gitFn });
  assert.equal(await r.getLocalSha(), null);
});

test("makeHostShaReaders: main 이면 SHA 를 읽는다", async () => {
  const gitFn = async (_d, args) => {
    if (args[1] === "--abbrev-ref") return { ok: true, out: "main" };
    if (args[0] === "rev-parse") return { ok: true, out: SHA };
    return { ok: true, out: `${SHA}\trefs/heads/main` };
  };
  const r = makeHostShaReaders({ repoDir: "x", gitFn });
  assert.equal(await r.getLocalSha(), SHA);
  assert.equal(await r.getRemoteSha(), SHA);
});

test("makeHostShaReaders: runningCommit 이 주어지면 디스크 HEAD 와 무관하게 실행 커밋을 돌려준다", async () => {
  const running = "b".repeat(40);
  const gitFn = async (_d, args) => {
    if (args[1] === "--abbrev-ref") return { ok: true, out: "main" };
    return { ok: true, out: SHA };
  };
  const r = makeHostShaReaders({ repoDir: "x", runningCommit: running, gitFn });
  assert.equal(await r.getLocalSha(), running);
});

test("buildRelaunchScript · buildWaiterCode: WMI 창숨김(ShowWindow=0)과 JSON 안전 대기자 코드를 만든다", () => {
  const nodeBin = "C:\\Program Files\\n'ode\\node.exe";
  const serverPath = "C:\\a b\\server'1.mjs";
  const cwd = "C:\\a b\\repo'dir";
  const s = buildRelaunchScript({ pid: 42, nodeBin, serverPath, cwd });
  assert.match(s, /Win32_ProcessStartup/);
  assert.match(s, /ShowWindow = \[uint16\]0/);
  assert.match(s, /Win32_Process/);
  assert.match(s, /ReturnValue -ne 0/);
  assert.match(s, /n''ode/);
  const m = s.match(/Buffer\.from\(''([A-Za-z0-9+/=]+)'',''base64''\)/);
  assert.ok(m, "waiter base64 payload가 포함되어야 한다");
  const decodedWaiter = Buffer.from(m[1], "base64").toString("utf8");
  assert.equal(decodedWaiter, buildWaiterCode({ pid: 42, nodeBin, serverPath, cwd }));
  assert.match(decodedWaiter, /const pid = 42;/);
  assert.ok(decodedWaiter.includes(JSON.stringify(nodeBin)));
  assert.ok(decodedWaiter.includes(JSON.stringify(serverPath)));
  assert.ok(decodedWaiter.includes(JSON.stringify(cwd)));
  const encodedPs = encodePowerShellCommand(s);
  assert.equal(Buffer.from(encodedPs, "base64").toString("utf16le"), s);
});

test("makeSelfUpdater: prepare 실패는 오류, swap 성공은 -EncodedCommand(detached 없음) 후 종료한다", async () => {
  const bad = makeSelfUpdater({ repoDir: "x", serverPath: "s", gitFn: async () => ({ ok: false, err: "diverged" }) });
  assert.deepEqual(await bad.prepare(), { ok: false, error: "diverged" });
  let called;
  let exited = null;
  const u = makeSelfUpdater({
    repoDir: "C:\\repo dir",
    serverPath: "C:\\repo dir\\server.mjs",
    nodeBin: "C:\\Program Files\\nodejs\\node.exe",
    pid: 7,
    gitFn: async () => ({ ok: true, out: "" }),
    execFileFn: (bin, args, opts, cb) => {
      called = { bin, args, opts };
      cb(null, "1234", "");
    },
    exitFn: (c) => (exited = c),
    sleepFn: async () => {},
  });
  assert.deepEqual(await u.prepare(), { ok: true });
  assert.deepEqual(await u.swap(), { ok: true });
  assert.equal(called.bin, "powershell.exe");
  assert.equal(called.args[3], "-EncodedCommand");
  assert.equal(called.opts.detached, undefined);
  assert.equal(called.opts.windowsHide, true);
  const psScript = Buffer.from(called.args[4], "base64").toString("utf16le");
  assert.match(psScript, /Win32_Process/);
  // 반환 시점에 이미 종료가 호출돼 있어야 게이트가 종료 전에 풀리지 않는다
  assert.equal(exited, 0);
});

test("makeSelfUpdater: swap 예약(WMI 생성)이 실패하면 exitFn 을 부르지 않고 오류를 반환한다", async () => {
  let exited = null;
  const logs = [];
  const u = makeSelfUpdater({
    repoDir: "C:\\repo",
    serverPath: "C:\\repo\\server.mjs",
    pid: 7,
    gitFn: async () => ({ ok: true, out: "" }),
    execFileFn: (_bin, _args, _opts, cb) => cb(new Error("Access denied"), "", "Win32_Process.Create failed: 2"),
    exitFn: (c) => (exited = c),
    sleepFn: async () => {},
    log: (m) => logs.push(m),
  });
  const res = await u.swap();
  assert.equal(res.ok, false);
  assert.match(res.error, /Win32_Process\.Create failed: 2/);
  assert.equal(exited, null);
  assert.ok(logs.some((l) => l.includes("재시작 예약 실패")));
});
