import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRelaunchScript, makeHostShaReaders, makeSelfUpdater } from "./self-update.mjs";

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

test("buildRelaunchScript: pid 대기 후 WMI 로 띄우고 작은따옴표를 이스케이프한다", () => {
  const s = buildRelaunchScript({ pid: 42, nodeBin: "C:\\n'ode\\node.exe", serverPath: "C:\\a\\server.mjs", cwd: "C:\\a" });
  assert.match(s, /^Wait-Process -Id 42/);
  assert.match(s, /Win32_Process/);
  assert.match(s, /n''ode/);
});

test("makeSelfUpdater: prepare 실패는 오류, swap 은 스크립트를 띄운 뒤 종료 예약", async () => {
  const bad = makeSelfUpdater({ repoDir: "x", serverPath: "s", gitFn: async () => ({ ok: false, err: "diverged" }) });
  assert.deepEqual(await bad.prepare(), { ok: false, error: "diverged" });
  let spawned;
  let exited = null;
  const u = makeSelfUpdater({
    repoDir: "x",
    serverPath: "s",
    pid: 7,
    gitFn: async () => ({ ok: true, out: "" }),
    spawnFn: (bin, args, opts) => ((spawned = { bin, args, opts }), { unref() {} }),
    exitFn: (c) => (exited = c),
    sleepFn: async () => {},
  });
  assert.deepEqual(await u.prepare(), { ok: true });
  assert.deepEqual(await u.swap(), { ok: true });
  assert.equal(spawned.bin, "powershell.exe");
  assert.equal(spawned.opts.detached, true);
  // 반환 시점에 이미 종료가 호출돼 있어야 게이트가 종료 전에 풀리지 않는다
  assert.equal(exited, 0);
});
