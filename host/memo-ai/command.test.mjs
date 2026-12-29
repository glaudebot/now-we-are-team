import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_STEPS, parseCommand, toCommand } from "./command.mjs";
import { createMemoAi } from "./server.mjs";

const BODY = { text: " 멈춰줘 ", volume: 40, muted: false, apps: ["Google Chrome"], folders: [], buttons: ["영화\n모드", "작업"] };
const INPUT = parseCommand(BODY);
const steps = (...list) => toCommand({ steps: list, reason: "" }, INPUT);

test("입력 확인: 번호를 붙이고 모르는 값은 넘기지 않는다", () => {
  assert.deepEqual(parseCommand({ ...BODY, token: "x" }), {
    text: "멈춰줘", volume: 40, muted: false, apps: ["1. Google Chrome"], folders: [], buttons: ["1. 영화 모드", "2. 작업"],
  });
  assert.equal(parseCommand({ ...BODY, volume: null }).volume, null);
  for (const bad of [
    null, { ...BODY, text: " " }, { ...BODY, text: "가".repeat(301) }, { ...BODY, volume: 101 }, { ...BODY, volume: "40" },
    { ...BODY, apps: undefined }, { ...BODY, apps: [1] }, { ...BODY, folders: Array(1001).fill("a") }, { ...BODY, apps: Array(400).fill("a".repeat(200)) },
  ]) assert.equal(parseCommand(bad), null);
});

test("할 일 다듬기", () => {
  assert.deepEqual(steps({ type: "pause", value: 0 }, { type: "volume_set", value: 30 }, { type: "button", value: 2 }, { type: "shutdown", value: 0 }), {
    steps: [{ type: "pause" }, { type: "volume_set", value: 30 }, { type: "button", value: 2 }, { type: "shutdown" }],
    reason: "",
  });
  assert.deepEqual(steps({ type: "seek", value: -30 }).steps, [{ type: "seek", value: -30 }]);
});

test("하나라도 이상하면 전체를 버린다", () => {
  const pause = { type: "pause", value: 0 };
  for (const bad of [
    { type: "shortcut", value: 1 }, { type: "wait", value: 5 }, { type: "constructor", value: 1 }, { type: "volume_set", value: 101 },
    { type: "seek", value: 0 }, { type: "seek", value: 3601 }, { type: "launch", value: 2 }, { type: "launch", value: 0 }, { type: "folder", value: 1 }, null,
  ]) assert.equal(steps(pause, bad), null);
  assert.equal(steps({ type: "lock", value: 0 }, pause), null);
  assert.equal(steps(...Array(MAX_STEPS + 1).fill(pause)), null);
  assert.equal(toCommand(undefined, INPUT), null);
});

test("할 일이 없으면 이유를 돌려준다", () => {
  assert.deepEqual(toCommand({ steps: [], reason: "예약은\n못 해요." }, INPUT), { steps: [], reason: "예약은 못 해요." });
  assert.ok(toCommand({ steps: [], reason: "" }, INPUT).reason);
});

test("서버: 주인만 쓰고, 말과 이름은 로그에 없다", async () => {
  const logs = [];
  const run = async (_task, input) => ({ steps: input.text === "멈춰줘" ? [{ type: "pause", value: 0 }] : [{ type: "launch", value: 9 }], reason: "" });
  const server = createMemoAi({ getOwner: async () => "me@example.com", log: (l) => logs.push(l), run });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const post = (body, login) =>
    fetch(`http://127.0.0.1:${server.address().port}/command`, {
      method: "POST", headers: { "Content-Type": "application/json", "Tailscale-User-Login": login }, body: JSON.stringify(body),
    });
  try {
    assert.equal((await post(BODY, "you@example.com")).status, 403);
    assert.equal((await post({ ...BODY, text: "" }, "me@example.com")).status, 400);
    assert.deepEqual(await (await post(BODY, "me@example.com")).json(), { steps: [{ type: "pause" }], reason: "" });
    assert.equal((await post({ ...BODY, text: "크롬" }, "me@example.com")).status, 502);
    assert.equal(logs.length, 4);
    assert.ok(!/멈춰|크롬|Chrome|영화|작업/.test(logs.join("\n")));
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
