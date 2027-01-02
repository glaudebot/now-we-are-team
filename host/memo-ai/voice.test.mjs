import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoAi } from "./server.mjs";
import { callRoom, CHANGE, createVoice, describe, KEEP_MS, parseVoice, toAdd, toChange } from "./voice.mjs";

const AT = "2027-01-01T17:30";
const TODAY = "2027-01-01";
const NOW = Date.parse(`${AT}:00+09:00`);
const none = new AbortController().signal;
const EMPTY = { title: "", date: "", endDate: "", time: "", endTime: "", repeat: "", days: [], reason: "" };
const read = (action, kind, more) => ({ ...EMPTY, action, kind, ...more });
const pick = (op, n, more) => ({ ...EMPTY, op, n, ...more });
const MEETING = { title: "회의", start: "2027-01-04", end: "2027-01-04", startTime: "15:00", endTime: "16:30", repeat: "NONE" };
const ALARM = { time: "07:10", label: "", date: null, days: [1, 2, 3, 4, 5], enabled: true, skipDate: null };

/** 모델과 방 앱을 흉내 낸다. 쓰기는 calls 에 남는다. */
function setup({ answers, events = [], todos = [], alarms = [], devices = [{}], revision = 3, replaced = 0, requestStatus = "pending" }) {
  const calls = [];
  const inputs = [];
  let t = NOW;
  const room = { revision, fail: null };
  const call = async (method, kind, { id, query, body } = {}) => {
    if (method !== "GET") {
      if (room.fail) throw room.fail;
      calls.push({ method, kind, id, body });
      if (kind === "message") return { seq: 1, routed_to: room.routed ?? (body.to ? [body.to] : []), is_paused: room.paused ?? false };
      if (kind === "request") return { request: { status: requestStatus }, replaced };
      const item = { id: body?.id, data: { days: [], date: TODAY, enabled: true, ...body }, revision: 1, deletedAt: null };
      if (method === "POST") (kind === "todo" ? todos : alarms).push({ ...item });
      return { [kind]: item };
    }
    if (kind === "event") return id ? { event: { ...events.find((e) => e.eventId === id).original, revision: room.revision, deletedAt: null } } : { occurrences: events, query };
    return kind === "todo" ? { todos } : { alarms, devices };
  };
  const run = async (task, input) => {
    inputs.push(input);
    return answers.shift();
  };
  return { calls, inputs, room, voice: createVoice({ run, call, now: () => t }), later: (ms) => (t += ms) };
}
const ask = (s, text = "말", id = "request-1") => s.voice.ask({ id, text }, none);
const occurrence = (v, more = {}) => ({ eventId: "e1", due: v.start, original: v, ...v, ...more });

test("요청 확인", () => {
  assert.deepEqual(parseVoice({ id: "abcdefgh", text: " 네 ", x: 1 }), { id: "abcdefgh", text: "네" });
  for (const bad of [null, {}, { id: "a", text: "네" }, { id: "../../../x", text: "네" }, { id: "abcdefgh", text: " " }, { id: "abcdefgh", text: "가".repeat(1001) }]) {
    assert.equal(parseVoice(bad), null);
  }
});

test("읽기 쉬운 한 줄", () => {
  assert.equal(describe("event", MEETING, TODAY), "회의 · 1월 4일(월) 오후 3시~오후 4시 30분");
  assert.equal(describe("event", { ...MEETING, end: "2028-01-01", startTime: null, repeat: "WEEKLY" }, TODAY), "회의 · 1월 4일(월)~2028년 1월 1일(토) · 매주");
  assert.equal(describe("alarm", { ...ALARM, label: "출근" }, TODAY), "평일 오전 7시 10분 · 출근");
  assert.equal(describe("alarm", { ...ALARM, days: [0, 1], time: "00:00", enabled: false }, TODAY), "매주 월·일 오전 12시 · 꺼짐");
  assert.equal(describe("todo", { title: "우유", due: "2027-01-02", done: false }, TODAY), "우유 · 1월 2일(토)까지");
});

test("추가할 내용: 빠진 것은 안내하고 이상한 값은 버린다", () => {
  const event = (more) => toAdd(read("add", "event", { title: "회의", date: "2027-01-02", ...more }));
  assert.deepEqual(event({ time: "15:00" }), { title: "회의", start: "2027-01-02", end: "2027-01-02", startTime: "15:00", endTime: null, repeat: "NONE" });
  for (const bad of [{ date: "2027-02-30" }, { time: "25:00" }, { endDate: "2027-01-01" }, { endTime: "15:00" }, { days: [7] }]) assert.equal(event(bad), null);
  assert.match(event({ time: "15:00", endTime: "14:00" }), /시작보다 빨라요/);
  assert.equal(event({ time: "22:00", endDate: "2027-01-03", endTime: "01:00" }).endTime, "01:00");
  assert.match(toAdd(read("add", "todo", { title: "우유", repeat: "WEEKLY" })), /반복할 수 없어요/);
  assert.equal(typeof event({ date: "" }), "string");
  assert.equal(typeof toAdd(read("add", "todo", { title: "우유", time: "15:00" })), "string");
  assert.equal(typeof toAdd(read("add", "alarm")), "string");
  assert.deepEqual(toAdd(read("add", "alarm", { time: "07:00", days: [1, 1] })), { time: "07:00", label: "", days: [1] });
});

test("바꿀 내용", () => {
  const event = (more, value = MEETING, due = value.start) => toChange("event", pick("update", 1, more), { value, due }, AT);
  assert.deepEqual(event({ time: "17:00" }).patch, { startTime: "17:00", endTime: "18:30" });
  assert.deepEqual(event({ date: "2027-01-06" }).patch, { start: "2027-01-06", end: "2027-01-06" });
  // 끝 날짜가 그대로여도 시작을 옮기면 함께 보낸다 (방 앱이 길이를 유지하며 옮기지 않게).
  assert.deepEqual(event({ date: "2027-01-05", endDate: "2027-01-06" }, { ...MEETING, end: "2027-01-06" }).patch, { start: "2027-01-05", end: "2027-01-06" });
  assert.deepEqual(event({ time: "none" }).patch, { startTime: null, endTime: null });
  assert.match(event({ time: "23:30" }), /끝나는 시각/);
  assert.match(event({ time: "15:00" }), /이미/);
  assert.match(event({ date: "2027-01-06" }, { ...MEETING, repeat: "MONTHLY" }), /캘린더 앱/);
  assert.match(event({ date: "2027-01-06" }, { ...MEETING, repeat: "WEEKLY" }, "2027-01-05"), /캘린더 앱/);
  assert.match(event({ repeat: "NONE" }, { ...MEETING, repeat: "WEEKLY" }), /캘린더 앱/);
  for (const bad of [{ date: "none" }, { date: "내일" }, { endDate: "2027-01-01" }, { time: "none", endTime: "10:00" }]) assert.equal(event(bad), null);

  const alarm = (a, value = ALARM, next = "2027-01-04") => toChange("alarm", a, { value, next }, AT);
  assert.deepEqual(alarm(pick("skip", 1)).patch, { skipDate: "2027-01-04" });
  assert.equal(alarm(pick("update", 1, { date: "2027-01-03" })).after.days.length, 0);
  // 지난 한 번 알람을 켜면 다음으로 돌아오는 시각
  const once = { ...ALARM, days: [], date: TODAY, time: "10:30", enabled: false };
  assert.equal(alarm(pick("on", 1), once).after.date, "2027-01-02");
  assert.equal(alarm(pick("skip", 1), once), null);
  assert.equal(toChange("todo", pick("off", 1), { value: {} }, AT), null);
  assert.deepEqual(toChange("todo", pick("update", 1, { date: "none" }), { value: { title: "우유", due: TODAY, done: false } }, AT).patch, { due: null });
});

test("추가: 바로 넣고 취소할 수 있다. 목록은 모델에 보내지 않고, 같은 요청은 한 번만 한다", async () => {
  const s = setup({ answers: [read("add", "todo", { title: "우유 사기" })] });
  const [a, b] = await Promise.all([ask(s), ask(s)]);
  assert.equal(a, b);
  assert.equal(a.status, "added");
  assert.deepEqual(s.inputs, [{ now: "2027-01-01 (금) 17:30", text: "말" }]);
  assert.deepEqual(s.calls, [{ method: "POST", kind: "todo", id: undefined, body: { id: "voice-request-1", title: "우유 사기", due: null } }]);
  const [x, y] = await Promise.all([s.voice.act(a.token), s.voice.act(a.token)]);
  assert.equal(x, y);
  assert.match(x.message, /취소했어요/);
  assert.deepEqual(s.calls.slice(1), [{ method: "DELETE", kind: "todo", id: "voice-request-1", body: undefined }]);
});

test("알람: 연결된 폰이 없으면 알린다", async () => {
  const s = setup({ answers: [read("add", "alarm", { time: "19:00" })], devices: [] });
  assert.match((await ask(s)).message, /알람을 맞췄어요[\s\S]*연결된 폰이 없어서/);
});

test("조회: 모델에 목록을 보내지 않고 읽기만 한다", async () => {
  const s = setup({ answers: [read("list", "event", { date: "2027-01-04", endDate: "2027-01-04" })], events: [occurrence(MEETING)] });
  const a = await ask(s);
  assert.deepEqual(a, { status: "info", message: "1월 4일(월) 일정 1개\n- 회의 · 1월 4일(월) 오후 3시~오후 4시 30분", token: null });
  assert.equal(s.inputs.length, 1);
  assert.equal(s.calls.length, 0);
});

test("수정·삭제: 항목은 그대로 두고 요청만 쌓는다", async () => {
  const s = setup({ answers: [read("change", "event"), pick("delete", 1)], events: [occurrence(MEETING)] });
  const a = await ask(s);
  const before = "회의 · 1월 4일(월) 오후 3시~오후 4시 30분";
  assert.deepEqual(a, { status: "info", message: `회의 일정 삭제 요청을 보냈어요.\n${before}`, token: null });
  assert.deepEqual(s.calls, [{
    method: "POST", kind: "request", id: undefined,
    body: { id: "request-1", kind: "event", op: "delete", itemId: "e1", revision: 3, patch: null, before, after: null, note: "" },
  }]);

  const moved = setup({ answers: [read("change", "event"), pick("update", 1, { time: "17:00" })], events: [occurrence(MEETING)], replaced: 1 });
  assert.match((await ask(moved)).message, /^회의 일정 수정 요청을 보냈어요\.\n전: .*3시.*\n후: .*5시.*\n앞서 보낸 요청은/);
  assert.deepEqual(moved.calls[0].body.patch, { startTime: "17:00", endTime: "18:30" });
});

test("알람 요청: 실행하기 전까지 지금대로라고 알린다", async () => {
  const change = async (op, value) => {
    const s = setup({ answers: [read("change", "alarm"), pick(op, 1)], alarms: [{ id: "a1", revision: 2, data: value, next: { date: "2027-01-04" } }] });
    return { message: (await ask(s)).message, body: s.calls[0].body };
  };
  const skip = await change("skip", ALARM);
  assert.match(skip.message, /^오전 7시 10분 알람 건너뛰기 요청을 보냈어요/);
  assert.equal(skip.body.note, "1월 4일(월) 한 번만 건너뛰어요.\n실행하기 전까지는 그대로 울려요.");
  assert.deepEqual(skip.body.patch, { skipDate: "2027-01-04" });
  assert.equal((await change("on", { ...ALARM, enabled: false })).body.note, "실행하기 전까지는 울리지 않아요.");
});

test("이미 처리한 요청이 다시 오면 보냈다고 하지 않는다", async () => {
  const s = setup({ answers: [read("change", "event"), pick("delete", 1)], events: [occurrence(MEETING)], requestStatus: "done" });
  assert.equal((await ask(s)).message, "이미 처리한 요청이에요.");
});

test("추가 취소: 오래됐으면 거절하고, 실패하면 다시 누를 수 있다", async () => {
  const s = setup({ answers: [read("add", "todo", { title: "우유" })] });
  const a = await ask(s);
  s.room.fail = new Error("끊김");
  await assert.rejects(s.voice.act(a.token));
  s.room.fail = null;
  assert.equal((await s.voice.act(a.token)).status, "done");
  s.later(KEEP_MS + 1);
  assert.throws(() => s.voice.act(a.token), { status: 410 });
  assert.throws(() => s.voice.act(undefined), { status: 410 });
});

test("반복 일정의 날짜는 첫 날짜를 옮긴 만큼 옮긴다", async () => {
  const weekly = { ...MEETING, repeat: "WEEKLY" };
  const s = setup({
    answers: [read("change", "event"), pick("update", 1, { date: "2027-01-05" })],
    events: [occurrence(weekly, { original: { ...weekly, start: "2026-12-07", end: "2026-12-07" } })],
  });
  const a = await ask(s);
  assert.match(a.message, /반복 일정 전체/);
  assert.equal(s.calls[0].body.note, "반복 일정 전체가 바뀌어요.");
  assert.deepEqual(s.calls[0].body.patch, { start: "2026-12-08", end: "2026-12-08" });
});

test("이미 시작한 반복은 원래 회차가 남는 날짜 옮기기를 하지 않는다", async () => {
  const move = async (repeat, date, start) => {
    const value = { ...MEETING, repeat };
    const s = setup({ answers: [read("change", "event"), pick("update", 1, { date })], events: [occurrence(value, { original: { ...value, start, end: start } })] });
    await ask(s);
    return s.calls.length ? "sent" : "info";
  };
  assert.equal(await move("DAILY", "2027-01-05", "2026-12-07"), "info");
  assert.equal(await move("WEEKLY", "2027-01-11", "2026-12-07"), "info");
  assert.equal(await move("WEEKLY", "2027-01-10", "2026-12-07"), "sent");
  // 아직 시작하지 않았으면 첫 날짜를 옮기는 것이라 괜찮다.
  assert.equal(await move("DAILY", "2027-01-05", "2027-01-04"), "sent");
  assert.equal(await move("WEEKLY", "2027-01-11", "2027-01-04"), "sent");
});

test("고르는 사이 일정이 바뀌었으면 요청을 쌓지 않는다", async () => {
  const s = setup({ answers: [read("change", "event"), pick("delete", 1)], events: [occurrence(MEETING, { original: { ...MEETING, start: "2027-01-06", end: "2027-01-06" } })] });
  const a = await ask(s);
  assert.match(a.message, /그 사이/);
  assert.equal(s.calls.length, 0);
});

test("추가 취소: 그 사이 고쳤으면 지우지 않고, 이미 지웠으면 취소된 것으로 본다", async () => {
  const todos = [];
  const s = setup({ answers: [read("add", "todo", { title: "우유" }), read("add", "todo", { title: "빵" })], todos });
  const a = await ask(s);
  todos[0].revision = 2;
  assert.match((await s.voice.act(a.token)).message, /그 사이/);
  const b = await ask(s, "말", "request-2");
  todos.pop();
  assert.match((await s.voice.act(b.token)).message, /취소했어요/);
  assert.ok(s.calls.every((c) => c.method === "POST"));
});

test("모르는 답이나 없는 번호면 아무것도 하지 않는다", async () => {
  for (const answers of [[undefined], [read("add", "memo")], [read("drop", "event")], [read("change", "event"), pick("delete", 2)], [read("change", "event"), pick("delete", 0)]]) {
    const s = setup({ answers, events: [occurrence(MEETING)] });
    await assert.rejects(ask(s));
    assert.equal(s.calls.length, 0);
  }
  const s = setup({ answers: [read("none", "none", { reason: "오전인지 오후인지\n말해 주세요." })] });
  assert.deepEqual(await ask(s), { status: "info", message: "오전인지 오후인지 말해 주세요.", token: null });
});

test("채팅방: 말한 내용을 보내고, 부르지 못했으면 알린다", async () => {
  const send = (more) => read("send", "none", { to: "none", message: "", ...more });
  const s = setup({ answers: [send({ to: "claude", message: "배포 끝났어?" }), send({ message: "우유\n메모" }), send({ to: "agy", message: "안녕" })] });
  const [a, same] = await Promise.all([ask(s), ask(s)]);
  assert.equal(a, same);
  assert.deepEqual(a, { status: "done", message: "채팅방에 보냈어요.\n클로드에게: 배포 끝났어?", token: null });
  assert.equal((await ask(s, "말", "request-2")).message, "채팅방에 보냈어요.\n우유 메모");
  assert.deepEqual(s.calls.map((c) => c.body), [
    { id: "request-1", text: "배포 끝났어?", to: "claude" },
    { id: "request-2", text: "우유 메모", to: null },
  ]);
  s.room.routed = [];
  assert.match((await ask(s, "말", "request-3")).message, /꺼져 있어서 아기를 부르지는 못했어요/);

  const bad = setup({ answers: [send({ to: "gemini", message: "안녕" }), send({ message: " " })] });
  await assert.rejects(ask(bad));
  assert.match((await ask(bad, "말", "request-2")).message, /무엇을 보낼지/);
  assert.equal(bad.calls.length, 0);
});

test("앱이 연결을 끊었으면 넣지 않는다", async () => {
  const s = setup({ answers: [read("add", "todo", { title: "우유" })] });
  const gone = new AbortController();
  const asked = s.voice.ask({ id: "request-1", text: "말" }, gone.signal);
  gone.abort();
  await assert.rejects(asked);
  assert.equal(s.calls.length, 0);
});

test("방 앱: 정해진 경로만 부르고, 거절 이유 말고는 담지 않는다", async () => {
  const urls = [];
  const ok = async (url) => (urls.push(url), Response.json({}));
  await callRoom("DELETE", "event", { id: "../../rooms" }, ok);
  assert.deepEqual(urls, ["http://127.0.0.1:3101/room/api/calendar/events/..%2F..%2Frooms"]);
  await assert.rejects(callRoom("GET", "todo", {}, async () => Response.json({ error: "비밀" }, { status: 500 })), { status: 502, message: "room_failed" });
  await assert.rejects(callRoom("GET", "todo", {}, async () => { throw new Error("비밀"); }), { status: 502, message: "room_unreachable" });
});

test("서버: 주인만 쓰고, 말과 내용은 로그에 없다", async () => {
  const logs = [];
  const server = createMemoAi({
    getOwner: async () => "me@example.com",
    log: (l) => logs.push(l),
    run: async (task) => (task === CHANGE ? pick("done", 1) : read("change", "todo")),
    callRoom: async (method) => {
      if (method === "GET") return { todos: [{ id: "t1", revision: 1, data: { title: "비밀우유", due: null, done: false } }] };
      return { request: { status: "pending" }, replaced: 0 };
    },
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const post = async (path, body, login = "me@example.com") => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", "Tailscale-User-Login": login }, body: JSON.stringify(body),
    });
    return { status: res.status, ...(await res.json()), code: res.status };
  };
  try {
    const body = { id: "request-1", text: "비밀우유 샀어" };
    assert.equal((await post("/voice", body, "you@example.com")).code, 403);
    assert.equal((await post("/voice/act", { token: "x" }, "you@example.com")).code, 403);
    assert.equal((await post("/voice", { text: "x" })).code, 400);
    const a = await post("/voice", body);
    assert.equal(a.status, "info");
    assert.match(a.message, /완료 요청을 보냈어요/);
    assert.equal((await post("/voice/act", { token: "x" })).code, 410);
    assert.equal((await post("/voice/act", null)).code, 410);
    assert.ok(!/비밀|우유/.test(logs.join("\n")));
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
