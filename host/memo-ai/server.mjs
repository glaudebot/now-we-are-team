// 폰 앱(not-a-memo, not-a-remote, not-a-voice, not-a-portfolio, not-a-optimizer)용 AI 서버. 폰 → Tailscale Serve(:8444, tailnet 안에서만) → 127.0.0.1:3103 → Claude·Agy CLI
// 의존성 없음 (Node 내장만). 실행: node host/memo-ai/server.mjs  (start.ps1 이 띄운다)
//
//   POST /organize             {title, body}                     → {title, summary, tags}
//   POST /ask                  {question, memos:[{title, body}]} → {answer, sources:[메모 번호, 1부터]}
//   POST /command              {text, volume, muted, apps:[이름], folders:[이름], buttons:[이름]}
//                              → {steps:[{type, value?}], reason}. launch·folder·button 의 value 는 그 목록의 번호 (1부터)
//   POST /portfolio/parse      {text?, image?}                   → {broker, assets:[...]} (이미지는 Claude 전용, 글만이면 Claude·Agy)
//   POST /screenshots/classify {images:[...]}                    → {kinds:[분류|null]} (Claude Haiku 전용, 1~10장)
//   POST /wake                 {pc: Tailscale 이름}              → {ok}. 매직 패킷만 보내고 AI 는 부르지 않는다
//   POST /transcribe           {audio: base64 WAV}               → {text}. 말이 없으면 빈 글자. Groq 로 보내고 AI 는 부르지 않는다
//   POST /voice                {id, text}                        → {status, message, token}. 일정·할 일·알람을 방 앱에서 추가·조회하고, 수정·삭제는 음성 요청함에 쌓는다. 데스크톱 조작은 바로 한다 (voice.mjs, pc.mjs)
//   POST /voice/act            {token}                           → {status, message, token}. 추가 취소, 데스크톱 끄기·재시작·절전 실행
//   GET  /health               → {ok, commit, pid, activeAgent, checkedAt}
//
// 메모·질문·시킨 말·녹음·캡처·답은 메모리에서만 다루고 DB·파일·로그에 쓰지 않는다 (/voice 로 넣은 일정·할 일·알람과 음성 요청은 방 앱 DB 에 들어간다). 로그에는 경로·결과·걸린 시간만 남긴다.
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentPicker, createAgentRunner } from "./agent-picker.mjs";
import { runAgy } from "./agy.mjs";
import { ASK, ORGANIZE, runClaude, toAnswer, toOrganized } from "./claude.mjs";
import { COMMAND, parseCommand, toCommand } from "./command.mjs";
import { parsePortfolio, PORTFOLIO_MAX_BODY, PORTFOLIO_PARSE, toPortfolioDraft } from "./portfolio.mjs";
import { HttpError, parseInput, readJson, tailscaleOwner } from "./request.mjs";
import { parseScreenshots, SCREENSHOT_CLASSIFY, SHOTS_MAX_BODY, toShotKinds } from "./screenshots.mjs";
import { parseAudio, toTranscript, transcribe } from "./transcribe.mjs";
import { createVoice, parseVoice } from "./voice.mjs";
import { parseWake, sendWake } from "./wake.mjs";

export const PORT = 3103;
const SHA40_RE = /^[0-9a-f]{40}$/i;

/** 기동 시 실행 중인 저장소 커밋 SHA 를 한 번 읽는다 (환경변수 우선, 없으면 git HEAD) */
export function readRepoCommit(repoDir, { env = process.env, execFileSyncFn = execFileSync } = {}) {
  const fromEnv = String(env.MEMO_AI_COMMIT_SHA || env.HOST_GIT_COMMIT_SHA || "").trim();
  if (SHA40_RE.test(fromEnv)) return fromEnv.toLowerCase();
  try {
    const out = execFileSyncFn("git", ["-C", repoDir, "rev-parse", "HEAD"], { timeout: 5_000, windowsHide: true })
      .toString("utf8")
      .trim();
    return SHA40_RE.test(out) ? out.toLowerCase() : null;
  } catch {
    return null;
  }
}
const MAX_RUNNING = 2;
const ROUTES = {
  "/organize": { perHour: 60, task: ORGANIZE, parse: (body) => parseInput("/organize", body), finish: toOrganized },
  "/ask": { perHour: 20, task: ASK, parse: (body) => parseInput("/ask", body), finish: (v, input) => toAnswer(v, input.memos.length) },
  "/command": { perHour: 60, task: COMMAND, parse: parseCommand, finish: toCommand },
  "/portfolio/parse": { perHour: 60, maxBody: PORTFOLIO_MAX_BODY, task: PORTFOLIO_PARSE, parse: parsePortfolio, finish: toPortfolioDraft },
  "/screenshots/classify": {
    perHour: 300,
    maxRunning: 1,
    maxBody: SHOTS_MAX_BODY,
    task: SCREENSHOT_CLASSIFY,
    parse: parseScreenshots,
    finish: (v, input) => toShotKinds(v, input.images.length),
  },
  "/transcribe": { perHour: 60, parse: parseAudio, finish: toTranscript },
  "/voice": { perHour: 60, parse: parseVoice, finish: (v) => v },
};
export const PER_HOUR = Object.fromEntries(Object.entries(ROUTES).map(([path, r]) => [path, r.perHour]));

export function createMemoAi({
  getOwner = tailscaleOwner,
  run,
  runners,
  picker,
  listen = transcribe,
  wake = sendWake,
  callRoom,
  pc,
  log = () => {},
  now = Date.now,
  commit = null,
  pid = process.pid,
} = {}) {
  let owner = null;
  let running = 0;
  const agentPicker = picker ?? createAgentPicker({ log, now });
  const activeRun =
    run ??
    createAgentRunner({
      picker: agentPicker,
      runners: { claude: runClaude, agy: runAgy, ...runners },
      log,
    });
  const voice = createVoice({ run: activeRun, call: callRoom, pc, wake, now });
  const direct = { "/transcribe": listen, "/voice": voice.ask };
  const recent = Object.fromEntries(Object.keys(ROUTES).map((path) => [path, []]));
  const runningByRoute = Object.fromEntries(Object.keys(ROUTES).map((path) => [path, 0]));

  /** Tailscale Serve 가 붙이는 계정 헤더를 본다 (밖에서 넣은 값은 Serve 가 지운다). 주인을 모르면 막는다. */
  async function checkUser(req) {
    // 폰 브라우저에서 열린 웹페이지가 대신 부르지 못하게 한다. 앱은 Origin 을 보내지 않는다.
    if (req.headers.origin || !/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
      throw new HttpError(403, "forbidden");
    }
    const login = req.headers["tailscale-user-login"];
    if (!login) throw new HttpError(403, "forbidden");
    owner ??= await getOwner();
    if (!owner) throw new HttpError(503, "owner_unknown");
    if (login.toLowerCase() !== owner.toLowerCase()) throw new HttpError(403, "forbidden");
  }

  function takeSlot(path, maxRunning) {
    const t = now();
    recent[path] = recent[path].filter((at) => t - at < 3_600_000);
    if (running >= MAX_RUNNING) throw new HttpError(429, "busy");
    if (maxRunning && runningByRoute[path] >= maxRunning) throw new HttpError(429, "busy");
    if (recent[path].length >= PER_HOUR[path]) throw new HttpError(429, "limit");
    recent[path].push(t);
    running += 1;
    runningByRoute[path] += 1;
  }

  async function handle(req, res, path) {
    if (req.method === "GET" && path === "/health") return { ok: true, commit, pid, ...agentPicker.snapshot() };
    if (req.method === "POST" && path === "/wake") {
      await checkUser(req);
      const target = parseWake(await readJson(req));
      if (!target) throw new HttpError(404, "unknown_pc");
      try {
        await wake(target);
      } catch {
        throw new HttpError(502, "wake_failed");
      }
      return { ok: true };
    }
    if (req.method === "POST" && path === "/voice/act") {
      await checkUser(req);
      return await voice.act((await readJson(req))?.token);
    }
    if (req.method !== "POST" || !Object.hasOwn(ROUTES, path)) throw new HttpError(404, "not_found");
    const route = ROUTES[path];
    await checkUser(req);
    const input = route.parse(await readJson(req, route.maxBody));
    if (!input) throw new HttpError(400, "bad_request");
    takeSlot(path, route.maxRunning);
    // 앱에서 AI 를 끄거나 잠기면 연결이 끊긴다. 그때 실행 중인 Claude 도 멈춘다.
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    try {
      const result = route.finish(await (route.task ? activeRun(route.task, input, gone.signal) : direct[path](input, gone.signal)), input);
      if (!result) throw new Error("no usable value");
      return result;
    } finally {
      running -= 1;
      runningByRoute[path] -= 1;
    }
  }

  return createServer(async (req, res) => {
    const started = now();
    const path = (req.url ?? "").split("?")[0];
    let status = 200;
    let body;
    let why = "";
    try {
      body = await handle(req, res, path);
    } catch (e) {
      status = e instanceof HttpError ? e.status : 502;
      why = ` ${e.message}`;
      body = { error: e instanceof HttpError ? e.message : "ai_failed" };
    }
    if (path !== "/health") {
      const known = ["/wake", "/voice/act"].includes(path) || Object.hasOwn(ROUTES, path) ? path : "(모르는 경로)";
      log(`${known} ${status}${why} ${now() - started}ms`);
    }
    if (res.destroyed) return;
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
    // 다 읽지 않은 큰 본문은 계속 받지 않는다.
    if (status === 413) req.destroy();
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const logDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "logs");
  mkdirSync(logDir, { recursive: true });
  const kst = () => new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
  const log = (message) => appendFileSync(join(logDir, "memo-ai.log"), `[${kst()}] ${message}\n`);
  const picker = createAgentPicker({ log });
  const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const commit = readRepoCommit(repoDir);
  const server = createMemoAi({ log, picker, commit, pid: process.pid });
  server.on("close", () => picker.stop());
  server.listen(PORT, "127.0.0.1", () => {
    log(`메모 AI 서버 시작 127.0.0.1:${PORT} (commit=${commit?.slice(0, 7) ?? "unknown"}, pid=${process.pid})`);
    picker.start();
  });
}
