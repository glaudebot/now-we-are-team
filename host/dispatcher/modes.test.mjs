import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { applyModeSettings, createModeStore, isGoOrder, makeMeetingChecker, makeModeResolver, isDevLocked, parseModes, pickMode } from "./modes.mjs";
import { buildClaudeArgs, buildPrompt, isAgyCodeReviewTrigger, makeClaudeRunner } from "./server.mjs";

const ROOM = "19841971-052b-4a4b-bd8a-66f8a5a47032";
const VIDEO_ROOM = "742778ed-15df-44bb-839e-69cf885de0b8";
const config = parseModes(readFileSync(new URL("./modes.json", import.meta.url), "utf8"));
const user = (content, extra = {}) => ({ seq: 10, sender_type: "user", content, ...extra });
const pick = (m, inMeeting) => pickMode(m, { isReview: isAgyCodeReviewTrigger, inMeeting });

test("modes.json: 대화만 medium, 나머지는 high", () => {
  const efforts = Object.fromEntries(Object.entries(config.modes).map(([id, m]) => [id, m.effort]));
  assert.deepEqual(efforts, { chat: "medium", dev: "high", review: "high", meeting: "high", video: "high" });
});

test("parseModes: 잘못된 모델·노력강도·빠진 모드·없는 방 모드는 거절", () => {
  const base = () => JSON.parse(JSON.stringify(config));
  const bad = (fn) => {
    const c = base();
    fn(c);
    assert.throws(() => parseModes(JSON.stringify(c)));
  };
  bad((c) => (c.modes.dev.model = "opus & calc"));
  bad((c) => (c.modes.dev.effort = "very-high"));
  bad((c) => delete c.modes.meeting);
  bad((c) => (c.rooms[ROOM] = "nope"));
  assert.throws(() => parseModes("{"));
});

test("isGoOrder: 실제 방 메시지로 진행 지시와 질문을 가른다", () => {
  for (const t of ["고고", "모드 고고", "2번 가자", "미해결건 지금 개발하자", "서명키 백업 완료, 캘린더 고고", "영상까지 네온 하이로 바꾸고 1차 진행하자", "@claude 이것도 고쳐줘", "다 반영해줘", "2 진행", "응 진행", "이대로 개발", "1, 3번 진행!", "진행해도 돼", "글자 크게 해줘", "버튼 없애줘"])
    assert.equal(isGoOrder(user(t)), true, t);
  for (const t of ["이제 남은일은 없지?", "agy모드도 정해줘", "너 동영상도 만들 수 있니?", "할일에 우유 추가해줘", "이거 진행해줘?", "메이플이긴해", "우리만드려고한 모드 아웃라인 말해줘", "", "진행 상황 알려줘", "아직 개발은 하지 말고 방법만 설명해줘", "거기서 개발을하면 어떡해", "명시적인 진행 요청이 있을 때만 진행하면 좋을 것 같은데", "이거 고칠 수 있어?", "나중에 진행하면 돼"])
    assert.equal(isGoOrder(user(t)), false, t);
  assert.equal(isGoOrder({ sender_type: "pickle", content: "@claude 이어서 작업해줘." }), true);
  assert.equal(isGoOrder({ sender_type: "pickle", content: `검증 결과예요. ${"가".repeat(80)} 고쳐줘` }), false);
});

test("pickMode: 리뷰 → 회의 → 개발 → 대화", () => {
  assert.equal(pick({ sender_type: "agy", content: "agy/x 리뷰 부탁", metadata: { kind: "review_request", branch: "agy/x" } }), "review");
  assert.equal(pick(user("@claude 회의: 새 앱 만들자")), "meeting");
  assert.equal(pick({ sender_type: "muse", content: "보완안이에요" }, true), "meeting");
  assert.equal(pick(user("✓ 승인합니다 (#1)", { metadata: { kind: "approval_decision", decision: "approved" } })), "dev");
  assert.equal(pick(user("거절", { metadata: { kind: "approval_decision", decision: "rejected" } })), "chat");
  const review = (status) => ({ sender_type: "agy", content: "리뷰", metadata: { kind: "review_result", review: { status } } });
  assert.equal(pick(review("changes_requested")), "dev");
  assert.equal(pick(review("approved")), "chat");
  assert.equal(pick(user("이제 남은거 뭐있지")), "chat");
});

test("makeModeResolver: 방 지정이 먼저, 조회 실패는 대화, 회의 확인은 답장일 때만", async () => {
  let trigger = user("고고");
  let fetched = 0;
  let checked = 0;
  const resolve = makeModeResolver({
    getConfig: () => config,
    defaultModel: "sonnet",
    fetchTrigger: async () => (fetched++, trigger),
    checkMeeting: async () => (checked++, true),
    isReview: isAgyCodeReviewTrigger,
  });
  assert.deepEqual(await resolve({ roomId: VIDEO_ROOM, seq: 10 }), {
    mode: "video", name: "영상", model: "claude-opus-5-6", effort: "high", reason: "room", devLocked: false,
  });
  assert.equal(fetched, 1);
  assert.equal((await resolve({ roomId: ROOM, seq: 10 })).mode, "dev");
  trigger = null;
  assert.equal((await resolve({ roomId: ROOM, seq: 10 }, null)).reason, "fallback");
  trigger = { seq: 10, sender_type: "pickle", content: "오늘 Todo list 브리핑 부탁해.", reply_to_seq: null };
  assert.equal((await resolve({ roomId: ROOM, seq: 10 })).mode, "chat");
  assert.equal(checked, 0);
  trigger = { seq: 10, sender_type: "muse", content: "최종안 부탁해요", reply_to_seq: 9 };
  assert.equal((await resolve({ roomId: ROOM, seq: 10 })).mode, "meeting");
});

test("makeModeResolver: 직접 고른 모드가 방 지정보다 먼저고, 사용자 메시지의 아는 모드만 본다", async () => {
  const resolve = makeModeResolver({
    getConfig: () => config,
    defaultModel: "sonnet",
    fetchTrigger: async () => null,
    checkMeeting: async () => false,
    isReview: isAgyCodeReviewTrigger,
  });
  const chosen = await resolve({ roomId: VIDEO_ROOM, seq: 10 }, user("이거 뭐야?", { metadata: { mode: "chat" } }));
  assert.deepEqual([chosen.mode, chosen.reason], ["chat", "chosen"]);
  assert.equal((await resolve({ roomId: ROOM, seq: 10 }, user("고고", { metadata: { mode: "toString" } }))).mode, "dev");
  assert.equal((await resolve({ roomId: ROOM, seq: 10 }, { sender_type: "pickle", content: "안녕", metadata: { mode: "dev" } })).mode, "chat");
  assert.equal((await resolve({ roomId: VIDEO_ROOM, seq: 10 })).mode, "video"); // 조회 실패해도 방 지정은 지킨다
});

test("applyModeSettings·createModeStore: 바꾼 값만 덮고 틀린 값은 기본값, 비우면 되돌아온다", () => {
  const next = applyModeSettings(config, {
    names: { chat: "잡담" },
    claude: { dev: { model: "claude-fable-5-2", effort: "max" }, chat: { model: "a & calc", effort: "very" }, review: { model: "--resume" } },
  });
  assert.deepEqual(next.modes.dev, { name: "개발", model: "claude-fable-5-2", effort: "max" });
  assert.deepEqual(next.modes.chat, { ...config.modes.chat, name: "잡담" });
  assert.deepEqual(next.modes.review, config.modes.review);
  assert.deepEqual(next.rooms, config.rooms);

  const store = createModeStore({ base: config, defaultModel: "sonnet" });
  assert.equal(store.apply({}), false);
  assert.equal(store.apply({ claude: { dev: { effort: "max" } } }), true);
  assert.equal(store.get().modes.dev.effort, "max");
  assert.equal(store.report().active.dev.effort, "max");
  assert.equal(store.report().defaults.dev.effort, "high");
  assert.equal(store.apply({}), true);
  assert.deepEqual(store.get(), config);
});

test("makeMeetingChecker: 앞선 최근 사용자 메시지만 본다. 오류는 false", async () => {
  let messages = [user("회의: 주제", { seq: 5 }), { seq: 6, sender_type: "agy", content: "수정안" }];
  let url;
  const fetchFn = async (u) => ((url = u), { ok: true, json: async () => ({ messages }) });
  const check = makeMeetingChecker({ roomApiBase: "http://x/", agentKey: "k", fetchFn });
  assert.equal(await check({ roomId: ROOM, seq: 10 }), true);
  assert.equal(url, `http://x/api/messages?roomId=${ROOM}&before_seq=10&limit=40`);
  messages = [...messages, user("고마워", { seq: 7 })];
  assert.equal(await check({ roomId: ROOM, seq: 10 }), false);
  const dead = makeMeetingChecker({ roomApiBase: "http://x", agentKey: "k", fetchFn: async () => { throw new Error("x"); } });
  assert.equal(await dead({ roomId: ROOM, seq: 10 }), false);
});

test("buildClaudeArgs: --effort 를 붙인다", () => {
  assert.deepEqual(buildClaudeArgs(["-p"], "m", "high"), ["-p", "--model", "m", "--effort", "high"]);
  assert.deepEqual(buildClaudeArgs(["-p"], "", ""), ["-p"]);
});

test("isGoOrder: 긴 숫자·공백이 이어져도 바로 끝난다 (리뷰 #7180)", () => {
  const started = performance.now();
  for (const t of ["1".repeat(5000), "1   ".repeat(2000), "1" + " ".repeat(5000)]) assert.equal(isGoOrder(user(`${t}가`)), false);
  assert.ok(performance.now() - started < 1000);
  for (const t of ["2번진행", "1, 3 번으로 진행", "12 진행"]) assert.equal(isGoOrder(user(t)), true, t);
});

test("isDevLocked: 사용자 메시지로 시작한 대화 모드와 못 읽은 트리거만 막는다 (#7149)", () => {
  assert.equal(isDevLocked("chat", user("이거 왜 이래")), true);
  assert.equal(isDevLocked("chat", null), true);
  assert.equal(isDevLocked("chat", { sender_type: "agy", content: "리뷰: 승인" }), false);
  for (const id of ["dev", "review", "meeting", "video"]) assert.equal(isDevLocked(id, user("x")), false, id);
});

test("makeModeResolver: 대화를 직접 고르면 진행 지시여도 잠그고, 개발을 고르면 푼다", async () => {
  const resolve = makeModeResolver({
    getConfig: () => config,
    defaultModel: "",
    fetchTrigger: async () => null,
    checkMeeting: async () => false,
    isReview: isAgyCodeReviewTrigger,
  });
  const locked = async (m) => (await resolve({ roomId: ROOM, seq: 10 }, m)).devLocked;
  assert.equal(await locked(user("고쳐줘", { metadata: { mode: "chat" } })), true);
  assert.equal(await locked(user("이거 뭐야", { metadata: { mode: "dev" } })), false);
  assert.equal(await locked(user("고쳐줘")), false);
  assert.equal(await locked(user("거절", { metadata: { kind: "approval_decision", decision: "rejected" } })), true);
});

test("makeClaudeRunner: 개발을 막는 세션은 대화 설정과 프롬프트로 띄우고, 답장 전용이 먼저다", async () => {
  // 자식이 --settings 값과 프롬프트 첫 글자들을 견줘 종료 코드로 알려 준다
  const code = `let p="";process.stdin.on("data",d=>p+=d).on("end",()=>{const a=process.argv;const s=a[a.indexOf("--settings")+1];process.exit({"main.json":10,"chat.json":11,"light.json":12}[s]+(p.startsWith(s.slice(0,4).toUpperCase())?0:50))})`;
  const run = makeClaudeRunner({
    bin: process.platform === "win32" ? `"${process.execPath}"` : process.execPath,
    args: ["-e", `eval(Buffer.from('${Buffer.from(code).toString("base64")}','base64').toString())`, "--", "--settings", "main.json"].map((a) =>
      process.platform === "win32" && a.includes("(") ? `"${a}"` : a),
    cwd: process.cwd(),
    timeoutMs: 10_000,
    template: "MAIN",
    proxyBase: "http://x/room",
    childEnv: process.env,
    resolveModel: async (job) => ({ model: "", effort: "", devLocked: job.lock }),
    light: { settingsPath: "light.json", template: "LIGH", timeoutMs: 10_000 },
    chat: { settingsPath: "chat.json", template: "CHAT" },
  });
  assert.equal((await run({ roomId: ROOM, seq: 1, from: "", lock: false })).code, 10);
  assert.equal((await run({ roomId: ROOM, seq: 2, from: "", lock: true })).code, 11);
  assert.equal((await run({ roomId: ROOM, seq: 3, from: "", lock: true, light: true })).code, 12);
});

test("대화 모드 프롬프트·설정: 치환이 남지 않고 코드 쓰기를 막되 지침 pull 은 된다", () => {
  const read = (f) => readFileSync(new URL(f, import.meta.url), "utf8");
  const p = buildPrompt(`${read("prompt-chat.md")}\n${read("prompt.md")}`, { roomId: ROOM, seq: 9, from: "", sessionId: "sid" }, "http://127.0.0.1:3101/room", "C:\\dev\\claude");
  assert.doesNotMatch(p, /\{\{/);
  const { deny } = JSON.parse(read("claude-settings-chat.json")).permissions;
  for (const rule of ["Edit", "Write", "NotebookEdit", "PowerShell", "Bash(git commit:*)", "Bash(git -C * push *)", "Bash(git -C * checkout *)", "Bash(*claude-deploy.mjs*)"])
    assert.ok(deny.includes(rule), rule);
  assert.ok(!deny.some((r) => r.includes("pull")));
});
