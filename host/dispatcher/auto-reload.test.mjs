// node --test host/dispatcher
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import {
  DEFAULT_SWAP_TIMEOUT_MS,
  buildTimeoutKillArgs,
  createAutoReloader,
  makePowerShellReloader,
  makeReloadFailNotifier,
  parseLsRemoteSha,
} from "./auto-reload.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

function listen(server) {
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${server.address().port}`)));
}

test("parseLsRemoteSha: 정상·빈 출력 처리", () => {
  assert.equal(parseLsRemoteSha(`${SHA_B.toUpperCase()}\trefs/heads/main\n`), SHA_B);
  assert.equal(parseLsRemoteSha(""), null);
  assert.equal(parseLsRemoteSha("not-a-sha"), null);
});

test("createAutoReloader: 최신 커밋이면 건너뛴다", async () => {
  let prepared = false;
  let swapped = false;
  const fails = [];
  const reloader = createAutoReloader({
    getLocalSha: async () => SHA_A,
    getRemoteSha: async () => SHA_A,
    prepare: async () => ((prepared = true), { ok: true }),
    swap: async () => ((swapped = true), { ok: true }),
    onFail: async (f) => fails.push(f),
  });
  const res = await reloader.checkOnce();
  assert.equal(res.status, "up_to_date");
  assert.equal(prepared, false);
  assert.equal(swapped, false);
  assert.deepEqual(fails, []);
});

test("createAutoReloader: 새 커밋이면 prepare -> gate -> swap 순서로 반영하고 실패 알림은 보내지 않는다", async () => {
  const order = [];
  const fails = [];
  const reloader = createAutoReloader({
    getLocalSha: async () => SHA_A,
    getRemoteSha: async () => SHA_B,
    prepare: async (sha) => {
      order.push(`prepare:${sha.slice(0, 7)}`);
      return { ok: true };
    },
    acquireSwapGate: async () => {
      order.push("gate:acquire");
      return () => order.push("gate:release");
    },
    swap: async (sha) => {
      order.push(`swap:${sha.slice(0, 7)}`);
      return { ok: true };
    },
    onFail: async (f) => fails.push(f),
  });
  const res = await reloader.checkOnce();
  assert.equal(res.status, "reloaded");
  assert.deepEqual(order, [
    `prepare:${SHA_B.slice(0, 7)}`,
    "gate:acquire",
    `swap:${SHA_B.slice(0, 7)}`,
    "gate:release",
  ]);
  assert.deepEqual(fails, []);
});

test("createAutoReloader: prepare 실패 시 swap 을 부르지 않고 같은 커밋 중복 실패를 막으며 새 커밋이 오면 재시도한다", async () => {
  let remote = SHA_B;
  let prepCount = 0;
  let swapCount = 0;
  const fails = [];
  const reloader = createAutoReloader({
    getLocalSha: async () => SHA_A,
    getRemoteSha: async () => remote,
    prepare: async (sha) => {
      prepCount++;
      return sha === SHA_B ? { ok: false, error: "build error" } : { ok: true };
    },
    acquireSwapGate: async () => () => {},
    swap: async () => {
      swapCount++;
      return { ok: true };
    },
    onFail: async (f) => fails.push(f),
  });

  const r1 = await reloader.checkOnce();
  assert.equal(r1.status, "failed");
  assert.equal(r1.phase, "prepare");
  assert.equal(prepCount, 1);
  assert.equal(swapCount, 0);
  assert.equal(fails.length, 1);

  const r2 = await reloader.checkOnce();
  assert.equal(r2.status, "skipped_failed");
  assert.equal(prepCount, 1);
  assert.equal(fails.length, 1);

  remote = SHA_C;
  const r3 = await reloader.checkOnce();
  assert.equal(r3.status, "reloaded");
  assert.equal(prepCount, 2);
  assert.equal(swapCount, 1);
  assert.equal(fails.length, 1);
});

test("createAutoReloader: swap 실패 시 게이트를 풀고 1회 알림 후 같은 커밋은 건너뛴다", async () => {
  let released = false;
  let swapCount = 0;
  const fails = [];
  const reloader = createAutoReloader({
    getLocalSha: async () => SHA_A,
    getRemoteSha: async () => SHA_B,
    prepare: async () => ({ ok: true }),
    acquireSwapGate: async () => () => {
      released = true;
    },
    swap: async () => {
      swapCount++;
      return { ok: false, error: "health check failed" };
    },
    onFail: async (f) => fails.push(f),
  });

  const r1 = await reloader.checkOnce();
  assert.equal(r1.status, "failed");
  assert.equal(r1.phase, "swap");
  assert.equal(released, true);
  assert.equal(fails.length, 1);

  const r2 = await reloader.checkOnce();
  assert.equal(r2.status, "skipped_failed");
  assert.equal(swapCount, 1);
  assert.equal(fails.length, 1);
});

test("createAutoReloader: 일시적 git 조회 실패는 실패 알림을 보내지 않고, 동시 checkOnce 는 busy 를 반환한다", async () => {
  const fails = [];
  const rSkip = createAutoReloader({
    getLocalSha: async () => SHA_A,
    getRemoteSha: async () => null,
    prepare: async () => ({ ok: true }),
    swap: async () => ({ ok: true }),
    onFail: async (f) => fails.push(f),
  });
  assert.equal((await rSkip.checkOnce()).status, "skip");
  assert.deepEqual(fails, []);

  let releasePrep;
  const prepGate = new Promise((r) => (releasePrep = r));
  const rBusy = createAutoReloader({
    getLocalSha: async () => SHA_A,
    getRemoteSha: async () => SHA_B,
    prepare: async () => {
      await prepGate;
      return { ok: true };
    },
    swap: async () => ({ ok: true }),
  });
  const first = rBusy.checkOnce();
  await new Promise((r) => setTimeout(r, 10));
  const second = await rBusy.checkOnce();
  assert.equal(second.status, "busy");
  releasePrep();
  assert.equal((await first).status, "reloaded");
});

test("makeReloadFailNotifier: roomApiBase 우선 전송, 실패 시 vercelApiBase 로 폴백", async () => {
  const received = [];
  const vercel = createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      received.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(b) });
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  const vercelUrl = await listen(vercel);
  try {
    const notify = makeReloadFailNotifier({
      roomApiBase: "http://127.0.0.1:1",
      vercelApiBase: vercelUrl,
      agentKey: "agent-key-123",
      roomId: "19841971-052b-4a4b-bd8a-66f8a5a47032",
    });
    const out = await notify({
      phase: "prepare",
      currentSha: SHA_A,
      targetSha: SHA_B,
      error: "npm run build 실패",
    });
    assert.equal(out.ok, true);
    assert.equal(out.base, vercelUrl);
    assert.equal(received.length, 1);
    assert.equal(received[0].url, "/api/messages");
    assert.equal(received[0].auth, "Bearer agent-key-123");
    assert.equal(received[0].body.roomId, "19841971-052b-4a4b-bd8a-66f8a5a47032");
    assert.match(received[0].body.content, /옆 폴더 빌드\(Prepare\)/);
  } finally {
    vercel.close();
  }
});

test("DEFAULT_SWAP_TIMEOUT_MS 는 300초이고 buildTimeoutKillArgs 는 killTree 에 따라 /T 를 결정한다", () => {
  assert.equal(DEFAULT_SWAP_TIMEOUT_MS, 300_000);
  assert.deepEqual(buildTimeoutKillArgs(1234, { killTree: true }), ["/pid", "1234", "/T", "/F"]);
  assert.deepEqual(buildTimeoutKillArgs(1234, { killTree: false }), ["/pid", "1234", "/F"]);
});

test("makePowerShellReloader: 시간 초과 시 Prepare 는 /T 포함, Swap 은 /T 없이 종료하고 exit 만으로 반환한다", async () => {
  const spawns = [];
  const makeMockChild = (pid) => {
    const child = new EventEmitter();
    child.pid = pid;
    const mkStream = () => {
      const s = new EventEmitter();
      s.destroyed = false;
      s.destroy = () => {
        s.destroyed = true;
      };
      return s;
    };
    child.stdout = mkStream();
    child.stderr = mkStream();
    return child;
  };
  const spawnFn = (cmd, args) => {
    if (cmd === "powershell.exe") {
      const child = makeMockChild(spawns.length === 0 ? 4100 : 4200);
      spawns.push({ cmd, args, child });
      return child;
    }
    spawns.push({ cmd, args });
    if (cmd === "taskkill") {
      const targetPid = Number(args[1]);
      const target = spawns.find((s) => s.child?.pid === targetPid)?.child;
      // /T 없이 종료할 때 자식 핸들이 남아 close 가 안 와도 exit 만으로 풀려야 한다
      queueMicrotask(() => target?.emit("exit", 1, null));
    }
    return makeMockChild(9999);
  };

  const reloader = makePowerShellReloader({
    scriptPath: "C:\\dev\\host\\reload.ps1",
    roomDir: "C:\\dev\\nwat-room",
    prepareTimeoutMs: 20,
    swapTimeoutMs: 20,
    spawnFn,
    platform: "win32",
  });

  const prepRes = await reloader.prepare();
  assert.equal(prepRes.ok, false);
  assert.match(prepRes.error, /Prepare 시간 초과/);

  const swapRes = await reloader.swap();
  assert.equal(swapRes.ok, false);
  assert.match(swapRes.error, /Swap 시간 초과/);

  const taskkills = spawns.filter((s) => s.cmd === "taskkill");
  assert.equal(taskkills.length, 2);
  assert.deepEqual(taskkills[0].args, ["/pid", "4100", "/T", "/F"]);
  assert.deepEqual(taskkills[1].args, ["/pid", "4200", "/F"]);
});

test("createAutoReloader.triggerNow: idle 즉시 실행, busy 중 호출 시 1회 재실행, stop 후 무시", async () => {
  let remote = SHA_A;
  let local = SHA_A;
  let checkCount = 0;
  let releasePrep;
  const prepGate = new Promise((r) => (releasePrep = r));
  const reloader = createAutoReloader({
    intervalMs: 0,
    initialDelayMs: 60_000,
    getLocalSha: async () => {
      checkCount++;
      return local;
    },
    getRemoteSha: async () => remote,
    prepare: async () => {
      await prepGate;
      return { ok: true };
    },
    swap: async () => {
      local = remote;
      return { ok: true };
    },
  });

  // idle 상태에서 triggerNow 는 즉시 checkOnce 를 시작한다
  remote = SHA_B;
  const r1 = reloader.triggerNow();
  assert.deepEqual(r1, { triggered: true, queued: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(checkCount, 1);

  // busy 중 추가 triggerNow 는 종료 후 재실행으로 예약된다
  remote = SHA_C;
  const r2 = reloader.triggerNow();
  assert.deepEqual(r2, { triggered: true, queued: true });

  releasePrep();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(checkCount, 2);
  assert.equal(local, SHA_C);

  reloader.stop();
  assert.deepEqual(reloader.triggerNow(), { triggered: false, reason: "stopped" });
});
