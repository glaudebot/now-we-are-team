// 모드: 메시지 성격에 맞춰 Claude 모델·노력강도를 고른다 (#5996). 표와 방별 지정은 modes.json.
// 웹 /worker 의 모드 설정에서 바꾼 값은 하트비트로 받아 이 표 위에 덮는다 (#6017)
// 고르는 순서: 입력창에서 직접 고른 모드 → 방에 정해 둔 모드 → Agy 코드 리뷰 → 회의 → 개발(진행 지시·승인·리뷰 수정 요청) → 대화
// 모드는 작업을 시작할 때 한 번 정하고 도중에 바꾸지 않는다.

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** 자동 판단이 고르는 모드. modes.json 에 꼭 있어야 한다 */
const REQUIRED_MODES = ["chat", "dev", "review", "meeting"];
// server.mjs MODEL_NAME_RE 와 같다 (Windows shell:true 로 넘기므로 메타문자를 막는다)
const MODEL_NAME_RE = /^[A-Za-z0-9._:@[\]-]+$/;

/** modes.json 내용을 검사한다. 틀리면 이유를 담아 throw */
export function parseModes(text) {
  const raw = JSON.parse(text);
  const modes = {};
  for (const [id, m] of Object.entries(raw?.modes ?? {})) {
    const name = typeof m?.name === "string" && m.name.trim() ? m.name.trim() : id;
    const model = m?.model ?? "";
    const effort = m?.effort ?? "";
    if (typeof model !== "string" || (model && !MODEL_NAME_RE.test(model))) throw new Error(`${id} 모드의 모델 이름이 잘못됐어요`);
    if (effort !== "" && !EFFORTS.includes(effort)) throw new Error(`${id} 모드의 노력강도는 ${EFFORTS.join("·")} 중 하나여야 해요`);
    modes[id] = { name, model, effort };
  }
  const missing = REQUIRED_MODES.filter((id) => !modes[id]);
  if (missing.length) throw new Error(`모드가 빠졌어요: ${missing.join(", ")}`);
  const rooms = {};
  for (const [roomId, id] of Object.entries(raw?.rooms ?? {})) {
    if (!modes[id]) throw new Error(`방 ${roomId.slice(0, 8)} 에 없는 모드를 지정했어요: ${id}`);
    rooms[roomId.toLowerCase()] = id;
  }
  return { modes, rooms };
}

// 웹에서 받은 모델 이름은 "-" 로 시작할 수 없다 (CLI 옵션으로 읽히지 않게)
const isModelName = (v) => typeof v === "string" && v.length <= 80 && !v.startsWith("-") && /^[A-Za-z0-9._:/-]+$/.test(v);

/**
 * 웹에서 바꾼 값을 기본 표 위에 덮는다. 틀린 값은 건너뛰고 기본값을 쓴다.
 * settings: { names: {id: 이름}, claude: {id: {model, effort}} }
 */
export function applyModeSettings(base, settings) {
  const modes = {};
  for (const [id, m] of Object.entries(base.modes)) {
    const name = settings?.names?.[id];
    const { model, effort } = settings?.claude?.[id] ?? {};
    modes[id] = {
      name: typeof name === "string" && name.trim() ? name.trim().slice(0, 20) : m.name,
      model: isModelName(model) ? model : m.model,
      effort: EFFORTS.includes(effort) ? effort : m.effort,
    };
  }
  return { ...base, modes };
}

/** 지금 쓰는 모드 표. 웹 설정이 오면 바꾸고, 하트비트로 알릴 표를 만든다 */
export function createModeStore({ base, defaultModel, log }) {
  let current = base;
  const table = (config) =>
    Object.fromEntries(
      Object.entries(config.modes).map(([id, m]) => [id, { model: m.model || defaultModel, ...(m.effort ? { effort: m.effort } : {}) }]),
    );
  return {
    get: () => current,
    /** 바뀌었으면 true */
    apply(settings) {
      const next = applyModeSettings(base, settings);
      if (JSON.stringify(next) === JSON.stringify(current)) return false;
      current = next;
      log?.(`모드 설정 적용: ${describeModes(next, defaultModel)}`);
      return true;
    },
    report: () => ({ active: table(current), defaults: table(base) }),
  };
}

export function describeModes(config, defaultModel) {
  return Object.values(config.modes).map((m) => `${m.name}=${m.model || defaultModel || "CLI 기본"}/${m.effort || "기본"}`).join(", ");
}

/** 사용자가 입력창에서 직접 고른 모드. 없거나 표에 없으면 null */
function chosenMode(message, config) {
  const id = message?.sender_type === "user" ? message.metadata?.mode : null;
  return typeof id === "string" && Object.hasOwn(config.modes, id) ? id : null;
}

const MEETING_RE = /^\s*(@\w+\s+)*회의\s*[:：]/;
export const isMeetingMessage = (m) => MEETING_RE.test(typeof m?.content === "string" ? m.content : "");

const GO_RE = new RegExp(
  [
    "고고|ㄱㄱ",
    "(?:진행|시작|개발|구현|작업|수정|반영|추가)\\s*(?:하자|해\\s*줘|해\\s*주세요|해라|하세요|해\\s*[.!~]*$)",
    "(?:적용|변경|삭제|개선|교체)\\s*해\\s*(?:줘|주세요)|게\\s*해\\s*(?:줘|주세요)",
    "(?:진행|시작|개발|구현|작업|수정|반영)\\s*(?:부탁|해\\s*봐|해도\\s*(?:돼|좋아))",
    "(?:만들어|고쳐|바꿔|넣어|빼|지워|없애|옮겨|줄여|늘려|맞춰)\\s*(?:줘|주세요|봐)|만들자|고치자|바꾸자",
    "(?:\\d+\\s*번|이걸로|그걸로|이대로|그대로|순서대로)(?:으로)?\\s*가자",
  ].join("|"),
);
/** "2 진행", "응 진행", "이대로 개발"처럼 그 말뿐인 짧은 지시 (#7149). 같은 글자를 두 갈래로 읽을 수 있으면 긴 숫자·공백에서 멈추니 갈래를 하나로 둔다 (리뷰 #7180) */
const SHORT_GO_RE =
  /^(?:(?:응|네|넵|예|그래|좋아|오케이|ok|ㅇㅋ)[\s,.!~]*)?(?:(?:\d+(?!\d)(?:\s*번)?|이걸로|그걸로|이대로|그대로|전부|모두|다)(?:으로|로|은|만|도)?[\s,]*)*(?:진행|시작|개발|구현|승인)\s*[.!~]*$/i;
const SCHEDULE_RE = /일정|할\s*일/;
/** 사람이 쓴 짧은 지시만 본다. 다른 에이전트의 긴 보고에는 같은 말이 섞여 있어 길이로 거른다 */
const AGENT_ORDER_MAX_CHARS = 80;

/** "고고", "2번 가자", "고쳐줘" 같은 진행 지시인지. 물음표로 끝나면 질문으로 본다 */
export function isGoOrder(message) {
  const text = String(message?.content ?? "").replace(/^\s*(@\w+\s+)+/, "").trim();
  if (!text || /[?？]\s*$/.test(text)) return false;
  if (message.sender_type !== "user" && text.length > AGENT_ORDER_MAX_CHARS) return false;
  if (SCHEDULE_RE.test(text) && !/고고|ㄱㄱ|개발|구현/.test(text)) return false; // "할 일 추가해줘"는 가벼운 일
  return GO_RE.test(text) || SHORT_GO_RE.test(text);
}

/**
 * 트리거 메시지로 모드를 고른다 (방별 지정은 makeModeResolver 가 먼저 본다).
 * inMeeting: 가장 최근 사용자 메시지가 "회의:" 인 흐름의 차례인지
 */
export function pickMode(message, { isReview, inMeeting = false }) {
  if (isReview(message)) return "review";
  if (inMeeting || (message.sender_type === "user" && isMeetingMessage(message))) return "meeting";
  const meta = message.metadata ?? {};
  if (meta.kind === "approval_decision") return meta.decision === "approved" ? "dev" : "chat";
  if (meta.review?.status === "changes_requested") return "dev";
  if (meta.kind) return "chat";
  return isGoOrder(message) ? "dev" : "chat";
}

/**
 * 개발을 막을 세션인지 (#7149): 사용자 메시지로 시작한 대화 모드. 트리거를 못 읽었으면 막는 쪽으로 본다.
 * 다른 에이전트가 부른 대화 모드(리뷰 승인 뒤 카드 올리기 등)는 이미 승인된 흐름이라 막지 않는다.
 */
export const isDevLocked = (mode, message) => mode === "chat" && (!message || message.sender_type === "user");

/** 트리거 앞의 가장 최근 사용자 메시지가 "회의:" 인지 방 API 로 확인한다. 실패하면 false */
export function makeMeetingChecker({ roomApiBase, agentKey, fetchFn = fetch, timeoutMs = 3_000 }) {
  const base = roomApiBase.replace(/\/+$/, "");
  return async (job) => {
    try {
      const url = `${base}/api/messages?roomId=${encodeURIComponent(job.roomId)}&before_seq=${job.seq}&limit=40`;
      const res = await fetchFn(url, {
        headers: { Authorization: `Bearer ${agentKey}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return false;
      const list = (await res.json())?.messages ?? [];
      const last = list.filter((m) => m?.sender_type === "user" && m.seq < job.seq).sort((a, b) => b.seq - a.seq)[0];
      return isMeetingMessage(last);
    } catch {
      return false;
    }
  };
}

/** getConfig: 지금 쓰는 표 (createModeStore). 작업의 모드를 정해 {mode, name, model, effort, reason, devLocked} 을 돌려준다. 모델을 비운 모드는 defaultModel 을 쓴다 */
export function makeModeResolver({ getConfig, defaultModel, fetchTrigger, checkMeeting, isReview, log }) {
  return async (job, prefetchedTrigger) => {
    const config = getConfig(); // 작업 중에 설정이 바뀌어도 시작할 때 값을 쓴다
    const msg = prefetchedTrigger ?? (await fetchTrigger(job));
    const result = (id, reason) => {
      const m = config.modes[id];
      return { mode: id, name: m.name, model: m.model || defaultModel, effort: m.effort, reason, devLocked: isDevLocked(id, msg) };
    };
    const chosen = chosenMode(msg, config);
    if (chosen) return result(chosen, "chosen");
    const roomMode = config.rooms[job.roomId.toLowerCase()];
    if (roomMode) return result(roomMode, "room");
    if (!msg) {
      log?.(`모드 판별 조회 실패 #${job.seq} → ${config.modes.chat.name}`);
      return result("chat", "fallback");
    }
    // 회의 차례를 넘기는 메시지는 앞 단계에 대한 답장이다. 예약 브리핑 요청처럼 새로 시작한 메시지는 회의가 아니다
    const mayBeMeeting = msg.sender_type !== "user" && msg.reply_to_seq && !msg.metadata?.kind;
    const inMeeting = mayBeMeeting ? await checkMeeting(job) : false;
    return result(pickMode(msg, { isReview, inMeeting }), "auto");
  };
}
