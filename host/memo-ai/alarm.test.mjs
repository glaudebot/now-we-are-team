import { test } from "node:test";
import assert from "node:assert/strict";
import { ALARM_JUDGE, MAX_ALARM_IMAGE, parseAlarmJudge, PHOTO_TARGET_MAX, toPhotoVerdict } from "./alarm.mjs";
import { HttpError } from "./request.mjs";

const JPEG = { mediaType: "image/jpeg", data: "/9j/4AAQ" };

test("parseAlarmJudge: 대상·이미지 검증 및 크기 초과 413", () => {
  assert.deepEqual(parseAlarmJudge({ target: "  세면대  ", image: JPEG }), {
    text: "찍어야 할 대상: 세면대",
    image: JPEG,
  });
  assert.equal(parseAlarmJudge(null), null);
  assert.equal(parseAlarmJudge({ target: "  ", image: JPEG }), null);
  assert.equal(parseAlarmJudge({ target: "가".repeat(PHOTO_TARGET_MAX + 1), image: JPEG }), null);
  assert.equal(parseAlarmJudge({ target: "세면대" }), null);
  assert.equal(parseAlarmJudge({ target: "세면대", image: { mediaType: "image/png", data: "/9j/4AAQ" } }), null);
  assert.throws(
    () => parseAlarmJudge({ target: "세면대", image: { mediaType: "image/jpeg", data: `/9j/${"A".repeat(MAX_ALARM_IMAGE)}` } }),
    (e) => e instanceof HttpError && e.status === 413,
  );
});

test("toPhotoVerdict: pass/reason 검증과 Agy 비지원", () => {
  assert.deepEqual(toPhotoVerdict({ pass: true, reason: "  세면대가 잘 보여요.  " }), {
    pass: true,
    reason: "세면대가 잘 보여요.",
  });
  assert.deepEqual(toPhotoVerdict({ pass: false, reason: "가".repeat(250) }), {
    pass: false,
    reason: "가".repeat(200),
  });
  assert.equal(toPhotoVerdict({ pass: "yes", reason: "" }), null);
  assert.equal(toPhotoVerdict(null), null);
  assert.equal(ALARM_JUDGE.supportsAgy, false);
});
