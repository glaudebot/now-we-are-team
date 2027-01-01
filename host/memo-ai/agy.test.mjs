import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { agyArgs, agyBin, agyEnv, agyModel, agyStreamInput, DEFAULT_AGY_MODEL, DENY_SETTINGS, parseAgyStream, runAgy } from "./agy.mjs";
import { ORGANIZE } from "./claude.mjs";

const MEMO = { title: "", body: "비밀이야기 치과 3시" };

test("agy 설정·인자·환경 변수: 도구 차단, 비밀값 제외, 메모 글은 stdin 으로만", () => {
  const args = agyArgs(ORGANIZE, { model: "gemini-4-neon-low" });
  assert.equal(args[args.indexOf("--model") + 1], "gemini-4-neon-low");
  assert.ok(args.includes("--disable-slash-commands"));
  assert.equal(args[args.indexOf("--input-format") + 1], "stream-json");
  assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
  assert.equal(args[args.indexOf("--json-schema") + 1], ORGANIZE.schema);
  assert.equal(args[args.indexOf("--settings") + 1], DENY_SETTINGS);
  assert.deepEqual(JSON.parse(DENY_SETTINGS), {
    permissions: { deny: ["read_file(*)", "write_file(*)", "command(*)", "mcp(*)"] },
  });
  assert.ok(!args.join(" ").includes("비밀이야기"));

  const payload = JSON.parse(agyStreamInput(ORGANIZE, MEMO));
  assert.equal(payload.event, "user");
  assert.ok(payload.message.content.includes("비밀이야기"));

  assert.deepEqual(
    agyEnv({ Path: "p", LOCALAPPDATA: "la", CLAUDE_CODE_OAUTH_TOKEN: "secret", AGENT_KEY_CLAUDE: "k", GROQ_API_KEY: "g" }),
    { Path: "p", LOCALAPPDATA: "la" },
  );
  assert.equal(agyModel({}), DEFAULT_AGY_MODEL);
  assert.equal(agyModel({ MEMO_AI_AGY_MODEL: "gemini-4-carbon-low" }), "gemini-4-carbon-low");
  assert.equal(agyModel({ MEMO_AI_AGY_MODEL: "bad model; rm" }), DEFAULT_AGY_MODEL);
});

test("agyBin: 플랫폼별 설치 경로 탐색", () => {
  assert.equal(
    agyBin({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
      home: "C:\\Users\\me",
      exists: (p) => p.endsWith("agy\\bin\\agy.exe") || p.endsWith("agy/bin/agy.exe"),
    }),
    "C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe",
  );
  assert.equal(agyBin({ platform: "win32", env: {}, home: "C:\\Users\\me", exists: () => false }), null);
});

test("parseAgyStream: NDJSON 에서 마지막 result 이벤트를 꺼낸다", () => {
  const ndjson = [
    JSON.stringify({ event: "init", conversation_id: "c1" }),
    JSON.stringify({ event: "step_update", step_update: { text_delta: "안녕" } }),
    JSON.stringify({ event: "result", result: { status: "SUCCESS", structured_output: { title: "t", summary: "s", tags: [] } } }),
  ].join("\n");
  assert.deepEqual(parseAgyStream(ndjson), { status: "SUCCESS", structured_output: { title: "t", summary: "s", tags: [] } });
  assert.equal(parseAgyStream("not json"), null);
});

test("runAgy: stream-json stdin/stdout 파싱, 한도 오류 분류, 오류에 메모 내용 없음", async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  let call;
  const spawnFn = (bin, args, options) => ((call = { bin, args, options }), child);
  const pending = runAgy(ORGANIZE, MEMO, undefined, { bin: "agy", model: "gemini-4-neon-low", spawnFn });
  const resultLine = JSON.stringify({
    event: "result",
    result: { status: "SUCCESS", structured_output: { title: "치과", summary: "치과 3시", tags: ["병원"] } },
  });
  // 청크가 줄 중간에서 나뉘어도 정상 파싱한다.
  child.stdout.write('{"event":"init"}\n' + resultLine.slice(0, 20));
  child.stdout.write(resultLine.slice(20) + "\n");
  await new Promise((r) => setImmediate(r));
  child.emit("close", 0);

  assert.deepEqual(await pending, { title: "치과", summary: "치과 3시", tags: ["병원"] });
  assert.ok(!call.args.join(" ").includes("비밀이야기"));
  const sent = JSON.parse(child.stdin.read().toString());
  assert.equal(sent.event, "user");
  assert.ok(sent.message.content.includes("비밀이야기"));

  // 한도 오류는 quota: true 로 분류하되 원문은 오류 메시지에 담지 않는다.
  const quotaChild = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const quotaPending = runAgy(ORGANIZE, MEMO, undefined, { bin: "agy", spawnFn: () => quotaChild });
  quotaChild.stderr.write("error: RESOURCE_EXHAUSTED 비밀이야기");
  await new Promise((r) => setImmediate(r));
  quotaChild.emit("close", 1);
  await assert.rejects(quotaPending, (err) => err.quota === true && err.message === "agy quota" && !err.message.includes("비밀이야기"));

  // 실행 파일이 없으면 바로 실패
  await assert.rejects(runAgy(ORGANIZE, MEMO, undefined, { bin: null }), /agy not found/);
});
