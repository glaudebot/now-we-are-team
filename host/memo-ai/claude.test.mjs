import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { ORGANIZE, claudeArgs, cliEnv, isQuotaText, runClaude, toAnswer, toOrganized } from "./claude.mjs";
import { ownerFrom, parseInput } from "./request.mjs";

const OWNER = "me@example.com";
const MEMO = { title: "", body: "비밀이야기 치과 3시" };

test("입력 확인", () => {
  assert.equal(parseInput("/organize", { title: " ", body: "" }), null);
  assert.equal(parseInput("/organize", { title: "", body: "가".repeat(110_001) }), null);
  assert.equal(parseInput("/ask", { question: "?", memos: [] }), null);
  assert.equal(parseInput("/ask", { question: "?", memos: [{ title: "a" }] }), null);
  assert.equal(parseInput("/ask", null), null);
  // 앱이 다른 값을 더 보내도 모델에는 넘기지 않는다.
  assert.deepEqual(parseInput("/ask", { question: "?", memos: [{ title: "a", body: "b", id: "x" }] }), {
    question: "?",
    memos: [{ n: 1, title: "a", body: "b" }],
  });
});

test("모델 답 다듬기", () => {
  assert.equal(toOrganized({ title: "a", summary: " " }), null);
  assert.deepEqual(toOrganized({ summary: "한\n줄", tags: ["a", "b", "c", "d", "e", 1] }), {
    title: "",
    summary: "한 줄",
    tags: ["a", "b", "c", "d"],
  });
  assert.deepEqual(toAnswer({ answer: "답", sources: [2, 2, 0, 9, "1"] }, 3), { answer: "답", sources: [2] });
  assert.equal(toAnswer(undefined, 3), null);
});

test("CLI: 도구 없이, 대화 기록 없이, 글은 표준 입력으로만", async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  let call;
  const spawnFn = (bin, args, options) => ((call = { bin, args, options }), child);
  const pending = runClaude(ORGANIZE, MEMO, undefined, { bin: "claude", spawnFn });
  child.stdout.write(JSON.stringify({ structured_output: { summary: "s" } }));
  await new Promise((r) => setImmediate(r));
  child.emit("close", 0);
  assert.deepEqual(await pending, { summary: "s" });
  assert.deepEqual(JSON.parse(child.stdin.read().toString()), MEMO);
  assert.ok(call.args.includes("--no-session-persistence"));
  assert.equal(call.args[call.args.indexOf("--tools") + 1], "");
  assert.ok(!call.args.join(" ").includes("비밀이야기"));
  assert.deepEqual(cliEnv({ Path: "p", AGENT_KEY_CLAUDE: "k", ANTHROPIC_API_KEY: "k" }), { Path: "p" });
  assert.ok(claudeArgs(ORGANIZE).includes("--strict-mcp-config"));
});

test("Tailscale 주인 계정 읽기", () => {
  assert.equal(ownerFrom({ Self: { UserID: 7 }, User: { 7: { LoginName: OWNER } } }), OWNER);
  assert.equal(ownerFrom({ Self: { UserID: 7 } }), null);
  assert.equal(ownerFrom(null), null);
});

test("Claude 한도 오류 판별: 원문은 오류 메시지에 남기지 않는다", async () => {
  assert.equal(isQuotaText("You've hit your 5-hour limit · resets 3pm (Asia/Seoul)"), true);
  assert.equal(isQuotaText("API Error: 429 rate_limit_error"), true);
  assert.equal(isQuotaText("normal output"), false);

  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const pending = runClaude(ORGANIZE, MEMO, undefined, { bin: "claude", spawnFn: () => child });
  child.stdout.write(JSON.stringify({ is_error: true, result: "You've hit your 5-hour limit 비밀이야기" }));
  await new Promise((r) => setImmediate(r));
  child.emit("close", 0);
  await assert.rejects(pending, (err) => err.quota === true && err.message === "claude quota" && !err.message.includes("비밀이야기"));

  // 시간 초과(code === null)는 timeout: true 로 분류한다.
  const timeoutChild = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const timeoutPending = runClaude(ORGANIZE, MEMO, undefined, { bin: "claude", spawnFn: () => timeoutChild });
  await new Promise((r) => setImmediate(r));
  timeoutChild.emit("close", null);
  await assert.rejects(timeoutPending, (err) => err.timeout === true && err.message === "claude exit timeout");
});
