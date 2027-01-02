import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveLane } from "./lanes.mjs";
import { buildRoutes, DEFAULT_ROUTES, defineRoute } from "./routes.mjs";

test("DEFAULT_ROUTES: 기본 라우트 12개·레인·supportsAgy·시간당 한도가 정확히 등록된다", () => {
  const reg = buildRoutes(DEFAULT_ROUTES);
  assert.deepEqual(reg.paths, [
    "/organize",
    "/ask",
    "/command",
    "/portfolio/parse",
    "/screenshots/classify",
    "/calendar/parse",
    "/calendar/command",
    "/alarms/judge",
    "/transcribe",
    "/voice",
    "/voice/act",
    "/wake",
  ]);
  assert.deepEqual(reg.perHour, {
    "/organize": 60,
    "/ask": 20,
    "/command": 60,
    "/portfolio/parse": 60,
    "/screenshots/classify": 300,
    "/calendar/parse": 60,
    "/calendar/command": 60,
    "/alarms/judge": 60,
    "/transcribe": 60,
    "/voice": 60,
  });

  // /portfolio/parse·/calendar/parse 는 글이면 text, 이미지면 image 레인
  assert.equal(resolveLane(reg.map["/portfolio/parse"].lane, { text: "삼성전자" }), "text");
  assert.equal(resolveLane(reg.map["/portfolio/parse"].lane, { image: { mediaType: "image/jpeg", data: "/9j/" } }), "image");
  assert.equal(resolveLane(reg.map["/calendar/parse"].lane, { text: "내일 치과" }), "text");
  assert.equal(resolveLane(reg.map["/calendar/parse"].lane, { text: "", image: { mediaType: "image/jpeg", data: "/9j/" } }), "image");
  assert.equal(reg.map["/calendar/command"].lane, "text");
  assert.equal(reg.map["/calendar/command"].task.supportsAgy, true);
  assert.equal(reg.map["/alarms/judge"].lane, "image");
  assert.equal(reg.map["/alarms/judge"].maxRunning, 1);
  assert.equal(reg.map["/alarms/judge"].task.supportsAgy, false);
  assert.equal(reg.map["/screenshots/classify"].lane, "image");
  assert.equal(reg.map["/screenshots/classify"].task.supportsAgy, false);
  assert.equal(reg.map["/transcribe"].lane, "external");
  assert.equal(reg.map["/wake"].lane, null);
  assert.equal(reg.map["/voice/act"].lane, null);

  // 프로토타입 속성 충돌 방지
  assert.equal(Object.hasOwn(reg.map, "__proto__"), false);
  assert.equal(Object.hasOwn(reg.map, "constructor"), false);
});

test("defineRoute: 라우트 수준의 supportsAgy 를 태스크에 결합하고 잘못된 정의를 거부한다", () => {
  const baseTask = { system: "sys", schema: "{}" };
  const route = defineRoute({
    path: "/custom",
    lane: "text",
    perHour: 10,
    supportsAgy: false,
    task: baseTask,
    parse: (b) => b,
  });
  assert.equal(route.task.supportsAgy, false);
  assert.equal(baseTask.supportsAgy, undefined);

  assert.throws(() => defineRoute({ path: "no-slash", parse: () => ({}), execute: () => ({}) }), /invalid route path/);
  assert.throws(() => defineRoute({ path: "/health", parse: () => ({}), execute: () => ({}) }), /invalid route path/);
  assert.throws(() => defineRoute({ path: "/x", parse: () => ({}) }), /either task or execute/);
  assert.throws(() => defineRoute({ path: "/x", parse: () => ({}), task: baseTask, execute: () => ({}) }), /either task or execute/);
  assert.throws(() => defineRoute({ path: "/x", lane: "nope", parse: () => ({}), task: baseTask }), /unknown lane/);
  assert.throws(() => defineRoute({ path: "/x", perHour: 0, parse: () => ({}), task: baseTask }), /invalid perHour/);
  assert.throws(() => defineRoute({ path: "/x", maxBody: -1, parse: () => ({}), task: baseTask }), /invalid maxBody/);
  assert.throws(() => defineRoute({ path: "/x", supportsAgy: "yes", parse: () => ({}), task: baseTask }), /invalid supportsAgy/);
  assert.throws(
    () =>
      buildRoutes([
        { path: "/dup", parse: () => ({}), execute: () => ({}) },
        { path: "/dup", parse: () => ({}), execute: () => ({}) },
      ]),
    /duplicate route path/,
  );
});
