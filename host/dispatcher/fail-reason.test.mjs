// node --test host/dispatcher/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { describeFailure, formatReset } from "./fail-reason.mjs";

test("describeFailure: 사용 한도와 풀리는 시각", () => {
  // dispatcher.log 에 실제로 남은 모양 (12-17, 12-18)
  assert.equal(
    describeFailure("You've hit your 5-hour limit · resets 4:40am (Asia/Seoul)\n"),
    "Claude 5시간 사용 한도를 다 썼어요. 04:40 에 풀리니 그 뒤에 다시 불러 주세요",
  );
  assert.match(describeFailure("You've hit your weekly limit · resets Dec 26, 3pm (Asia/Seoul)"), /주간 .* 12-26 15:00 에/);
  assert.match(describeFailure("You've hit your Opus limit"), /opus 사용 한도를 다 썼어요\. 한도가 풀린 뒤/);
});

test("formatReset: 정오·자정, 모르는 모양은 그대로", () => {
  assert.equal(formatReset("12:10pm (Asia/Seoul)"), "12:10");
  assert.equal(formatReset("12am (Asia/Seoul)"), "00:00");
  assert.equal(formatReset("3pm (UTC)"), "3pm (UTC)");
});

test("describeFailure: 로그인·과부하·연결, 모르는 출력은 올리지 않는다", () => {
  assert.match(describeFailure("Invalid API key · Please run /login"), /로그인/);
  assert.match(describeFailure('API Error: 529 {"type":"overloaded_error"}'), /붐벼요/);
  assert.match(describeFailure("API Error: 500 Internal server error"), /서버 오류/);
  assert.match(describeFailure("API Error: Connection error."), /연결/);
  assert.equal(describeFailure("C:\\secret\\path 에서 알 수 없는 오류"), null);
  assert.equal(describeFailure(""), null);
  // 앞쪽 작업 내용에 나온 말은 원인으로 보지 않는다
  assert.equal(describeFailure(`usage limit reached${" 작업 내용".repeat(200)}`), null);
});
