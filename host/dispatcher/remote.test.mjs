// node --test host/dispatcher
import { EventEmitter } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRemote, fetchMemoAiHealth, makeStartRunner, maskLogLine, summarizeStartOutput } from "./remote.mjs";

function setup({ pending = [], failPost = false, prepare, swap } = {}) {
  const posts = [];
  const calls = [];
  const queue = [...pending];
  const fetchFn = async (_url, init) => {
    if (failPost) return { ok: false, status: 503, json: async () => ({}) };
    const body = JSON.parse(init.body);
    posts.push(body);
    // ack 가 오면 서버처럼 pending 을 비운다
    if (body.ack_command_result) {
      const i = queue.findIndex((c) => c.id === body.ack_command_result.id);
      if (i >= 0) queue.splice(i, 1);
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, pending_command: queue[0] ?? null }) };
  };
  const remote = createRemote({
    roomApiBase: "http://127.0.0.1:3100",
    agentKey: "k".repeat(32),
    fetchFn,
    getStatus: () => ({ state: "idle", current_job: null, queue_length: 2, reported: {} }),
    controls: {
      pause: () => calls.push("pause"),
      resume: () => calls.push("resume"),
      cancelJob: () => (calls.push("cancel"), { ok: true, message: "중단" }),
      clearQueue: () => (calls.push("clear"), 2),
      reloadRoom: () => (calls.push("reload"), { triggered: true }),
      acquireSwapGate: async () => (calls.push("gate"), () => calls.push("release")),
      selfUpdater: {
        prepare: prepare ?? (async () => (calls.push("prepare"), { ok: true })),
        swap: swap ?? (async () => (calls.push("swap"), { ok: true })),
      },
    },
  });
  return { remote, posts, calls, queue };
}

const cmd = (id, action) => ({ id, action, issued_at: "t" });

test("상태를 올리고 일반 명령은 실행 뒤 ack 한다", async () => {
  const { remote, posts, calls } = setup({ pending: [cmd("c1", "pause")] });
  await remote.tick();
  assert.deepEqual(calls, ["pause"]);
  assert.equal(posts[0].queue_length, 2);
  const ack = posts.find((p) => p.ack_command_result)?.ack_command_result;
  assert.equal(ack.id, "c1");
  assert.equal(ack.ok, true);
});

test("같은 명령 id 는 ack 전에 다시 받아도 한 번만 실행한다", async () => {
  const { remote, calls } = setup({ pending: [cmd("c1", "clear_queue")] });
  await remote.handle(cmd("c1", "clear_queue"));
  await remote.handle(cmd("c1", "clear_queue"));
  assert.deepEqual(calls, ["clear"]);
});

test("restart: 게이트 → ack 먼저 → swap (update_restart 는 prepare 가 먼저)", async () => {
  const { remote, posts, calls } = setup({ pending: [cmd("c2", "update_restart")] });
  await remote.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls, ["gate", "prepare", "swap"]);
  const ackIdx = posts.findIndex((p) => p.ack_command_result?.id === "c2");
  assert.ok(ackIdx >= 0, "swap 전에 ack 를 올렸어야 해요");
  assert.equal(posts[ackIdx].ack_command_result.ok, true);
});

test("restart: ack 를 못 올리면 재시작하지 않는다 (재시작 루프 방지)", async () => {
  const { remote, calls } = setup({ failPost: true });
  await remote.handle(cmd("c3", "restart"));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls, ["gate", "release"]);
});

test("update_restart: pull 이 실패하면 실패 ack 만 올리고 swap 하지 않는다", async () => {
  const { remote, posts, calls } = setup({ prepare: async () => ({ ok: false, error: "conflict" }) });
  await remote.handle(cmd("c4", "update_restart"));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls, ["gate", "release"]);
  const ack = posts.find((p) => p.ack_command_result)?.ack_command_result;
  assert.equal(ack.ok, false);
  assert.match(ack.message, /conflict/);
});

test("알 수 없는 명령은 무시하고, 방 서버 오류는 던지지 않는다", async () => {
  const a = setup();
  await a.remote.handle(cmd("x", "format_disk"));
  assert.deepEqual(a.calls, []);
  const b = setup({ failPost: true });
  await b.remote.tick();
});

test("로그 줄의 시크릿을 가린다", () => {
  assert.equal(maskLogLine("x Bearer abcdefghijkl"), "x Bearer ***");
  assert.equal(maskLogLine("AGENT_KEY_CLAUDE=abc123"), "AGENT_KEY_CLAUDE=***");
});

test("모드 설정을 받으면 넘기고, 바뀌었을 때만 바로 다시 보고한다", async () => {
  for (const changed of [true, false]) {
    const got = [];
    let posts = 0;
    const remote = createRemote({
      roomApiBase: "http://x",
      agentKey: "k",
      fetchFn: async () => (posts++, { ok: true, json: async () => ({ pending_command: null, modes: { claude: {} } }) }),
      getStatus: () => ({ state: "idle" }),
      onModes: (m) => (got.push(m), changed),
      controls: {},
    });
    await remote.tick();
    assert.deepEqual(got, [{ claude: {} }]);
    assert.equal(posts, changed ? 2 : 1);
  }
});

test("fetchMemoAiHealth 및 하트비트 reported 에 memo-ai 상태 병합 (실패해도 하트비트는 계속)", async () => {
  const sha = "a".repeat(40);
  const okRes = await fetchMemoAiHealth({
    url: "http://127.0.0.1:3103/health",
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true, commit: sha.toUpperCase(), pid: 3210 }) }),
  });
  assert.deepEqual(okRes, { memoAiOk: true, memoAiCommit: sha, memoAiPid: 3210 });

  const failRes = await fetchMemoAiHealth({
    url: "http://127.0.0.1:3103/health",
    fetchFn: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.deepEqual(failRes, { memoAiOk: false, memoAiCommit: null, memoAiPid: null });

  const posts = [];
  let healthOk = true;
  const remote = createRemote({
    roomApiBase: "http://127.0.0.1:3100",
    agentKey: "k".repeat(32),
    memoAiHealthUrl: "http://127.0.0.1:3103/health",
    fetchFn: async (url, init) => {
      if (url.endsWith("/health")) {
        if (!healthOk) throw new Error("down");
        return { ok: true, json: async () => ({ ok: true, commit: sha, pid: 3210 }) };
      }
      posts.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, pending_command: null }) };
    },
    getStatus: () => ({ state: "idle", reported: { commit: sha } }),
    controls: {},
  });
  await remote.tick();
  assert.deepEqual(posts[0].reported, { commit: sha, memoAiOk: true, memoAiCommit: sha, memoAiPid: 3210 });

  healthOk = false;
  await remote.tick();
  assert.deepEqual(posts[1].reported, { commit: sha, memoAiOk: false, memoAiCommit: null, memoAiPid: null });
});

test("run_start 명령: 실행 뒤 ack 전송 및 onRunStartComplete 호출", async () => {
  const posts = [];
  const after = [];
  const sha = "b".repeat(40);
  const queue = [cmd("rs1", "run_start")];
  const remote = createRemote({
    roomApiBase: "http://127.0.0.1:3100",
    agentKey: "k".repeat(32),
    memoAiHealthUrl: "http://127.0.0.1:3103/health",
    fetchFn: async (url, init) => {
      if (url.endsWith("/health")) {
        return { ok: true, json: async () => ({ ok: true, commit: sha, pid: 5555 }) };
      }
      const body = JSON.parse(init.body);
      posts.push(body);
      if (body.ack_command_result) queue.length = 0;
      return { ok: true, status: 200, json: async () => ({ ok: true, pending_command: queue[0] ?? null }) };
    },
    getStatus: () => ({ state: "idle", reported: { commit: "a".repeat(40) } }),
    controls: {
      runStart: async () => ({
        ok: true,
        message: `start.ps1 실행 완료 (memo-ai ${sha.slice(0, 7)}, pid 5555)`,
        health: { memoAiOk: true, memoAiCommit: sha, memoAiPid: 5555 },
      }),
      onRunStartComplete: (h) => after.push(h),
    },
  });
  await remote.tick();
  const ackPost = posts.find((p) => p.ack_command_result?.id === "rs1");
  assert.ok(ackPost);
  assert.equal(ackPost.ack_command_result.ok, true);
  assert.equal(ackPost.reported.memoAiCommit, sha);
  assert.deepEqual(after, [{ memoAiOk: true, memoAiCommit: sha, memoAiPid: 5555 }]);
});

test("makeStartRunner: exit 후 close 안 와도(파이프 상속) 멈추지 않고 /health 결과를 돌려준다", async () => {
  const sha = "c".repeat(40);
  let destroyed = 0;
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.pid = 777;
    child.stdout = Object.assign(new EventEmitter(), { destroy: () => (destroyed += 1) });
    child.stderr = Object.assign(new EventEmitter(), { destroy: () => (destroyed += 1) });
    // close 이벤트를 일부러 안 보내고 exit 만 보낸다 (#5135 파이프 상속 상황 모사)
    setTimeout(() => child.emit("exit", 0), 10);
    return child;
  };
  let calls = 0;
  const runner = makeStartRunner({
    scriptPath: "C:\\repo\\host\\start.ps1",
    cwd: "C:\\repo",
    memoAiHealthUrl: "http://127.0.0.1:3103/health",
    exitGraceMs: 20,
    healthRetryDelayMs: 5,
    spawnFn: fakeSpawn,
    fetchFn: async () => {
      calls += 1;
      if (calls === 1) throw new Error("starting");
      return { ok: true, json: async () => ({ ok: true, commit: sha, pid: 8888 }) };
    },
    sleepFn: async () => {},
  });
  const res = await runner();
  assert.equal(res.ok, true);
  assert.match(res.message, /ccccccc.*pid 8888/);
  assert.equal(destroyed, 2);
  assert.equal(calls, 2);
});

test("makeStartRunner: 시간 초과 시 /T 없이 powershell 만 종료하고 오류를 돌려준다", async () => {
  const spawns = [];
  const fakeSpawn = (bin, args) => {
    spawns.push({ bin, args });
    if (bin === "taskkill") return new EventEmitter();
    const child = new EventEmitter();
    child.pid = 999;
    child.kill = () => {};
    child.stdout = Object.assign(new EventEmitter(), { destroy: () => {} });
    child.stderr = Object.assign(new EventEmitter(), { destroy: () => {} });
    return child;
  };
  const runner = makeStartRunner({
    scriptPath: "C:\\repo\\host\\start.ps1",
    cwd: "C:\\repo",
    memoAiHealthUrl: "http://127.0.0.1:3103/health",
    timeoutMs: 30,
    platform: "win32",
    spawnFn: fakeSpawn,
  });
  const res = await runner();
  assert.equal(res.ok, false);
  assert.match(res.message, /시간 초과/);
  const tk = spawns.find((s) => s.bin === "taskkill");
  assert.deepEqual(tk?.args, ["/pid", "999", "/F"]);
});

test("summarizeStartOutput: PowerShell throw·cmdlet 오류에서 실제 오류 문장을 고른다", () => {
  const enThrow = [
    "방 서버가 60초 안에 뜨지 않았어요. 로그: C:\\repo\\host\\logs\\room.log",
    "At C:\\repo\\host\\start.ps1:49 char:5",
    '+     throw "방 서버가 60초 안에 뜨지 않았어요. 로그: $Log"',
    "+     ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
    "    + CategoryInfo          : OperationStopped: (방 서버가 60초 안에 뜨지...:\\room.log:String) [], RuntimeException",
    "    + FullyQualifiedErrorId : 방 서버가 60초 안에 뜨지 않았어요. 로그: C:\\repo\\host\\logs\\room.log",
  ].join("\r\n");
  assert.equal(
    summarizeStartOutput(enThrow),
    "방 서버가 60초 안에 뜨지 않았어요. 로그: C:\\repo\\host\\logs\\room.log",
  );

  const koThrow = [
    "tailscale funnel 실패. 관리자 PowerShell 에서 실행했는지 확인해 주세요.",
    "위치 C:\\repo\\host\\start.ps1:78 문자:5",
    '+     throw "tailscale funnel 실패."',
    "+     ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
    "    + CategoryInfo          : OperationStopped: (...:String) [], RuntimeException",
    "    + FullyQualifiedErrorId : tailscale funnel 실패. 관리자 PowerShell 에서 실행했는지 확인해 주세",
    "   요.",
  ].join("\r\n");
  assert.equal(
    summarizeStartOutput(koThrow),
    "tailscale funnel 실패. 관리자 PowerShell 에서 실행했는지 확인해 주세요.",
  );

  const cmdletErr = [
    "Copy-Item : Access to the path 'C:\\dev\\nwat-room\\.env.local' is denied.",
    "At C:\\repo\\host\\start.ps1:27 char:7",
    "+       Copy-Item $HostEnv $RoomEnv -Force",
    "+       ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
    "    + CategoryInfo          : PermissionDenied: (FileInfo) [Copy-Item], UnauthorizedAccessException",
    "    + FullyQualifiedErrorId : CopyFileInfoItemUnauthorizedAccessError,Microsoft.PowerShell.Commands.CopyItemCommand",
  ].join("\r\n");
  assert.equal(
    summarizeStartOutput(cmdletErr),
    "Copy-Item : Access to the path 'C:\\dev\\nwat-room\\.env.local' is denied.",
  );

  // stderr 가 비어 있으면 stdout 마지막 줄로 폴백하고 시크릿은 가린다
  assert.equal(summarizeStartOutput("", "진행 중\nAGENT_KEY_CLAUDE=secretvalue123456"), "AGENT_KEY_CLAUDE=***");
});

test("makeStartRunner: start.ps1 이 한국어 throw 로 실패하면 FullyQualifiedErrorId 대신 실제 사유를 돌려준다", async () => {
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.pid = 456;
    child.stdout = Object.assign(new EventEmitter(), { destroy: () => {} });
    child.stderr = Object.assign(new EventEmitter(), { destroy: () => {} });
    setTimeout(() => {
      child.stdout.emit("data", Buffer.from("최근 로그 마지막 줄\r\n", "utf8"));
      child.stderr.emit(
        "data",
        Buffer.from(
          [
            "방 서버가 60초 안에 뜨지 않았어요. 로그: C:\\repo\\host\\logs\\room.log",
            "At C:\\repo\\host\\start.ps1:49 char:5",
            '+     throw "방 서버가 60초 안에 뜨지 않았어요. 로그: $Log"',
            "+     ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
            "    + CategoryInfo          : OperationStopped: (...:String) [], RuntimeException",
            "    + FullyQualifiedErrorId : 방 서버가 60초 안에 뜨지 않았어요. 로그: C:\\repo\\host\\logs\\room.log",
          ].join("\r\n"),
          "utf8",
        ),
      );
      child.emit("close", 1);
    }, 5);
    return child;
  };
  const runner = makeStartRunner({
    scriptPath: "C:\\repo\\host\\start.ps1",
    cwd: "C:\\repo",
    memoAiHealthUrl: "http://127.0.0.1:3103/health",
    spawnFn: fakeSpawn,
  });
  const res = await runner();
  assert.equal(res.ok, false);
  assert.equal(res.message, "start.ps1 실행 실패: 방 서버가 60초 안에 뜨지 않았어요. 로그: C:\\repo\\host\\logs\\room.log");
  assert.doesNotMatch(res.message, /FullyQualifiedErrorId/);
});
