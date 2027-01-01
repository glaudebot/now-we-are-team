import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoAi } from "./server.mjs";
import { dropHotword, MODELS, parseAudio, toTranscript, transcribe } from "./transcribe.mjs";

function wav({ bytes = 3200, rate = 16_000, channels = 1 } = {}) {
  const b = Buffer.alloc(44 + bytes);
  b.write("RIFF", 0, "latin1");
  b.write("WAVEfmt ", 8, "latin1");
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt16LE(16, 34);
  return b;
}
const body = (b) => ({ audio: b.toString("base64") });
const said = (text, more = {}) => ({ segments: [{ text, no_speech_prob: 0, avg_logprob: -0.2, ...more }] });
const none = new AbortController().signal;

test("앱이 보내는 형식의 녹음만 받는다", () => {
  assert.equal(parseAudio(body(wav())).wav.length, 3244);
  assert.equal(parseAudio(body(wav({ rate: 44_100 }))), null);
  assert.equal(parseAudio(body(wav({ channels: 2 }))), null);
  assert.equal(parseAudio(body(wav({ bytes: 0 }))), null);
  assert.equal(parseAudio(body(wav({ bytes: 21 * 32_000 }))), null);
  assert.equal(parseAudio(body(Buffer.alloc(3244))), null);
  for (const bad of [null, {}, { audio: 1 }, { audio: "RIFF" }]) assert.equal(parseAudio(bad), null);
});

test("앞에 담긴 호출어만 뺀다", () => {
  for (const hey of ["헤이 글로드,", "헤이, 클로드.", "Hey Glaude,", "그래서 헤이 글로드"]) {
    assert.equal(dropHotword(`${hey} 내일 세 시에 회의 잡아줘`), "내일 세 시에 회의 잡아줘");
  }
  assert.equal(dropHotword("헤이 글로드."), "");
  for (const plain of ["채팅방에 클로드한테 배포 상태 물어봐 줘", "할 일에 우유 사기 추가해줘"]) assert.equal(dropHotword(plain), plain);
});

test("말이 없는 구간에 지어낸 글은 뺀다", () => {
  assert.deepEqual(toTranscript(said("시청해 주셔서 감사합니다", { no_speech_prob: 0.9, avg_logprob: -1.5 })), { text: "" });
  assert.deepEqual(toTranscript(said(" 알람  맞춰줘")), { text: "알람 맞춰줘" });
  assert.equal(toTranscript({}), null);
});

test("한도를 넘으면 turbo 로 넘기고, 둘 다 넘으면 알린다", async () => {
  const used = [];
  const replies = [new Response("", { status: 429 }), Response.json(said("네"))];
  const fetchFn = async (_url, init) => (used.push(init.body.get("model")), replies.shift());
  assert.deepEqual(await transcribe({ wav: wav() }, none, { getKey: async () => "k", fetchFn }), said("네"));
  assert.deepEqual(used, MODELS);
  const full = async () => new Response("", { status: 429 });
  await assert.rejects(transcribe({ wav: wav() }, none, { getKey: async () => "k", fetchFn: full }), { status: 429, message: "groq_limit" });
});

test("키가 없거나 틀리거나 Groq 가 안 되면 이유만 알린다", async () => {
  const go = (getKey, fetchFn) => transcribe({ wav: wav() }, none, { getKey, fetchFn });
  const key = async () => "secret";
  await assert.rejects(go(async () => null), { status: 503, message: "no_key" });
  await assert.rejects(go(key, async () => new Response("secret", { status: 401 })), { status: 503, message: "bad_key" });
  await assert.rejects(go(key, async () => new Response("", { status: 500 })), { status: 502, message: "groq_failed" });
  await assert.rejects(go(key, async () => { throw new Error("secret"); }), { status: 502, message: "groq_unreachable" });
});

test("서버: 주인만 쓰고, 로그에 글자가 없고, Claude 를 부르지 않는다", async () => {
  const logs = [];
  const server = createMemoAi({
    getOwner: async () => "me@example.com",
    run: async () => assert.fail("Claude 를 불렀다"),
    listen: async () => said("비밀이야기"),
    log: (l) => logs.push(l),
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const post = (login, b) =>
    fetch(`http://127.0.0.1:${server.address().port}/transcribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Tailscale-User-Login": login },
      body: JSON.stringify(b),
    });
  try {
    assert.equal((await post("you@example.com", body(wav()))).status, 403);
    assert.equal((await post("me@example.com", { audio: "x" })).status, 400);
    assert.deepEqual(await (await post("me@example.com", body(wav()))).json(), { text: "비밀이야기" });
    assert.match(logs[2], /^\/transcribe 200 \d+ms$/);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
