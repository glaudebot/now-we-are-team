import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpError } from "./request.mjs";
import { MAX_SHOT, MAX_SHOTS, parseScreenshots, SCREENSHOT_CLASSIFY, toShotKinds } from "./screenshots.mjs";

const JPEG = { mediaType: "image/jpeg", data: "/9j/4AAQ" };

test("parseScreenshots: 1~10장 검증 및 개수·크기 초과(413)", () => {
  assert.equal(parseScreenshots(null), null);
  assert.equal(parseScreenshots({ images: [] }), null);
  assert.equal(parseScreenshots({ images: [JPEG, { mediaType: "image/gif", data: "R0lGODlh" }] }), null);

  assert.deepEqual(parseScreenshots({ images: [JPEG, JPEG] }), { images: [JPEG, JPEG] });

  assert.throws(
    () => parseScreenshots({ images: Array(MAX_SHOTS + 1).fill(JPEG) }),
    (e) => e instanceof HttpError && e.status === 413,
  );
  assert.throws(
    () => parseScreenshots({ images: [{ ...JPEG, data: `/9j/${"A".repeat(MAX_SHOT)}` }] }),
    (e) => e instanceof HttpError && e.status === 413,
  );
});

test("SCREENSHOT_CLASSIFY: Haiku 모델·Claude 전용 설정", () => {
  assert.equal(SCREENSHOT_CLASSIFY.model, "haiku");
  assert.equal(SCREENSHOT_CLASSIFY.supportsAgy, false);
});

test("toShotKinds: 순서가 섞여도 번호에 맞추고 빠지거나 알 수 없는 값은 null", () => {
  assert.deepEqual(
    toShotKinds({ photos: [{ number: 3, kind: "chat" }, { number: 1, kind: "receipt" }] }, 3),
    { kinds: ["receipt", null, "chat"] },
  );
  assert.deepEqual(
    toShotKinds({ photos: [{ number: 0, kind: "chat" }, { number: 3, kind: "chat" }, { number: 1, kind: "bank" }, null] }, 2),
    { kinds: [null, null] },
  );
  assert.equal(toShotKinds(null, 1), null);
  assert.equal(toShotKinds({}, 1), null);
});
