import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callPc, isPcUrl, loadPc, pairPc, planPc } from "./pc.mjs";
import { Refused } from "./request.mjs";
import { createVoice, PC_CONFIRM_MS } from "./voice.mjs";

const none = new AbortController().signal;
const TARGET = { url: "https://pc.tail.ts.net:8446", id: "d1", token: "secret" };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const READ_PC = { action: "pc", kind: "none", reason: "" };
const step = (type, value = 0) => ({ type, value });

/** 데스크톱을 흉내 낸다. 보낸 액션은 sent 에 남는다. */
function desktop(action = () => json({ name: "PC" })) {
  const sent = [];
  const fetchFn = async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer secret");
    assert.equal(options.redirect, "error");
    const path = url.slice(TARGET.url.length);
    if (path === "/status") return json({ name: "PC", volume: 50, muted: false });
    if (path === "/apps") return json({ apps: [{ id: "a1", name: "메모장" }, { id: "a2", name: "Google Chrome" }] });
    if (path === "/folders") return json({ folders: [{ id: "f1", name: "다운로드" }] });
    assert.equal(path, "/action");
    sent.push(JSON.parse(options.body));
    return action();
  };
  return { sent, fetchFn };
}

function setup(steps, { reason = "", action, read = READ_PC, wake = async () => {} } = {}) {
  const pc = desktop(action);
  const inputs = [];
  let t = 1_000_000_000_000;
  const answers = [read, { steps, reason }];
  const voice = createVoice({
    run: async (_, input) => (inputs.push(input), answers.shift()),
    call: () => assert.fail("방 앱을 부르지 않는다"),
    pc: (text, o) => planPc(text, { ...o, load: async () => TARGET, fetchFn: pc.fetchFn }),
    wake,
    now: () => t,
  });
  return { voice, inputs, sent: pc.sent, later: (ms) => (t += ms), ask: (signal = none) => voice.ask({ id: "request-1", text: "말" }, signal) };
}

test("주소는 tailnet 의 리모컨 포트만", () => {
  assert.ok(isPcUrl("https://desktop-fig0egd.tail40ea22.ts.net:8446"));
  for (const bad of [null, "http://pc.ts.net:8446", "https://pc.ts.net", "https://evil.example:8446", "https://evil.example/.ts.net:8446", "https://a@b.ts.net:8446"]) assert.equal(isPcUrl(bad), false);
});

test("바로 하는 것: 이름만 모델에 보내고, 번호를 데스크톱의 id 로 바꿔 한 번만 보낸다", async () => {
  const s = setup([step("pause"), step("volume_set", 30), step("launch", 2), step("folder", 1), step("seek", -10)]);
  const [a, b] = await Promise.all([s.ask(), s.ask()]);
  assert.equal(a, b);
  assert.deepEqual(a, { status: "done", message: "데스크톱에서 실행했어요.\n멈춤 → 볼륨 30% → Google Chrome 열기 → 다운로드 열기 → 10초 뒤로", token: null });
  assert.deepEqual(s.sent, [{ type: "macro", steps: [{ type: "pause" }, { type: "volume_set", value: 30 }, { type: "launch", app: "a2" }, { type: "folder", app: "f1" }, { type: "seek", value: -10 }] }]);
  assert.deepEqual(s.inputs[1], { text: "말", volume: 50, muted: false, apps: ["1. 메모장", "2. Google Chrome"], folders: ["1. 다운로드"], buttons: [] });
});

test("잠금은 바로, 절전·재시작·끄기는 눌러야 한다", async () => {
  const lock = setup([step("lock")]);
  assert.equal((await lock.ask()).status, "done");
  assert.deepEqual(lock.sent, [{ type: "lock" }]);
  for (const type of ["sleep", "restart", "shutdown"]) {
    const s = setup([step("pause"), step(type)]);
    const a = await s.ask();
    assert.equal(a.status, "confirm");
    assert.equal(s.sent.length, 0);
    const [x, y] = await Promise.all([s.voice.act(a.token), s.voice.act(a.token)]);
    assert.equal(x, y);
    assert.equal(x.status, "done");
    assert.deepEqual(s.sent, [{ type: "macro", steps: [{ type: "pause" }, { type }] }]);
  }
});

test("1분이 지나면 눌러도 끄지 않는다", async () => {
  const s = setup([step("shutdown")]);
  const { token } = await s.ask();
  s.later(PC_CONFIRM_MS + 1);
  assert.match((await s.voice.act(token)).message, /1분이 지나서/);
  assert.equal(s.sent.length, 0);
});

test("보낸 뒤 끊기면 확인하라고 알리고, 다시 눌러도 두 번 보내지 않는다", async () => {
  const s = setup([step("shutdown")], { action: () => { throw new TypeError("fetch failed"); } });
  const { token } = await s.ask();
  assert.match((await s.voice.act(token)).message, /실행됐는지/);
  await s.voice.act(token);
  assert.equal(s.sent.length, 1);
});

test("못 하는 말은 이유만, 이상한 답은 버린다", async () => {
  const s = setup([], { reason: "영상은 찾아서 틀 수 없어요." });
  assert.deepEqual(await s.ask(), { status: "info", message: "영상은 찾아서 틀 수 없어요.", token: null });
  for (const bad of [[step("launch", 3)], [step("shutdown"), step("play")], [step("button", 1)], [step("format")]]) {
    const x = setup(bad);
    await assert.rejects(x.ask());
    assert.equal(x.sent.length, 0);
  }
});

test("앱이 연결을 끊었으면 실행하지 않는다", async () => {
  const gone = new AbortController();
  const sent = [];
  const voice = createVoice({
    run: async () => READ_PC,
    pc: async () => (gone.abort(), { summary: "멈춤", needsConfirm: false, send: async () => sent.push(1) }),
  });
  await assert.rejects(voice.ask({ id: "request-1", text: "말" }, gone.signal));
  assert.equal(sent.length, 0);
});

test("켜기는 등록 없이 정해진 PC 에 신호만 보낸다", async () => {
  const targets = [];
  const read = { ...READ_PC, action: "pc_on" };
  const s = setup([], { read, wake: async (x) => targets.push(x) });
  assert.match((await s.ask()).message, /신호를 보냈어요/);
  assert.equal(targets.length, 1);
  assert.ok(targets[0].mac);
  const failed = setup([], { read, wake: async () => { throw new Error("x"); } });
  assert.equal((await failed.ask()).status, "info");
});

test("데스크톱의 실패 이유", async () => {
  const why = async (fetchFn, options) => {
    const e = await callPc(TARGET, "/status", { ...options, fetchFn }).then(() => assert.fail(), (x) => x);
    assert.ok(e instanceof Refused);
    return e.message;
  };
  assert.match(await why(async () => { throw new TypeError("fetch failed"); }), /꺼져 있거나/);
  assert.match(await why(async () => json({ error: "등록되지 않은 폰" }, 401)), /노트북이 등록돼/);
  assert.match(await why(async () => new Response("", { status: 502 })), /로그인했는지/);
  assert.equal(await why(async () => json({ error: "소리 장치가 없어요.", step: 2 }, 409)), "2번째에서 멈췄어요. 소리 장치가 없어요.");
  assert.match(await why(async () => new Response("<html>")), /이해할 수 없는/);
  assert.match((await planPc("말", { run: () => assert.fail(), signal: none, load: async () => null })).reason, /등록돼 있지 않아요/);
  assert.match((await planPc("가".repeat(301), { run: () => assert.fail(), signal: none })).reason, /너무 길어요/);
});

test("등록: 열쇠를 파일에만 두고, 다시 등록해도 같은 기기다", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pc-test-"));
  try {
    const file = join(dir, "sub", "pc.json");
    assert.equal(await loadPc(file), null);
    const bodies = [];
    const fetchFn = async (url, { body, headers }) => {
      assert.equal(url, `${TARGET.url}/pair`);
      assert.equal(headers.Authorization, undefined);
      bodies.push(JSON.parse(body));
      return json({ token: `t${bodies.length}`, name: "PC" });
    };
    assert.equal(await pairPc(TARGET.url, "123456", { file, fetchFn }), "PC");
    await pairPc(TARGET.url, "654321", { file, fetchFn });
    assert.equal(bodies[0].code, "123456");
    assert.equal(bodies[0].id, bodies[1].id);
    assert.equal((await loadPc(file)).token, "t2");
    assert.ok(!(await readFile(file, "utf8")).includes("654321"));
    await assert.rejects(pairPc("https://evil.example:8446", "123456", { file, fetchFn }), Refused);
    // 읽을 때 버려질 열쇠는 저장하지 않고, 쓰던 등록을 남긴다.
    for (const token of ["", "a b", "a\nb", 1, null]) {
      await assert.rejects(pairPc(TARGET.url, "123456", { file, fetchFn: async () => json({ token, name: "PC" }) }), /이해할 수 없는/);
    }
    // 등록하는 중의 거절에는 "등록 명령을 실행해 주세요"라고 하지 않는다.
    await assert.rejects(pairPc(TARGET.url, "123456", { file, fetchFn: async () => json({ error: "x" }, 401) }), /등록을 받아 주지 않았어요/);
    assert.equal((await loadPc(file)).token, "t2");
  } finally {
    await rm(dir, { recursive: true });
  }
});
