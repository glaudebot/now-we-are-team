// 메모 AI 서버의 기능(라우트) 레지스트리.
// 새 기능을 추가할 때는 server.mjs 의 인증·한도·에이전트 선택·로그를 건드리지 않고
// 공통 규칙({ path, parse, perHour, maxBody, maxRunning, lane, supportsAgy, task|execute, finish })으로 여기에 등록한다.
import { ALARM_JUDGE, ALARM_JUDGE_MAX_BODY, parseAlarmJudge, toPhotoVerdict } from "./alarm.mjs";
import {
  CALENDAR_COMMAND,
  CALENDAR_PARSE,
  CALENDAR_PARSE_MAX_BODY,
  parseCalendarCommand,
  parseCalendarParse,
  toCalendarParseResponse,
  toCommandResult,
} from "./calendar.mjs";
import { ASK, ORGANIZE, toAnswer, toOrganized } from "./claude.mjs";
import { COMMAND, parseCommand, toCommand } from "./command.mjs";
import { DEFAULT_LANE_LIMITS } from "./lanes.mjs";
import { parsePortfolio, PORTFOLIO_MAX_BODY, PORTFOLIO_PARSE, toPortfolioDraft } from "./portfolio.mjs";
import { HttpError, parseInput } from "./request.mjs";
import { parseScreenshots, SCREENSHOT_CLASSIFY, SHOTS_MAX_BODY, toShotKinds } from "./screenshots.mjs";
import { parseAudio, toTranscript } from "./transcribe.mjs";
import { parseVoice } from "./voice.mjs";
import { parseWake } from "./wake.mjs";

const isPositiveInt = (v) => Number.isInteger(v) && v > 0;

/**
 * 기능 정의 하나를 검증하고 실행 가능한 형태로 정규화한다.
 * - task 기반: activeRun(boundTask, input, signal) 으로 실행하며 supportsAgy 를 태스크에 결합한다.
 * - execute 기반: 외부 API(Groq)나 복합 흐름(/voice, /wake 등)을 직접 실행한다.
 */
export function defineRoute(spec, { laneLimits = DEFAULT_LANE_LIMITS } = {}) {
  if (!spec || typeof spec !== "object") throw new Error("route spec must be an object");
  const { path, parse, perHour = null, maxBody, maxRunning = null, lane = null, supportsAgy, task, execute, finish } = spec;

  if (typeof path !== "string" || !path.startsWith("/") || path === "/health") {
    throw new Error(`invalid route path: ${path}`);
  }
  if (typeof parse !== "function") throw new Error(`route ${path} requires parse()`);
  const hasTask = task !== undefined && task !== null;
  const hasExecute = typeof execute === "function";
  if (hasTask === hasExecute) throw new Error(`route ${path} must define either task or execute`);
  if (hasTask && typeof task !== "object") throw new Error(`route ${path} task must be an object`);
  if (perHour !== null && !isPositiveInt(perHour)) throw new Error(`route ${path} invalid perHour`);
  if (maxRunning !== null && !isPositiveInt(maxRunning)) throw new Error(`route ${path} invalid maxRunning`);
  if (maxBody !== undefined && !isPositiveInt(maxBody)) throw new Error(`route ${path} invalid maxBody`);
  if (finish !== undefined && typeof finish !== "function") throw new Error(`route ${path} invalid finish`);
  if (supportsAgy !== undefined && typeof supportsAgy !== "boolean" && typeof supportsAgy !== "function") {
    throw new Error(`route ${path} invalid supportsAgy`);
  }
  if (lane !== null && typeof lane !== "function") {
    if (typeof lane !== "string" || !Object.hasOwn(laneLimits, lane)) {
      throw new Error(`route ${path} unknown lane: ${lane}`);
    }
  }

  const boundTask = hasTask
    ? supportsAgy !== undefined
      ? Object.freeze({ ...task, supportsAgy })
      : task
    : null;

  return Object.freeze({
    path,
    lane,
    perHour,
    maxRunning,
    maxBody,
    supportsAgy: supportsAgy ?? (hasTask ? (task.supportsAgy ?? true) : false),
    task: boundTask,
    execute: hasExecute ? execute : null,
    parse,
    finish: finish ?? ((v) => v),
  });
}

/** 라우트 목록을 null-prototype 조회표·경로 목록·시간당 한도표로 컴파일한다. */
export function buildRoutes(specs, { laneLimits = DEFAULT_LANE_LIMITS } = {}) {
  if (!Array.isArray(specs)) throw new Error("routes must be an array");
  const map = Object.create(null);
  const paths = [];
  const perHour = {};
  for (const spec of specs) {
    const route = defineRoute(spec, { laneLimits });
    if (Object.hasOwn(map, route.path)) throw new Error(`duplicate route path: ${route.path}`);
    map[route.path] = route;
    paths.push(route.path);
    if (route.perHour !== null) perHour[route.path] = route.perHour;
  }
  return {
    map: Object.freeze(map),
    paths: Object.freeze(paths),
    perHour: Object.freeze(perHour),
  };
}

export const DEFAULT_ROUTES = Object.freeze([
  {
    path: "/organize",
    lane: "text",
    perHour: 60,
    supportsAgy: true,
    task: ORGANIZE,
    parse: (body) => parseInput("/organize", body),
    finish: toOrganized,
  },
  {
    path: "/ask",
    lane: "text",
    perHour: 20,
    supportsAgy: true,
    task: ASK,
    parse: (body) => parseInput("/ask", body),
    finish: (v, input) => toAnswer(v, input.memos.length),
  },
  {
    path: "/command",
    lane: "text",
    perHour: 60,
    supportsAgy: true,
    task: COMMAND,
    parse: parseCommand,
    finish: toCommand,
  },
  {
    path: "/portfolio/parse",
    lane: (input) => (input?.image ? "image" : "text"),
    perHour: 60,
    maxBody: PORTFOLIO_MAX_BODY,
    supportsAgy: PORTFOLIO_PARSE.supportsAgy,
    task: PORTFOLIO_PARSE,
    parse: parsePortfolio,
    finish: toPortfolioDraft,
  },
  {
    path: "/screenshots/classify",
    lane: "image",
    perHour: 300,
    maxRunning: 1,
    maxBody: SHOTS_MAX_BODY,
    supportsAgy: false,
    task: SCREENSHOT_CLASSIFY,
    parse: parseScreenshots,
    finish: (v, input) => toShotKinds(v, input.images.length),
  },
  {
    path: "/calendar/parse",
    lane: (input) => (input?.image ? "image" : "text"),
    perHour: 60,
    maxBody: CALENDAR_PARSE_MAX_BODY,
    supportsAgy: CALENDAR_PARSE.supportsAgy,
    task: CALENDAR_PARSE,
    parse: parseCalendarParse,
    finish: toCalendarParseResponse,
  },
  {
    path: "/calendar/command",
    lane: "text",
    perHour: 60,
    supportsAgy: true,
    task: CALENDAR_COMMAND,
    parse: parseCalendarCommand,
    finish: (v, input) => toCommandResult(v, input.events),
  },
  {
    path: "/alarms/judge",
    lane: "image",
    perHour: 60,
    maxRunning: 1,
    maxBody: ALARM_JUDGE_MAX_BODY,
    supportsAgy: false,
    task: ALARM_JUDGE,
    parse: parseAlarmJudge,
    finish: toPhotoVerdict,
  },
  {
    path: "/transcribe",
    lane: "external",
    perHour: 60,
    supportsAgy: false,
    parse: parseAudio,
    execute: (input, { listen, signal }) => listen(input, signal),
    finish: toTranscript,
  },
  {
    path: "/voice",
    lane: "text",
    perHour: 60,
    supportsAgy: true,
    parse: parseVoice,
    execute: (input, { voice, signal }) => voice.ask(input, signal),
  },
  {
    path: "/voice/act",
    lane: null,
    supportsAgy: false,
    parse: (body) => ({ token: body?.token }),
    execute: ({ token }, { voice }) => voice.act(token),
  },
  {
    path: "/wake",
    lane: null,
    supportsAgy: false,
    parse: (body) => {
      const target = parseWake(body);
      if (!target) throw new HttpError(404, "unknown_pc");
      return target;
    },
    execute: async (target, { wake }) => {
      try {
        await wake(target);
      } catch {
        throw new HttpError(502, "wake_failed");
      }
      return { ok: true };
    },
  },
]);
