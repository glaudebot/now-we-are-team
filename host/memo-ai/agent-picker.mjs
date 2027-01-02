// 1시간마다 방 서버의 쿼터(heartbeats)를 폴링해 Claude·Agy 중 여유로운 에이전트 상수를 유지한다.
// 요청이 들어올 때는 매번 조회하지 않고 메모리의 activeAgent 만 보고 실행한다.
// 실행 중 한도 초과·일시 실패가 나면 1회 한정 반대 에이전트로 폴백하며, activeAgent 상수는 한도 초과일 때만 바꾼다 (취소·시간 초과는 폴백 제외).
import { inputImages } from "./claude.mjs";

export const HEARTBEATS_URL = "http://127.0.0.1:3101/room/api/agents/heartbeats";
export const POLL_INTERVAL_MS = 60 * 60_000;
export const QUOTA_STALE_MS = 2 * 60 * 60_000;
export const FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_AGENT = "claude";
export const DEFAULT_AGY_GROUP = "Gemini";
export const AGENTS = ["claude", "agy"];

const isAgent = (v) => v === "claude" || v === "agy";

function isFreshTimestamp(iso, now) {
  if (typeof iso !== "string") return false;
  const at = Date.parse(iso);
  return Number.isFinite(at) && now - at <= QUOTA_STALE_MS;
}

/**
 * 한 모델군의 유효 사용률(%)을 구한다: max(five_hour.used_pct, weekly.used_pct).
 * - 유효한 창이 하나도 없거나 숫자가 범위를 벗어나면 null.
 * - resets_at 이 있는 창 가운데 이미 초기화 시각이 지났거나(<= now) 형식이 틀리면 null.
 */
export function groupUsedPct(group, now = Date.now()) {
  if (!group || typeof group !== "object") return null;
  const windows = [group.five_hour, group.weekly].filter((w) => w !== null && w !== undefined);
  if (!windows.length) return null;
  let worst = -1;
  for (const w of windows) {
    if (!w || typeof w !== "object") return null;
    if (typeof w.used_pct !== "number" || !Number.isFinite(w.used_pct) || w.used_pct < 0 || w.used_pct > 100) {
      return null;
    }
    if (w.resets_at !== null && w.resets_at !== undefined) {
      const resetAt = typeof w.resets_at === "string" ? Date.parse(w.resets_at) : NaN;
      if (!Number.isFinite(resetAt) || resetAt <= now) return null;
    }
    if (w.used_pct > worst) worst = w.used_pct;
  }
  return worst >= 0 ? worst : null;
}

function findGroup(groups, name) {
  if (!Array.isArray(groups) || !groups.length) return null;
  if (!name) return groups[0];
  const target = name.trim().toLowerCase();
  return groups.find((g) => typeof g?.name === "string" && g.name.trim().toLowerCase() === target) ?? null;
}

/**
 * GET /api/agents/heartbeats 응답에서 실행할 에이전트를 고른다.
 * - agy_availability.available_for_llm !== true 이면 기본값("claude")
 * - claude·agy 어느 한쪽이라도 쿼리가 없거나 measured_at 이 2시간을 넘었거나 resets_at 이 지났으면 기본값("claude")
 * - Agy 사용률이 Claude 보다 낮을 때만 "agy", 같거나 높으면 "claude"
 */
export function pickAgentFromHeartbeats(payload, { now = Date.now(), agyGroup = DEFAULT_AGY_GROUP } = {}) {
  if (!payload || typeof payload !== "object") return { agent: DEFAULT_AGENT, reason: "invalid_payload" };
  if (payload.agy_availability?.available_for_llm !== true) return { agent: DEFAULT_AGENT, reason: "agy_unavailable" };

  const claudeQuota = payload.quotas?.claude;
  const agyQuota = payload.quotas?.agy;
  if (!claudeQuota || !agyQuota) return { agent: DEFAULT_AGENT, reason: "quota_missing" };
  if (!isFreshTimestamp(claudeQuota.measured_at, now) || !isFreshTimestamp(agyQuota.measured_at, now)) {
    return { agent: DEFAULT_AGENT, reason: "quota_stale" };
  }

  const claudeGroup = findGroup(claudeQuota.groups, null);
  const targetAgyGroup = findGroup(agyQuota.groups, agyGroup);
  if (!claudeGroup || !targetAgyGroup) return { agent: DEFAULT_AGENT, reason: "group_missing" };

  const claudeUsed = groupUsedPct(claudeGroup, now);
  const agyUsed = groupUsedPct(targetAgyGroup, now);
  if (claudeUsed === null || agyUsed === null) return { agent: DEFAULT_AGENT, reason: "quota_expired" };

  return agyUsed < claudeUsed ? { agent: "agy", reason: "quota" } : { agent: "claude", reason: "quota" };
}

/** 1시간 폴링으로 activeAgent 상수를 관리한다. start() 를 부르기 전에는 타이머·네트워크를 열지 않는다. */
export function createAgentPicker({
  url = HEARTBEATS_URL,
  intervalMs = POLL_INTERVAL_MS,
  agyGroup = DEFAULT_AGY_GROUP,
  fetchFn = fetch,
  now = Date.now,
  log = () => {},
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  let activeAgent = DEFAULT_AGENT;
  let checkedAt = null;
  let timer = null;
  let version = 0;

  function apply(next, reason) {
    const prev = activeAgent;
    activeAgent = next;
    if (prev !== next) log(`agent ${prev}->${next} (${reason})`);
  }

  async function refresh() {
    const startedVersion = ++version;
    let picked;
    try {
      const res = await fetchFn(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`http_${res.status}`);
      const payload = await res.json();
      picked = pickAgentFromHeartbeats(payload, { now: now(), agyGroup });
    } catch {
      picked = { agent: DEFAULT_AGENT, reason: "fetch_failed" };
      log(`agent poll_failed -> ${DEFAULT_AGENT}`);
    }
    checkedAt = new Date(now()).toISOString();
    // 폴링 도중 실행 폴백(switchTo)이나 다른 갱신이 먼저 반영됐으면 덮어쓰지 않는다.
    if (version === startedVersion) apply(picked.agent, picked.reason);
    return activeAgent;
  }

  return {
    current: () => activeAgent,
    other: (agent = activeAgent) => (agent === "claude" ? "agy" : "claude"),
    snapshot: () => ({ activeAgent, checkedAt }),
    switchTo(nextAgent, reason = "fallback") {
      if (!isAgent(nextAgent)) return activeAgent;
      version += 1;
      apply(nextAgent, reason);
      return activeAgent;
    },
    refresh,
    start() {
      if (timer) return;
      void refresh();
      timer = setIntervalFn(() => {
        void refresh();
      }, intervalMs);
      timer?.unref?.();
    },
    stop() {
      if (!timer) return;
      clearIntervalFn(timer);
      timer = null;
    },
  };
}

function isAborted(err, signal) {
  return Boolean(signal?.aborted || err?.name === "AbortError" || err?.message === "aborted");
}

function isTimeout(err) {
  return Boolean(err?.timeout || err?.name === "TimeoutError" || /\btimeout\b/i.test(String(err?.message ?? "")));
}

function canUseAgy(task, input) {
  if (task?.supportsAgy === false) return false;
  if (typeof task?.supportsAgy === "function") return Boolean(task.supportsAgy(input));
  return !inputImages(input);
}

/**
 * picker 의 activeAgent 상수만 보고 실행한다.
 * 실행 중 한도 초과·일시 실패가 나면 1회 한정 반대 에이전트로 폴백한다.
 * - 한도 초과(quota: true)일 때만 activeAgent 상수도 반대쪽으로 갱신한다.
 * - 앱이 연결을 끊어 취소된 요청(aborted)과 시간 초과(timeout)는 폴백하지 않는다.
 * - Agy CLI 가 지원하지 않는 이미지 입력 등은 Claude 로만 실행하고 Agy 로 폴백하지 않는다.
 */
export function createAgentRunner({ picker, runners, log = () => {} }) {
  return async function runWithFallback(task, input, signal) {
    if (!canUseAgy(task, input)) {
      const runClaudeOnly = runners.claude;
      if (typeof runClaudeOnly !== "function") throw new Error("missing runner: claude");
      return await runClaudeOnly(task, input, signal);
    }
    const primary = picker.current();
    const runPrimary = runners[primary];
    if (typeof runPrimary !== "function") throw new Error(`missing runner: ${primary}`);
    try {
      return await runPrimary(task, input, signal);
    } catch (firstErr) {
      if (isAborted(firstErr, signal) || isTimeout(firstErr)) throw firstErr;
      const secondary = picker.other(primary);
      const runSecondary = runners[secondary];
      if (typeof runSecondary !== "function") throw firstErr;
      const reason = firstErr?.quota ? "quota_fallback" : "error_fallback";
      log(`agent fallback ${primary}->${secondary} (${reason})`);
      const result = await runSecondary(task, input, signal);
      if (firstErr?.quota) picker.switchTo(secondary, reason);
      return result;
    }
  };
}
