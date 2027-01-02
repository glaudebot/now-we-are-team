// 메모 AI 서버의 실행 레인·시간당 횟수 제한.
// CLI 텍스트(text)·CLI 이미지(image)·외부 API(external)를 따로 세어 서로 429 busy 로 막지 않는다.
import { HttpError } from "./request.mjs";

export const HOUR_MS = 3_600_000;

export const DEFAULT_LANE_LIMITS = Object.freeze({
  text: 2,
  image: 2,
  external: 4,
});

const isPositiveInt = (v) => Number.isInteger(v) && v > 0;

/** 문자열·함수·null 가운데 레인 이름을 꺼낸다. */
export function resolveLane(laneSpec, input) {
  if (laneSpec === null || laneSpec === undefined) return null;
  const name = typeof laneSpec === "function" ? laneSpec(input) : laneSpec;
  if (name === null || name === undefined) return null;
  if (typeof name !== "string" || !name) throw new Error("invalid lane");
  return name;
}

export function createSlotManager({ laneLimits = DEFAULT_LANE_LIMITS, now = Date.now } = {}) {
  const limits = Object.create(null);
  const runningByLane = Object.create(null);
  for (const [name, limit] of Object.entries(laneLimits)) {
    if (!name || !isPositiveInt(limit)) throw new Error(`invalid lane limit: ${name}`);
    limits[name] = limit;
    runningByLane[name] = 0;
  }

  const runningByRoute = Object.create(null);
  const recentByRoute = Object.create(null);

  function take({ path, lane = null, maxRunning = null, perHour = null }) {
    if (lane !== null && !Object.hasOwn(limits, lane)) {
      throw new Error(`unknown lane: ${lane}`);
    }
    const t = now();
    let recent = null;
    if (perHour !== null && perHour !== undefined) {
      const prev = recentByRoute[path] ?? [];
      recent = prev.filter((at) => t - at < HOUR_MS);
      recentByRoute[path] = recent;
    }

    if (lane !== null && runningByLane[lane] >= limits[lane]) {
      throw new HttpError(429, "busy");
    }
    if (maxRunning !== null && maxRunning !== undefined && (runningByRoute[path] ?? 0) >= maxRunning) {
      throw new HttpError(429, "busy");
    }
    if (recent && recent.length >= perHour) {
      throw new HttpError(429, "limit");
    }

    if (recent) recent.push(t);
    if (lane !== null) runningByLane[lane] += 1;
    if (maxRunning !== null && maxRunning !== undefined) {
      runningByRoute[path] = (runningByRoute[path] ?? 0) + 1;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (lane !== null) runningByLane[lane] -= 1;
      if (maxRunning !== null && maxRunning !== undefined) {
        runningByRoute[path] -= 1;
      }
    };
  }

  function snapshot() {
    const out = {};
    for (const name of Object.keys(runningByLane)) out[name] = runningByLane[name];
    return out;
  }

  return {
    take,
    snapshot,
    hasLane: (name) => Object.hasOwn(limits, name),
  };
}
