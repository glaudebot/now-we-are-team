import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createAgentPicker,
  createAgentRunner,
  groupUsedPct,
  pickAgentFromHeartbeats,
  POLL_INTERVAL_MS,
  QUOTA_STALE_MS,
} from "./agent-picker.mjs";

const NOW = Date.parse("2027-01-01T12:00:00.000Z");
const FRESH = new Date(NOW - 10 * 60_000).toISOString();
const FUTURE = new Date(NOW + 60 * 60_000).toISOString();
const PAST = new Date(NOW - 60_000).toISOString();

function makePayload({
  claudeFive = 100,
  claudeWeek = 12,
  agyFive = 14,
  agyWeek = 41,
  measuredAt = FRESH,
  claudeMeasuredAt = measuredAt,
  agyMeasuredAt = measuredAt,
  claudeReset = FUTURE,
  agyReset = FUTURE,
  agyAvailable = true,
  agyGroups,
} = {}) {
  return {
    agy_availability: agyAvailable === null ? undefined : { state: agyAvailable ? "alive" : "cooldown", available_for_llm: agyAvailable },
    quotas: {
      claude: {
        measured_at: claudeMeasuredAt,
        groups: [
          {
            name: null,
            five_hour: claudeFive === null ? null : { used_pct: claudeFive, resets_at: claudeReset },
            weekly: claudeWeek === null ? null : { used_pct: claudeWeek, resets_at: FUTURE },
          },
        ],
      },
      agy: {
        measured_at: agyMeasuredAt,
        groups: agyGroups ?? [
          {
            name: "Gemini",
            five_hour: agyFive === null ? null : { used_pct: agyFive, resets_at: agyReset },
            weekly: agyWeek === null ? null : { used_pct: agyWeek, resets_at: FUTURE },
          },
          {
            name: "Claude·GPT",
            five_hour: { used_pct: 0, resets_at: null },
            weekly: { used_pct: 0, resets_at: null },
          },
        ],
      },
    },
  };
}

test("groupUsedPct: 5시간·주간 중 큰 사용률을 쓰고, 초기화 지난 창은 null", () => {
  assert.equal(groupUsedPct({ five_hour: { used_pct: 14, resets_at: FUTURE }, weekly: { used_pct: 41, resets_at: FUTURE } }, NOW), 41);
  assert.equal(groupUsedPct({ five_hour: { used_pct: 0, resets_at: null }, weekly: null }, NOW), 0);
  assert.equal(groupUsedPct({ five_hour: { used_pct: 14, resets_at: PAST }, weekly: { used_pct: 41, resets_at: FUTURE } }, NOW), null);
  assert.equal(groupUsedPct({ five_hour: { used_pct: 101, resets_at: FUTURE }, weekly: null }, NOW), null);
  assert.equal(groupUsedPct({ five_hour: null, weekly: null }, NOW), null);
});

test("여유 비교: max(five_hour, weekly)가 작은 쪽을 고르고 같으면 claude", () => {
  // Claude max(100, 12) = 100, Agy Gemini max(14, 41) = 41 → agy
  assert.deepEqual(pickAgentFromHeartbeats(makePayload(), { now: NOW }), { agent: "agy", reason: "quota" });
  // Claude max(20, 30) = 30, Agy Gemini max(10, 40) = 40 → claude (Claude·GPT 0%는 무시)
  assert.deepEqual(pickAgentFromHeartbeats(makePayload({ claudeFive: 20, claudeWeek: 30, agyFive: 10, agyWeek: 40 }), { now: NOW }), {
    agent: "claude",
    reason: "quota",
  });
  // 동률이면 기본값 claude
  assert.deepEqual(pickAgentFromHeartbeats(makePayload({ claudeFive: 30, claudeWeek: 40, agyFive: 40, agyWeek: 20 }), { now: NOW }), {
    agent: "claude",
    reason: "quota",
  });
});

test("2시간 초과·초기화 경과·Agy 비가용·그룹 누락 시 기본값 claude 유지", () => {
  const stale = new Date(NOW - QUOTA_STALE_MS - 1).toISOString();
  assert.deepEqual(pickAgentFromHeartbeats(makePayload({ claudeMeasuredAt: stale }), { now: NOW }), { agent: "claude", reason: "quota_stale" });
  assert.deepEqual(pickAgentFromHeartbeats(makePayload({ agyMeasuredAt: stale }), { now: NOW }), { agent: "claude", reason: "quota_stale" });
  assert.deepEqual(pickAgentFromHeartbeats(makePayload({ claudeReset: PAST }), { now: NOW }), { agent: "claude", reason: "quota_expired" });
  assert.deepEqual(pickAgentFromHeartbeats(makePayload({ agyReset: PAST }), { now: NOW }), { agent: "claude", reason: "quota_expired" });
  assert.deepEqual(pickAgentFromHeartbeats(makePayload({ agyAvailable: false }), { now: NOW }), { agent: "claude", reason: "agy_unavailable" });
  assert.deepEqual(pickAgentFromHeartbeats(makePayload({ agyAvailable: null }), { now: NOW }), { agent: "claude", reason: "agy_unavailable" });
  assert.deepEqual(
    pickAgentFromHeartbeats(makePayload({ agyGroups: [{ name: "Claude·GPT", five_hour: { used_pct: 0, resets_at: null }, weekly: null }] }), {
      now: NOW,
    }),
    { agent: "claude", reason: "group_missing" },
  );
});

test("폴러: 시작 시 1회 + 1시간 간격 갱신, 실패 시 claude 복귀, 도중 폴백 전환은 덮어쓰지 않음", async () => {
  let reply = Response.json(makePayload());
  let fetchCount = 0;
  let scheduledMs = null;
  let cleared = false;
  const logs = [];
  const picker = createAgentPicker({
    fetchFn: async () => {
      fetchCount += 1;
      if (reply instanceof Error) throw reply;
      return reply;
    },
    now: () => NOW,
    log: (m) => logs.push(m),
    setIntervalFn: (fn, ms) => {
      scheduledMs = ms;
      return { fn, unref() {} };
    },
    clearIntervalFn: () => {
      cleared = true;
    },
  });

  assert.deepEqual(picker.snapshot(), { activeAgent: "claude", checkedAt: null });
  picker.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(fetchCount, 1);
  assert.equal(scheduledMs, POLL_INTERVAL_MS);
  assert.equal(picker.current(), "agy");
  assert.equal(picker.snapshot().checkedAt, new Date(NOW).toISOString());

  // 조회 실패 시 기본값 claude 로 복귀
  reply = new Error("connection refused");
  await picker.refresh();
  assert.equal(picker.current(), "claude");
  assert.ok(logs.some((l) => l.includes("poll_failed")));

  // 폴링 도중 switchTo 가 먼저 일어나면 느린 폴링 응답이 덮어쓰지 않는다
  let release;
  const slowPicker = createAgentPicker({
    fetchFn: () => new Promise((r) => (release = () => r(Response.json(makePayload({ claudeFive: 10, claudeWeek: 10, agyFive: 50, agyWeek: 50 }))))),
    now: () => NOW,
  });
  const pending = slowPicker.refresh();
  slowPicker.switchTo("agy", "quota_fallback");
  release();
  await pending;
  assert.equal(slowPicker.current(), "agy");

  picker.stop();
  assert.equal(cleared, true);
});

test("러너: 한도 초과일 때만 activeAgent 전환, 일반 오류는 그 요청만 폴백, 취소·시간 초과는 폴백 안 함", async () => {
  const picker = createAgentPicker({ fetchFn: async () => Response.json(makePayload()), now: () => NOW });
  await picker.refresh();
  assert.equal(picker.current(), "agy");

  const calls = [];
  const logs = [];
  let agyErr = new Error("agy exit 1");
  const run = createAgentRunner({
    picker,
    log: (m) => logs.push(m),
    runners: {
      agy: async () => {
        calls.push("agy");
        if (agyErr) throw agyErr;
        return { ok: "agy" };
      },
      claude: async () => {
        calls.push("claude");
        return { ok: "claude" };
      },
    },
  });

  // 1) 일반 오류(quota 아님) → 이번 요청만 claude 로 폴백하고 activeAgent 상수는 agy 유지
  assert.deepEqual(await run({}, {}), { ok: "claude" });
  assert.deepEqual(calls, ["agy", "claude"]);
  assert.equal(picker.current(), "agy");
  assert.ok(logs.some((l) => l.includes("fallback agy->claude (error_fallback)")));

  // 2) 다음 요청은 여전히 agy 로 먼저 시도하고, 이번엔 한도 초과 → claude 로 폴백 + 상수도 claude 로 전환
  calls.length = 0;
  agyErr = Object.assign(new Error("agy quota"), { quota: true });
  assert.deepEqual(await run({}, {}), { ok: "claude" });
  assert.deepEqual(calls, ["agy", "claude"]);
  assert.equal(picker.current(), "claude");
  assert.ok(logs.some((l) => l.includes("fallback agy->claude (quota_fallback)")));

  // 3) 다음 요청은 곧바로 claude 만 부른다
  calls.length = 0;
  assert.deepEqual(await run({}, {}), { ok: "claude" });
  assert.deepEqual(calls, ["claude"]);

  // 4) 시간 초과는 반대쪽으로 폴백하지 않는다
  const timeoutCalls = [];
  const timeoutRun = createAgentRunner({
    picker,
    runners: {
      claude: async () => {
        timeoutCalls.push("claude");
        throw Object.assign(new Error("claude exit timeout"), { timeout: true });
      },
      agy: async () => {
        timeoutCalls.push("agy");
        return { ok: true };
      },
    },
  });
  await assert.rejects(timeoutRun({}, {}), /timeout/);
  assert.deepEqual(timeoutCalls, ["claude"]);
  assert.equal(picker.current(), "claude");

  // 5) 취소(aborted)는 반대쪽으로 폴백하지 않는다
  const ac = new AbortController();
  ac.abort();
  const abortCalls = [];
  const abortRun = createAgentRunner({
    picker,
    runners: {
      claude: async () => {
        abortCalls.push("claude");
        throw new Error("aborted");
      },
      agy: async () => {
        abortCalls.push("agy");
        return { ok: true };
      },
    },
  });
  await assert.rejects(abortRun({}, {}, ac.signal), /aborted/);
  assert.deepEqual(abortCalls, ["claude"]);

  // 6) 둘 다 실패하면 상수를 뒤집지 않고 오류를 던진다
  const bothFail = createAgentRunner({
    picker,
    runners: {
      claude: async () => {
        throw Object.assign(new Error("claude quota"), { quota: true });
      },
      agy: async () => {
        throw new Error("agy exit 1");
      },
    },
  });
  await assert.rejects(bothFail({}, {}), /agy exit 1/);
  assert.equal(picker.current(), "claude");

  // 7) 이미지 입력이나 supportsAgy=false 작업은 activeAgent 가 agy 여도 claude 만 호출하고 agy 로 폴백하지 않는다
  picker.switchTo("agy", "test");
  const imgCalls = [];
  let claudeImgErr = null;
  const imgRun = createAgentRunner({
    picker,
    runners: {
      claude: async () => {
        imgCalls.push("claude");
        if (claudeImgErr) throw claudeImgErr;
        return { ok: "claude-img" };
      },
      agy: async () => {
        imgCalls.push("agy");
        return { ok: "agy" };
      },
    },
  });
  assert.deepEqual(
    await imgRun({ supportsAgy: (i) => !i?.image }, { text: "", image: { mediaType: "image/jpeg", data: "/9j/4AAQ" } }),
    { ok: "claude-img" },
  );
  assert.deepEqual(imgCalls, ["claude"]);
  // 글만 있으면 activeAgent(agy)로 실행한다
  assert.deepEqual(await imgRun({ supportsAgy: (i) => !i?.image }, { text: "삼성전자 10주" }), { ok: "agy" });
  assert.deepEqual(imgCalls, ["claude", "agy"]);
  // 이미지 요청에서 claude 가 실패해도 agy 로 폴백하지 않는다
  imgCalls.length = 0;
  claudeImgErr = Object.assign(new Error("claude quota"), { quota: true });
  await assert.rejects(imgRun({ supportsAgy: false }, { images: [{ mediaType: "image/jpeg", data: "/9j/4AAQ" }] }), /claude quota/);
  assert.deepEqual(imgCalls, ["claude"]);
});
