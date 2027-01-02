import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentPicker } from "./agent-picker.mjs";
import { createMemoAi, DEFAULT_ROUTES, PER_HOUR, readRepoCommit } from "./server.mjs";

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
    // /health 에 commit·pid·activeAgent·checkedAt·routes·lanes 노출
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), {
      ok: true,
      commit: sampleCommit,
      pid: 4321,
      activeAgent: "agy",
      checkedAt: "2027-01-01T12:00:00.000Z",
      routes: [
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
      ],
      lanes: { text: 0, image: 0, external: 0 },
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

function fakeWavBase64() {
  const buf = Buffer.alloc(64);
  buf.write("RIFF", 0, "latin1");
  buf.write("WAVEfmt ", 8, "latin1");
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16_000, 24);
  buf.writeUInt16LE(16, 34);
  return buf.toString("base64");
}

test("실행 레인 분리와 /health 실시간 실행 수: text·image·external 이 서로 429 로 막지 않는다", async () => {
  const JPEG = { mediaType: "image/jpeg", data: "/9j/4AAQ" };
  const gates = [];
  const waitGate = (tag) =>
    new Promise((resolve) => {
      gates.push({ tag, resolve });
    });
  const started = [];
  const markStart = (tag) => started.push(tag);

  const run = async (task, input) => {
    if (input.images) {
      markStart("shot");
      await waitGate("shot");
      return { photos: [{ number: 1, kind: "receipt" }] };
    }
    if (input.image) {
      markStart("portfolio-img");
      await waitGate("portfolio-img");
      return { broker: "토스증권", assets: [] };
    }
    markStart("text");
    await waitGate("text");
    return ok();
  };
  const listen = async () => {
    markStart("external");
    await waitGate("external");
    return { segments: [{ text: "일정 보여줘", no_speech_prob: 0.1, avg_logprob: -0.2 }] };
  };

  await withServer({ run, listen }, async (post, _logs, base) => {
    const waitUntil = async (fn) => {
      for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 5));
      assert.ok(fn(), "expected condition to become true");
    };

    // 1) text 레인 2개를 모두 채우면 3번째 text 요청은 429 busy
    const t1 = post("/organize", MEMO);
    const t2 = post("/organize", MEMO);
    await waitUntil(() => started.filter((s) => s === "text").length === 2);
    assert.equal((await post("/organize", MEMO)).status, 429);

    // 2) 같은 시점에 image 레인(스크린샷 + 포트폴리오 이미지)과 external 레인(/transcribe)은 막히지 않고 동시 실행된다
    const s1 = post("/screenshots/classify", { images: [JPEG] });
    const pImg = post("/portfolio/parse", { image: JPEG });
    const ext1 = post("/transcribe", { audio: fakeWavBase64() });
    await waitUntil(() => ["shot", "portfolio-img", "external"].every((k) => started.includes(k)));

    // image 레인 2/2 가 모두 찼으므로 추가 image 요청은 429 busy
    assert.equal((await post("/portfolio/parse", { image: JPEG })).status, 429);

    // /health 에 레인별 실행 중 수가 정확히 보인다
    const live = await (await fetch(`${base}/health`)).json();
    assert.deepEqual(live.lanes, { text: 2, image: 2, external: 1 });

    // 모두 완료하면 0 으로 돌아간다
    while (gates.length) gates.shift().resolve();
    const responses = await Promise.all([t1, t2, s1, pImg, ext1]);
    for (const r of responses) assert.equal(r.status, 200);
    assert.deepEqual((await (await fetch(`${base}/health`)).json()).lanes, { text: 0, image: 0, external: 0 });
  });
});

test("태스크 레지스트리 확장: 새 라우트 1개 등록만으로 인증·한도·에이전트 선택·/health·로그가 자동 적용된다", async () => {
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

  const used = [];
  const customRoute = {
    path: "/custom/judge",
    lane: "image",
    perHour: 2,
    maxBody: 256,
    supportsAgy: false,
    task: { system: "judge", schema: "{}" },
    parse: (body) => (typeof body?.secret === "string" && body.secret.trim() ? { secret: body.secret.trim() } : null),
    finish: (v) => (typeof v?.pass === "boolean" ? { pass: v.pass } : null),
  };

  await withServer(
    {
      picker,
      routes: [...DEFAULT_ROUTES, customRoute],
      runners: {
        agy: async () => {
          used.push("agy");
          return { pass: true };
        },
        claude: async () => {
          used.push("claude");
          return { pass: true };
        },
      },
    },
    async (post, logs, base) => {
      const health = await (await fetch(`${base}/health`)).json();
      assert.ok(health.routes.includes("/custom/judge"));

      // 인증·maxBody·perHour·supportsAgy=false 모두 공통 파이프라인으로 적용
      const { "Tailscale-User-Login": _, ...anonymous } = HEADERS;
      assert.equal((await post("/custom/judge", { secret: "비밀값" }, anonymous)).status, 403);
      assert.equal((await post("/custom/judge", { secret: "a".repeat(300) })).status, 413);
      assert.equal((await post("/custom/judge", { secret: "비밀값1" })).status, 200);
      assert.equal((await post("/custom/judge", { secret: "비밀값2" })).status, 200);
      assert.equal((await post("/custom/judge", { secret: "비밀값3" })).status, 429);
      assert.deepEqual(used, ["claude", "claude"]);
      assert.ok(logs.some((l) => l.startsWith("/custom/judge 200 ")));
      assert.ok(!/비밀값/.test(logs.join("\n")));
    },
  );
});

test("/calendar/parse·/calendar/command·/alarms/judge: 에이전트 선택·동적 KST 날짜·동시 1개 제한·로그 차단", async () => {
  const JPEG = { mediaType: "image/jpeg", data: "/9j/4AAQ" };
  const fixedNow = Date.parse("2026-12-21T16:00:00.000Z"); // KST 2026-12-22
  const picker = createAgentPicker({
    fetchFn: async () =>
      Response.json({
        agy_availability: { state: "alive", available_for_llm: true },
        quotas: {
          claude: { measured_at: "2026-12-21T15:50:00.000Z", groups: [{ name: null, five_hour: { used_pct: 90, resets_at: "2026-12-21T19:00:00.000Z" }, weekly: null }] },
          agy: { measured_at: "2026-12-21T15:50:00.000Z", groups: [{ name: "Gemini", five_hour: { used_pct: 10, resets_at: "2026-12-21T19:00:00.000Z" }, weekly: null }] },
        },
      }),
    now: () => fixedNow,
  });
  await picker.refresh();
  assert.equal(picker.current(), "agy");

  const calls = [];
  let releaseJudge;
  const judgeBlocked = new Promise((r) => (releaseJudge = r));
  let judgeStarted;
  const waitJudgeStart = new Promise((r) => (judgeStarted = r));

  const runners = {
    agy: async (task, input) => {
      calls.push({ agent: "agy", hasKstDate: task.system.includes("2026. 12. 22."), hasImage: Boolean(input.image) });
      if (input.events) {
        return {
          changes: [{ ref: 0, delete: false, title: "치과", start: "2026-12-29", end: "2026-12-29", startTime: "19:00", endTime: "20:00" }],
          message: "",
        };
      }
      return { found: true, title: "치과", start: "2026-12-23", end: "2026-12-23", startTime: "15:00", endTime: "", note: "" };
    },
    claude: async (task, input) => {
      calls.push({ agent: "claude", hasKstDate: task.system.includes("2026. 12. 22."), hasImage: Boolean(input.image) });
      if (input.text?.startsWith("찍어야 할 대상:")) {
        judgeStarted();
        await judgeBlocked;
        return { pass: true, reason: "세면대가 잘 보여요." };
      }
      return { found: false, title: "", start: "", end: "", startTime: "", endTime: "", note: "" };
    },
  };

  const ev = { title: "비밀치과", start: "2026-12-28", end: "2026-12-28", startTime: "19:00", endTime: "20:00", repeat: "NONE" };
  await withServer({ picker, runners, now: () => fixedNow }, async (post, logs) => {
    const { "Tailscale-User-Login": _, ...anonymous } = HEADERS;
    assert.equal((await post("/calendar/parse", { text: "내일 치과" }, anonymous)).status, 403);
    assert.equal((await post("/calendar/command", { text: "옮겨", events: [ev] }, anonymous)).status, 403);
    assert.equal((await post("/alarms/judge", { target: "세면대", image: JPEG }, anonymous)).status, 403);

    // 1) /calendar/parse 글만 → agy 실행 + KST 날짜 주입
    const parseTextRes = await post("/calendar/parse", { text: "비밀예약 내일 3시 치과" });
    assert.equal(parseTextRes.status, 200);
    assert.deepEqual(await parseTextRes.json(), {
      event: { title: "치과", start: "2026-12-23", end: "2026-12-23", startTime: "15:00", endTime: "16:00", note: "" },
    });

    // 2) /calendar/parse 이미지 → claude 전용, found=false 는 200 { event: null }
    const parseImgRes = await post("/calendar/parse", { text: "", image: JPEG });
    assert.equal(parseImgRes.status, 200);
    assert.deepEqual(await parseImgRes.json(), { event: null });

    // 3) /calendar/command → agy 실행 + KST 날짜 주입
    const cmdRes = await post("/calendar/command", { text: "비밀치과 하루 미뤄", events: [ev] });
    assert.equal(cmdRes.status, 200);
    assert.equal((await cmdRes.json()).changes[0].start, "2026-12-29");

    // 4) /alarms/judge → claude 전용, 라우트 동시 1개 제한
    const j1 = post("/alarms/judge", { target: "비밀세면대", image: JPEG });
    await waitJudgeStart;
    assert.equal((await post("/alarms/judge", { target: "세면대", image: JPEG })).status, 429);
    releaseJudge();
    const j1Res = await j1;
    assert.equal(j1Res.status, 200);
    assert.deepEqual(await j1Res.json(), { pass: true, reason: "세면대가 잘 보여요." });

    assert.deepEqual(calls, [
      { agent: "agy", hasKstDate: true, hasImage: false },
      { agent: "claude", hasKstDate: true, hasImage: true },
      { agent: "agy", hasKstDate: true, hasImage: false },
      { agent: "claude", hasKstDate: false, hasImage: true },
    ]);
    assert.ok(!/비밀예약|비밀치과|비밀세면대|\/9j\//.test(logs.join("\n")));
  });
});
