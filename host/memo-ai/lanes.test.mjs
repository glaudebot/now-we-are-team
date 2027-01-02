import { test } from "node:test";
import assert from "node:assert/strict";
import { createSlotManager, DEFAULT_LANE_LIMITS, HOUR_MS, resolveLane } from "./lanes.mjs";

test("resolveLane: 문자열·함수·null 을 처리하고 잘못된 값은 거부한다", () => {
  assert.equal(resolveLane(null, {}), null);
  assert.equal(resolveLane(undefined, {}), null);
  assert.equal(resolveLane("text", {}), "text");
  assert.equal(resolveLane((input) => (input.image ? "image" : "text"), { image: true }), "image");
  assert.equal(resolveLane((input) => (input.image ? "image" : "text"), { text: "hi" }), "text");
  assert.throws(() => resolveLane("", {}), /invalid lane/);
  assert.throws(() => resolveLane(() => 123, {}), /invalid lane/);
});

test("레인 분리: 한 레인이 가득 차도 다른 레인은 막히지 않고, release 는 멱등하다", () => {
  const slots = createSlotManager({ laneLimits: { text: 2, image: 1, external: 2 } });
  assert.deepEqual(slots.snapshot(), { text: 0, image: 0, external: 0 });

  const r1 = slots.take({ path: "/organize", lane: "text", perHour: 10 });
  const r2 = slots.take({ path: "/ask", lane: "text", perHour: 10 });
  assert.deepEqual(slots.snapshot(), { text: 2, image: 0, external: 0 });

  // text 레인은 꽉 찼지만 image·external 레인은 바로 통과한다
  assert.throws(() => slots.take({ path: "/command", lane: "text", perHour: 10 }), { status: 429, message: "busy" });
  const img = slots.take({ path: "/screenshots/classify", lane: "image", maxRunning: 1, perHour: 10 });
  const ext = slots.take({ path: "/transcribe", lane: "external", perHour: 10 });
  assert.deepEqual(slots.snapshot(), { text: 2, image: 1, external: 1 });

  // release 를 여러 번 불러도 음수가 되지 않는다
  r1();
  r1();
  assert.deepEqual(slots.snapshot(), { text: 1, image: 1, external: 1 });

  r2();
  img();
  ext();
  assert.deepEqual(slots.snapshot(), { text: 0, image: 0, external: 0 });
});

test("라우트별 maxRunning 과 시간당 limit: busy 거절은 시간당 횟수를 깎지 않는다", () => {
  let t = 0;
  const slots = createSlotManager({ laneLimits: DEFAULT_LANE_LIMITS, now: () => t });

  const s1 = slots.take({ path: "/screenshots/classify", lane: "image", maxRunning: 1, perHour: 2 });
  assert.throws(
    () => slots.take({ path: "/screenshots/classify", lane: "image", maxRunning: 1, perHour: 2 }),
    { status: 429, message: "busy" },
  );
  // 같은 image 레인의 다른 라우트는 남은 1자리로 통과
  const p1 = slots.take({ path: "/portfolio/parse", lane: "image", perHour: 2 });
  assert.deepEqual(slots.snapshot(), { text: 0, image: 2, external: 0 });
  s1();
  p1();

  // busy 로 거절된 요청은 시간당 횟수에 들어가지 않아 2번째 요청이 성공한다
  const s2 = slots.take({ path: "/screenshots/classify", lane: "image", maxRunning: 1, perHour: 2 });
  s2();
  assert.throws(
    () => slots.take({ path: "/screenshots/classify", lane: "image", maxRunning: 1, perHour: 2 }),
    { status: 429, message: "limit" },
  );

  // 한 시간이 지나면 풀린다
  t = HOUR_MS;
  const s3 = slots.take({ path: "/screenshots/classify", lane: "image", maxRunning: 1, perHour: 2 });
  s3();
});

test("잘못된 레인 설정과 모르는 레인은 즉시 오류를 던진다", () => {
  assert.throws(() => createSlotManager({ laneLimits: { text: 0 } }), /invalid lane limit/);
  const slots = createSlotManager();
  assert.equal(slots.hasLane("text"), true);
  assert.equal(slots.hasLane("unknown"), false);
  assert.throws(() => slots.take({ path: "/x", lane: "unknown" }), /unknown lane/);
});
