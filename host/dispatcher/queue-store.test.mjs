// node --test host/dispatcher
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDispatcher, makeInterruptedReporter } from "./server.mjs";
import { makeQueueStore } from "./queue-store.mjs";

const SECRET = "s".repeat(32);
const ROOM = "19841971-052b-4a4b-bd8a-66f8a5a47032";
const tick = () => new Promise((r) => setTimeout(r, 30));

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "nwat-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "queue.json");
  return { file, store: makeQueueStore({ file }) };
}

function make(store, over = {}) {
  return createDispatcher({ secret: SECRET, agentKey: "k", roomApiBase: "http://127.0.0.1:1", queueStore: store, runJob: async () => ({ code: 0 }), ...over });
}

async function fire(server, ...seqs) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  for (const seq of seqs) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/fire`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ room_id: ROOM, trigger_seq: seq, from: "Glaude" }),
    });
    assert.equal(res.status, 202);
  }
}

test("재시작: 대기 중이던 호출은 순서대로 이어서 하고, 실행 중이던 것은 알리기만 한다", async (t) => {
  const { store } = tempStore(t);
  const first = make(store, { runJob: () => new Promise(() => {}) }); // 1번이 도는 중에 꺼진 상황
  t.after(() => first.server.close());
  await fire(first.server, 1, 2, 3);

  const ran = [];
  const interrupted = [];
  const second = make(store, {
    runJob: async (j) => (ran.push([j.seq, j.roomId, j.from]), { code: 0 }),
    onInterrupted: async (j) => interrupted.push(j.seq),
  });
  second.restoreQueue();
  await tick();
  assert.deepEqual(ran, [[2, ROOM, "Glaude"], [3, ROOM, "Glaude"]]);
  assert.deepEqual(interrupted, [1]);
  assert.deepEqual(store.load(), { running: null, queue: [], paused: false });
});

test("재시작: 일시정지와 큐 비우기도 유지된다", async (t) => {
  const { store } = tempStore(t);
  const first = make(store);
  t.after(() => first.server.close());
  first.setPaused(true);
  await fire(first.server, 5, 6);

  const ran = [];
  const second = make(store, { runJob: async (j) => (ran.push(j.seq), { code: 0 }) });
  second.restoreQueue();
  await tick();
  assert.deepEqual(ran, []);
  assert.equal(second.state().queue.length, 2);
  second.clearQueue();
  assert.deepEqual(store.load(), { running: null, queue: [], paused: true });
});

test("대기열 파일이 없거나 깨졌거나 형식이 틀려도 빈 대기열로 뜬다", (t) => {
  const { file, store } = tempStore(t);
  assert.equal(store.load(), null);
  for (const text of ["{잘린", "null", '{"queue":"x"}', '{"queue":[{"room_id":"x","trigger_seq":1}],"running":{}}']) {
    writeFileSync(file, text);
    const d = make(store);
    d.restoreQueue();
    assert.equal(d.state().queue.length, 0);
    assert.equal(d.state().running, null);
  }
});

test("저장에 실패해도 던지지 않는다", (t) => {
  const { file } = tempStore(t);
  const logs = [];
  makeQueueStore({ file: join(file, "없는 폴더", "q.json"), log: (m) => logs.push(m) }).save({ queue: [] });
  assert.match(logs[0], /대기열 저장 실패/);
});

test("makeInterruptedReporter: 트리거에 답장으로 달지 않는다", async () => {
  let body;
  const report = makeInterruptedReporter({
    roomApiBase: "http://x",
    agentKey: "k",
    fetchFn: async (_url, init) => ((body = JSON.parse(init.body)), { ok: true }),
  });
  await report({ roomId: ROOM, seq: 9 });
  assert.equal(body.roomId, ROOM);
  assert.equal("reply_to_seq" in body, false);
  assert.match(body.content, /#9/);
});
