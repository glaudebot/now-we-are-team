// 답장 전용 세션 (#5523): 작업 중에 온 질문만 따로 돌고, 나머지는 순서를 지키는지
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LIGHT_TIMEOUT_MS, buildPrompt, createDispatcher, isLightCandidate, makeClaudeRunner, makeRequeueReporter } from "./server.mjs";

const SECRET = "s".repeat(32);
const ROOM = "19841971-052b-4a4b-bd8a-66f8a5a47032";
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function until(cond, what) {
  for (let i = 0; i < 100; i += 1) {
    if (cond()) return;
    await tick();
  }
  assert.fail(`기다렸지만 안 됨: ${what}`);
}

/** runJob 이 finish(seq, result) 를 부를 때까지 끝나지 않는 디스패처 */
async function setup({ canRunLight = async () => true, queueStore } = {}) {
  const started = [];
  const failed = [];
  const requeued = [];
  const done = new Map();
  const d = createDispatcher({
    secret: SECRET,
    agentKey: "k".repeat(32),
    roomApiBase: "http://127.0.0.1:1",
    canRunLight,
    queueStore,
    runJob: (job) => {
      started.push(`${job.light ? "light" : "main"}:${job.seq}`);
      return new Promise((r) => done.set(job.seq, r));
    },
    onFail: async (job) => failed.push(job.seq),
    onRequeue: async (job, mainSeq) => requeued.push([job.seq, mainSeq]),
  });
  await new Promise((r) => d.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${d.server.address().port}`;
  const post = (path, body) =>
    fetch(base + path, { method: "POST", headers: { Authorization: `Bearer ${SECRET}` }, body: JSON.stringify(body) });
  return {
    ...d,
    started,
    failed,
    requeued,
    base,
    post,
    fire: (seq) => post("/fire", { room_id: ROOM, trigger_seq: seq, from: "Glaude" }),
    finish: (seq, result = { code: 0 }) => done.get(seq)(result),
  };
}

test("isLightCandidate: 사용자가 직접 쓴 메시지만", () => {
  const user = { sender_type: "user", content: "이건 뭐야?", metadata: { talk_type: "impl" } };
  assert.equal(isLightCandidate(user), true);
  assert.equal(isLightCandidate({ ...user, metadata: { kind: "approval_decision" } }), false);
  assert.equal(isLightCandidate({ ...user, content: "agy/fix-x 브랜치 리뷰해줘" }), false);
  assert.equal(isLightCandidate({ ...user, sender_type: "agy" }), false);
  assert.equal(isLightCandidate({ ...user, metadata: { mode: "dev" } }), false);
  assert.equal(isLightCandidate({ ...user, metadata: { mode: "chat" } }), true);
  assert.equal(isLightCandidate(null), false); // 조회 실패
});

test("작업 중에 온 질문은 바로 돌고, 후보가 아닌 것은 순서를 기다린다", async () => {
  const t = await setup({ canRunLight: async (job) => job.seq !== 2 });
  try {
    for (const seq of [1, 2, 3, 4]) await t.fire(seq);
    await until(() => t.started.length === 2, "답장 전용 시작");
    assert.deepEqual(t.started, ["main:1", "light:3"]); // 4 는 답장 전용이 하나뿐이라 기다린다
    t.finish(3);
    await until(() => t.started.includes("light:4"), "다음 답장");
    t.finish(1);
    await until(() => t.started.includes("main:2"), "다음 작업");
    assert.equal(t.state().light.seq, 4);
    t.finish(2);
    t.finish(4);
    await until(() => !t.state().running && !t.state().light, "모두 끝");
  } finally {
    t.server.close();
  }
});

test("쉬고 있을 때는 답장 전용을 쓰지 않고, canRunLight 가 없으면 하나씩만 한다", async () => {
  const idle = await setup();
  const off = await setup({ canRunLight: null });
  try {
    await idle.fire(1);
    await off.fire(1);
    await off.fire(2);
    await tick(60);
    assert.deepEqual(idle.started, ["main:1"]);
    assert.deepEqual(off.started, ["main:1"]);
  } finally {
    idle.server.close();
    off.server.close();
  }
});

test("/defer 와 시간 초과는 번호 순서대로 대기열에 돌아가 일반 작업으로 한 번 더 돈다", async () => {
  const t = await setup({ canRunLight: async (job) => job.seq !== 5 });
  try {
    for (const seq of [1, 2, 5]) await t.fire(seq);
    await until(() => t.started.includes("light:2"), "답장 전용 시작");
    assert.equal((await t.post("/defer", { trigger_seq: 1 })).status, 409); // 일반 작업은 못 돌려보낸다
    assert.equal((await t.post("/defer", { trigger_seq: 2 })).status, 202);
    t.finish(2, { code: 1 });
    await until(() => !t.state().light, "답장 전용 끝");
    assert.deepEqual(t.state().queue.map((j) => j.seq), [2, 5]);
    await t.fire(6);
    await until(() => t.started.includes("light:6"), "다음 답장 전용");
    t.finish(6, { code: -1, timedOut: true });
    await until(() => !t.state().light, "시간 초과 처리");
    assert.deepEqual(t.state().queue.map((j) => j.seq), [2, 5, 6]);
    t.finish(1);
    await until(() => t.started.includes("main:2"), "돌아온 작업");
    assert.deepEqual(t.requeued, [[2, 1], [6, 1]]); // 돌려보낼 때마다 한 번씩 알린다
    assert.deepEqual(t.failed, []); // 다시 할 것이라 실패로 알리지 않는다
  } finally {
    t.server.close();
  }
});

test("앞 작업이 먼저 끝났으면 대기 안내 없이 바로 이어서 한다", async () => {
  const t = await setup();
  try {
    await t.fire(1);
    await t.fire(2);
    await until(() => t.started.includes("light:2"), "답장 전용 시작");
    t.finish(1);
    await until(() => !t.state().running, "앞 작업 끝");
    await t.post("/defer", { trigger_seq: 2 });
    t.finish(2);
    await until(() => t.started.includes("main:2"), "이어서 시작");
    assert.deepEqual(t.requeued, []);
  } finally {
    t.server.close();
  }
});

test("대기 안내는 트리거에 답장으로 달지 않는다", async () => {
  let sent;
  const report = makeRequeueReporter({
    roomApiBase: "http://room",
    agentKey: "k",
    fetchFn: async (url, init) => ((sent = { url, body: JSON.parse(init.body) }), { ok: true }),
  });
  await report({ roomId: ROOM, seq: 2 }, 1);
  assert.equal(sent.url, "http://room/api/messages");
  assert.equal("reply_to_seq" in sent.body, false);
  assert.match(sent.body.content, /^#2.*#1 작업이 끝나면/);
});

test("답장 전용이 실패하면 방에 알린다", async () => {
  const t = await setup();
  try {
    await t.fire(1);
    await t.fire(2);
    await until(() => t.started.includes("light:2"), "답장 전용 시작");
    t.finish(2, { code: 1 });
    await until(() => t.failed.length === 1, "실패 알림");
    assert.deepEqual(t.failed, [2]);
  } finally {
    t.server.close();
  }
});

test("교체 게이트: 두 세션이 모두 끝나야 열리고, 반영 중 교체도 답장 전용을 기다린다", async () => {
  const t = await setup();
  try {
    await t.fire(1);
    await t.fire(2);
    await until(() => t.started.includes("light:2"), "답장 전용 시작");
    const opened = [];
    const room = t.acquireSwapGate({ allowDuringDeploy: true }).then((r) => (opened.push("room"), r));
    const self = t.acquireSwapGate().then((r) => (opened.push("self"), r));
    t.allowRoomSwap(1);
    await t.fire(3);
    await tick(60);
    assert.deepEqual(opened, []);
    t.finish(2);
    await until(() => opened.length === 1, "방 서버 교체");
    assert.deepEqual(opened, ["room"]);
    assert.ok(!t.started.includes("light:3")); // 교체 중에는 새로 시작하지 않는다
    t.finish(1);
    await until(() => opened.length === 2, "재시작");
    (await room)();
    (await self)();
    await until(() => t.started.includes("main:3"), "교체 뒤 이어서");
  } finally {
    t.server.close();
  }
});

test("일반 작업이 먼저 끝나면 /health 와 중단은 답장 전용을 가리킨다", async () => {
  const t = await setup();
  try {
    await t.fire(1);
    await t.fire(2);
    await until(() => t.started.includes("light:2"), "답장 전용 시작");
    t.finish(1);
    await until(() => !t.state().running, "일반 작업 끝");
    assert.equal((await (await fetch(`${t.base}/health`)).json()).running, 2);
    assert.match(t.cancelJob().message, /아직 프로세스/);
  } finally {
    t.server.close();
  }
});

test("재시작: 끊긴 답장 전용은 대기열 맨 앞에서 다시 한다", async () => {
  const plain = (seq) => ({ room_id: ROOM, trigger_seq: seq, from: "Glaude" });
  let saved = { running: null, light: plain(2), queue: [plain(3)], paused: true };
  const t = await setup({ queueStore: { load: () => saved, save: (s) => (saved = s) } });
  try {
    t.restoreQueue();
    assert.deepEqual(t.state().queue.map((j) => j.seq), [2, 3]);
    assert.equal("light" in saved, false);
  } finally {
    t.server.close();
  }
});

test("makeClaudeRunner: 답장 전용이면 설정·프롬프트를 바꾸고, 세션 ID 를 넘긴다", async () => {
  const code = `let p="";process.stdin.on("data",d=>p+=d).on("end",()=>{const a=process.argv;const id=a[a.indexOf("--session-id")+1];const s=a[a.indexOf("--settings")+1];process.exit(p.includes(id)&&s===(p.includes("LIGHT")?"light.json":"main.json")?(p.includes("LIGHT")?10:11):1)})`;
  const skips = [];
  const run = makeClaudeRunner({
    bin: "node",
    // Windows 는 shell:true 라 따옴표가 깨지지 않게 base64 로 넘긴다
    args: ["-e", `eval(Buffer.from('${Buffer.from(code).toString("base64")}','base64').toString())`, "--", "--settings", "main.json"].map((a) =>
      process.platform === "win32" && a.includes("(") ? `"${a}"` : a,
    ),
    cwd: process.cwd(),
    timeoutMs: 10_000,
    template: "{{SESSION_ID}}",
    proxyBase: "x",
    childEnv: process.env,
    light: { settingsPath: "light.json", template: "LIGHT", timeoutMs: 10_000 },
    prefetch: async (_job, { skipFetch }) => (skips.push(skipFetch), ""),
  });
  assert.equal((await run({ roomId: ROOM, seq: 1, from: "" })).code, 11);
  assert.equal((await run({ roomId: ROOM, seq: 2, from: "", light: true })).code, 10);
  assert.deepEqual(skips, [false, true]); // 답장 전용만 git fetch 를 건너뛴다
});

test("답장 전용 제한 시간: 빌드·교체 여유 2분을 더해도 반영 확인 대기 5분을 넘지 않는다", () => {
  assert.ok(LIGHT_TIMEOUT_MS + 2 * 60_000 <= 5 * 60_000);
});

test("답장 전용 프롬프트·설정: 치환이 남지 않고 쓰기 도구를 막는다", () => {
  const read = (f) => readFileSync(new URL(f, import.meta.url), "utf8");
  const p = buildPrompt(`${read("prompt-light.md")}\n${read("prompt.md")}`, { roomId: ROOM, seq: 9, from: "", besideSeq: 7, sessionId: "sid" }, "http://127.0.0.1:3101/room", "C:\\dev\\claude");
  assert.doesNotMatch(p, /\{\{/);
  assert.match(p, /http:\/\/127\.0\.0\.1:3101\/defer/);
  assert.match(p, /#7 작업/);
  const { deny } = JSON.parse(read("claude-settings-light.json")).permissions;
  for (const rule of ["Edit", "Write", "PowerShell", "Bash(git push:*)", "Bash(git -C * commit *)"]) assert.ok(deny.includes(rule), rule);
});
