import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentPicker } from "./agent-picker.mjs";
import { createMemoAi, PER_HOUR, readRepoCommit } from "./server.mjs";

const OWNER = "me@example.com";
const HEADERS = { "Content-Type": "application/json", "Tailscale-User-Login": OWNER };
const MEMO = { title: "", body: "비밀이야기 치과 3시" };

async function withServer(options, fn) {
  const logs = [];
  const server = createMemoAi({ getOwner: async () => OWNER, log: (l) => logs.push(l), ...options });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, headers = HEADERS, signal) =>
    fetch(base + path, { method: "POST", headers, body: JSON.stringify(body), signal });
  try {
    await fn(post, logs, base);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

const ok = async () => ({ title: "치과", summary: "치과 예약", tags: ["#병원", "병원"] });

test("주인 계정만, 앱에서 온 요청만 받는다", async () => {
  let runs = 0;
  await withServer({ run: async () => (runs++, ok()) }, async (post, logs, base) => {
    const { "Tailscale-User-Login": _, ...anonymous } = HEADERS;
    assert.equal((await post("/organize", MEMO, anonymous)).status, 403);
    assert.equal((await post("/organize", MEMO, { ...HEADERS, "Tailscale-User-Login": "you@example.com" })).status, 403);
    assert.equal((await post("/organize", MEMO, { ...HEADERS, Origin: "https://evil.example" })).status, 403);
    assert.equal((await post("/organize", MEMO, { ...HEADERS, "Content-Type": "text/plain" })).status, 403);
    assert.equal((await post("/__proto__", MEMO)).status, 404);
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal(runs, 0);
    const res = await post("/organize", MEMO);
    assert.deepEqual(await res.json(), { title: "치과", summary: "치과 예약", tags: ["병원"] });
  });
});

test("주인을 모르면 막고, 다음 요청에서 다시 확인한다", async () => {
  let owner = null;
  await withServer({ run: ok, getOwner: async () => owner }, async (post) => {
    assert.equal((await post("/organize", MEMO)).status, 503);
    owner = OWNER;
    assert.equal((await post("/organize", MEMO)).status, 200);
  });
});

test("로그와 오류에 메모 내용이 없다", async () => {
  const run = async (_t, input) => {
    if (input.question) throw new Error("claude exit 1");
    return ok();
  };
  await withServer({ run }, async (post, logs) => {
    await post("/organize", MEMO);
    const res = await post("/ask", { question: "비밀이야기 뭐였지", memos: [MEMO] });
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "ai_failed" });
    await post("/비밀이야기", MEMO);
    assert.equal(logs.length, 3);
    assert.ok(!/비밀이야기|%EB|치과|example/.test(logs.join("\n")));
  });
});

test("시간당 횟수를 넘으면 429, 한 시간 뒤 풀린다", async () => {
  let t = 0;
  await withServer({ run: ok, now: () => t }, async (post) => {
    for (let i = 0; i < PER_HOUR["/organize"]; i++) assert.equal((await post("/organize", MEMO)).status, 200);
    assert.equal((await post("/organize", MEMO)).status, 429);
    t = 3_600_000;
    assert.equal((await post("/organize", MEMO)).status, 200);
  });
});

test("연결이 끊기면 실행을 멈추고 자리를 돌려준다", async () => {
  let started;
  const running = new Promise((r) => (started = r));
  let aborted;
  const stopped = new Promise((r) => (aborted = r));
  let first = true;
  const run = (_t, _i, signal) => {
    if (!first) return ok();
    first = false;
    started();
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => (aborted(), reject(new Error("aborted")))),
    );
  };
  await withServer({ run }, async (post) => {
    const cancel = new AbortController();
    const pending = post("/organize", MEMO, HEADERS, cancel.signal).catch(() => "cancelled");
    await running;
    cancel.abort();
    assert.equal(await pending, "cancelled");
    await stopped;
    assert.equal((await post("/organize", MEMO)).status, 200);
  });
});

test("켜기는 주인만, 아는 PC 에만 신호를 보내고 Claude 를 부르지 않는다", async () => {
  const sent = [];
  let fail = false;
  const wake = async (target) => {
    if (fail) throw new Error("EACCES 192.168.0.1");
    sent.push(target);
  };
  const run = async () => assert.fail("Claude 를 불렀다");
  await withServer({ run, wake }, async (post, logs) => {
    const pc = { pc: "desktop-fig0egd" };
    assert.equal((await post("/wake", pc, { ...HEADERS, "Tailscale-User-Login": "you@example.com" })).status, 403);
    const unknown = await post("/wake", { pc: "nwat" });
    assert.equal(unknown.status, 404);
    assert.deepEqual(await unknown.json(), { error: "unknown_pc" });
    assert.equal(sent.length, 0);
    assert.deepEqual(await (await post("/wake", pc)).json(), { ok: true });
    assert.equal(sent.length, 1);
    fail = true;
    const failed = await post("/wake", pc);
    assert.equal(failed.status, 502);
    assert.deepEqual(await failed.json(), { error: "wake_failed" });
    assert.match(logs[2], /^\/wake 200 /);
  });
});

test("에이전트 선택·한도 폴백·/health 상태 노출", async () => {
  const now = Date.parse("2027-01-01T12:00:00.000Z");
  const payload = {
    agy_availability: { state: "alive", available_for_llm: true },
    quotas: {
      claude: { measured_at: "2027-01-01T11:50:00.000Z", groups: [{ name: null, five_hour: { used_pct: 95, resets_at: "2027-01-01T14:00:00.000Z" }, weekly: { used_pct: 20, resets_at: "2027-01-07T00:00:00.000Z" } }] },
      agy: { measured_at: "2027-01-01T11:50:00.000Z", groups: [{ name: "Gemini", five_hour: { used_pct: 10, resets_at: "2027-01-01T14:00:00.000Z" }, weekly: { used_pct: 30, resets_at: "2027-01-07T00:00:00.000Z" } }] },
    },
  };
  let polls = 0;
  const picker = createAgentPicker({
    fetchFn: async () => {
      polls += 1;
      return Response.json(payload);
    },
    now: () => now,
  });
  await picker.refresh();
  assert.equal(polls, 1);

  const used = [];
  let agyMode = "ok";
  const runners = {
    agy: async () => {
      used.push("agy");
      if (agyMode === "error") throw new Error("agy exit 1");
      if (agyMode === "timeout") throw Object.assign(new Error("agy exit timeout"), { timeout: true });
      if (agyMode === "quota") throw Object.assign(new Error("agy quota"), { quota: true });
      return ok();
    },
    claude: async () => {
      used.push("claude");
      return ok();
    },
  };

  const sampleCommit = "a".repeat(40);
  await withServer({ picker, runners, commit: sampleCommit, pid: 4321 }, async (post, logs, base) => {
    // /health 에 commit·pid·activeAgent·checkedAt 노출
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), {
      ok: true,
      commit: sampleCommit,
      pid: 4321,
      activeAgent: "agy",
      checkedAt: "2027-01-01T12:00:00.000Z",
    });

    // 요청 시 추가 폴링 없이 agy 상수로 실행
    assert.equal((await post("/organize", MEMO)).status, 200);
    assert.equal(polls, 1);
    assert.deepEqual(used, ["agy"]);

    // 일반 오류 → 이번 요청만 claude 로 폴백하고 /health activeAgent 는 agy 유지
    agyMode = "error";
    assert.equal((await post("/organize", MEMO)).status, 200);
    assert.deepEqual(used, ["agy", "agy", "claude"]);
    assert.equal((await (await fetch(`${base}/health`)).json()).activeAgent, "agy");

    // 시간 초과 → 반대쪽으로 넘기지 않고 502 반환
    agyMode = "timeout";
    assert.equal((await post("/organize", MEMO)).status, 502);
    assert.deepEqual(used, ["agy", "agy", "claude", "agy"]);
    assert.equal((await (await fetch(`${base}/health`)).json()).activeAgent, "agy");

    // agy 한도 초과 → claude 로 자동 폴백하고 상수 갱신
    agyMode = "quota";
    assert.equal((await post("/organize", MEMO)).status, 200);
    assert.deepEqual(used, ["agy", "agy", "claude", "agy", "agy", "claude"]);
    assert.equal((await (await fetch(`${base}/health`)).json()).activeAgent, "claude");

    // 다음 요청은 곧바로 claude 로 실행
    assert.equal((await post("/organize", MEMO)).status, 200);
    assert.deepEqual(used, ["agy", "agy", "claude", "agy", "agy", "claude", "claude"]);
    assert.ok(!/비밀이야기|치과/.test(logs.join("\n")));
  });
});

test("readRepoCommit: 환경변수 우선, 없으면 git HEAD, 실패하면 null", () => {
  const sha = "AbCd".repeat(10);
  assert.equal(readRepoCommit("/unused", { env: { MEMO_AI_COMMIT_SHA: sha } }), sha.toLowerCase());
  assert.equal(
    readRepoCommit("/repo", {
      env: {},
      execFileSyncFn: () => Buffer.from(`${sha}\n`),
    }),
    sha.toLowerCase(),
  );
  assert.equal(
    readRepoCommit("/repo", {
      env: {},
      execFileSyncFn: () => {
        throw new Error("no git");
      },
    }),
    null,
  );
});

test("/portfolio/parse 와 /screenshots/classify: 인증·크기·라우트별 동시성·에이전트 선택·로그 차단", async () => {
  const JPEG = { mediaType: "image/jpeg", data: "/9j/4AAQ" };
  const picker = createAgentPicker({
    fetchFn: async () =>
      Response.json({
        agy_availability: { state: "alive", available_for_llm: true },
        quotas: {
          claude: { measured_at: "2027-01-01T11:50:00.000Z", groups: [{ name: null, five_hour: { used_pct: 90, resets_at: "2027-01-01T14:00:00.000Z" }, weekly: null }] },
          agy: { measured_at: "2027-01-01T11:50:00.000Z", groups: [{ name: "Gemini", five_hour: { used_pct: 10, resets_at: "2027-01-01T14:00:00.000Z" }, weekly: null }] },
        },
      }),
    now: () => Date.parse("2027-01-01T12:00:00.000Z"),
  });
  await picker.refresh();
  assert.equal(picker.current(), "agy");

  const calls = [];
  let releaseShot;
  const shotBlocked = new Promise((r) => (releaseShot = r));
  let shotStarted;
  const waitShotStart = new Promise((r) => (shotStarted = r));

  const runners = {
    agy: async (task, input) => {
      calls.push({ agent: "agy", hasImage: Boolean(input.image || input.images) });
      return {
        broker: "키움증권",
        assets: [{ kind: "buy", market: "KR", name: "삼성전자", symbol: "005930", currency: "KRW", quantity: "10", average: "", price: "71,000", cost: "", value: "", profit: "" }],
      };
    },
    claude: async (task, input) => {
      calls.push({ agent: "claude", model: task.model ?? "sonnet", hasImage: Boolean(input.image || input.images) });
      if (input.images) {
        shotStarted();
        await shotBlocked;
        return { photos: [{ number: 1, kind: "receipt" }, { number: 2, kind: "chat" }] };
      }
      return { broker: "토스증권", assets: [] };
    },
  };

  await withServer({ picker, runners }, async (post, logs) => {
    // 인증 없는 요청은 403
    const { "Tailscale-User-Login": _, ...anonymous } = HEADERS;
    assert.equal((await post("/portfolio/parse", { text: "삼성전자 10주" }, anonymous)).status, 403);
    assert.equal((await post("/screenshots/classify", { images: [JPEG] }, anonymous)).status, 403);

    // 1) /portfolio/parse 글만 → activeAgent(agy) 실행
    const textRes = await post("/portfolio/parse", { text: "비밀계좌 삼성전자 10주 71000원 매수" });
    assert.equal(textRes.status, 200);
    const textBody = await textRes.json();
    assert.equal(textBody.broker, "키움증권");
    assert.equal(textBody.assets[0].price, "71000");

    // 2) /portfolio/parse 이미지 포함 → activeAgent 가 agy 여도 claude 로만 실행
    const imgRes = await post("/portfolio/parse", { image: JPEG });
    assert.equal(imgRes.status, 200);
    assert.deepEqual(await imgRes.json(), { broker: "토스증권", assets: [] });

    // 3) 400·413 입력 검사
    assert.equal((await post("/portfolio/parse", { text: " " })).status, 400);
    assert.equal((await post("/portfolio/parse", { text: "가".repeat(4001) })).status, 413);
    assert.equal((await post("/screenshots/classify", { images: [] })).status, 400);
    assert.equal((await post("/screenshots/classify", { images: Array(11).fill(JPEG) })).status, 413);

    // 4) /screenshots/classify 는 2MB 넘는 본문도 허용(6.2MB까지)하고, 동시 실행은 1개로 제한하되 다른 라우트 1자리는 남긴다
    const bigShot = { mediaType: "image/jpeg", data: `/9j/${"A".repeat(400_000)}` };
    const shot1 = post("/screenshots/classify", { images: [bigShot, bigShot, bigShot, bigShot, bigShot, bigShot] });
    await waitShotStart;
    // 같은 라우트 두 번째 요청은 429 busy
    const shot2 = await post("/screenshots/classify", { images: [JPEG] });
    assert.equal(shot2.status, 429);
    assert.deepEqual(await shot2.json(), { error: "busy" });
    // 다른 라우트(/portfolio/parse)는 남은 1자리로 처리 가능
    const parallel = await post("/portfolio/parse", { text: "카카오 5주" });
    assert.equal(parallel.status, 200);
    releaseShot();
    const shot1Res = await shot1;
    assert.equal(shot1Res.status, 200);
    assert.deepEqual(await shot1Res.json(), { kinds: ["receipt", "chat", null, null, null, null] });

    assert.deepEqual(calls, [
      { agent: "agy", hasImage: false },
      { agent: "claude", model: "sonnet", hasImage: true },
      { agent: "claude", model: "haiku", hasImage: true },
      { agent: "agy", hasImage: false },
    ]);
    assert.ok(!/비밀계좌|삼성전자|\/9j\//.test(logs.join("\n")));
  });
});
