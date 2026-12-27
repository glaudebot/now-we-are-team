// node --test host/dispatcher
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRemote, maskLogLine } from "./remote.mjs";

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
