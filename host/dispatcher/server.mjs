// M1-2 디스패처: 방 앱이 보낸 @claude 깨움을 받아 PC 에서 `claude -p` 로 돌린다 (claude.ai 예약 작업 Fire URL 대체).
// 의존성 없음 (Node 내장만). 실행: node host/dispatcher/server.mjs  (설정은 host\.env.local)
//
//   POST /fire          {room_id, trigger_seq, from}  → 202 (큐에 넣음). 인증: Authorization: Bearer <DISPATCHER_SECRET>
//   POST /fire          {agent:"agy", kind}           → Agy 워커 127.0.0.1 /wake 로 넘김 (M1-3). 202 = 워커가 받음, 502 = 못 받음
//   GET  /health        → {ok, running, queued, reloading, paused, commit, pid}. running 은 일반 작업, 없으면 답장 전용 작업의 번호
//   POST /defer         {trigger_seq}                → 답장 전용 세션이 "코드 작업이라 못 해요" 하고 대기열로 돌려보냄 (#5523)
//   ANY  /room/<경로>    → ROOM_API_BASE/<경로> 로 넘김 + Authorization: Bearer <AGENT_KEY_CLAUDE> 를 붙임
//                          (클라우드 세션의 프록시 역할. 키는 claude 자식 프로세스에 넘기지 않는다)
//   POST /reload-room   {trigger_seq?}               → 방 서버 리로드 즉시 깨움 + 해당 작업 중 방 서버 교체 허용(교착 방지)
//   GET  /vercel/<경로>  → VERCEL_API_BASE/<경로> (선택적 백업, VERCEL_API_BASE 설정 시) + 같은 키. 읽기만
//
// 127.0.0.1 에만 연다 (Funnel·LAN 에 안 엶). 같은 PC 의 방 서버만 부른다.
import { createServer } from "node:http";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { appendFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  createAutoReloader,
  makeGitShaReaders,
  makePowerShellReloader,
  makeReloadFailNotifier,
} from "./auto-reload.mjs";
import { makeHostShaReaders, makeSelfUpdater } from "./self-update.mjs";
import { createRemote, makeStartRunner } from "./remote.mjs";
import { makeQueueStore } from "./queue-store.mjs";
import { describeFailure } from "./fail-reason.mjs";
import { makePrefetcher } from "./prefetch.mjs";
import { createModeStore, describeModes, makeMeetingChecker, makeModeResolver, parseModes } from "./modes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOST_DIR = resolve(HERE, "..");

/** host\.env.local 을 읽는다 (KEY=VALUE, # 주석). process.env 에는 넣지 않는다: 자식 프로세스로 새지 않게 */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 1) continue;
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, i).trim()] = v;
  }
  return out;
}

function sameSecret(a, b) {
  const ha = createHash("sha256").update(String(a)).digest();
  const hb = createHash("sha256").update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

/** Agy 깨움 종류 (워커 scripts/agy-wake.mjs WAKE_KINDS 와 같음). 모르는 값은 inbox */
export const AGY_WAKE_KINDS = ["inbox", "review", "command", "obsidian"];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 깨움 본문 검사. 이름은 표시용이라 줄바꿈·제어문자를 빼고 40자로 자른다 (프롬프트 주입 막기) */
export function parseFire(body) {
  const roomId = typeof body?.room_id === "string" ? body.room_id.trim() : "";
  const seq = Number(body?.trigger_seq);
  if (!UUID_RE.test(roomId)) return { error: "room_id 형식이 올바르지 않아요." };
  if (!Number.isSafeInteger(seq) || seq <= 0) return { error: "trigger_seq 가 올바르지 않아요." };
  const from = String(body?.from ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").trim().slice(0, 40);
  return { job: { roomId, seq, from } };
}

/** 프롬프트 틀(prompt.md)에 깨움 값을 넣는다. 미리 읽은 글(prefetched)은 치환하지 않고 그대로 끝에 붙인다 */
export function buildPrompt(template, job, proxyBase, workdir = "", prefetched = "") {
  const filled = template
    .replaceAll("{{REPLY_SCRIPT}}", join(HERE, "reply.mjs").replaceAll("\\", "/"))
    .replaceAll("{{ROOM_ID}}", job.roomId)
    .replaceAll("{{SEQ}}", String(job.seq))
    .replaceAll("{{ROOM_API}}", proxyBase)
    .replaceAll("{{DISPATCHER}}", proxyBase.replace(/\/room$/, ""))
    .replaceAll("{{WORKDIR}}", workdir)
    .replaceAll("{{SESSION_ID}}", job.sessionId ?? "")
    .replaceAll("{{MAIN_SEQ}}", String(job.besideSeq ?? ""))
    .replaceAll("{{PAYLOAD}}", [`room_id: ${job.roomId}`, `trigger_seq: ${job.seq}`, `from: ${job.from}`].join("\n"));
  return prefetched ? `${filled}\n${prefetched}\n` : filled;
}

export const DEFAULT_CLAUDE_MODEL = "sonnet";
export const DEFAULT_CLAUDE_REVIEW_MODEL = "claude-opus-5-6";
const MODEL_NAME_RE = /^[A-Za-z0-9._:@[\]-]+$/;

/**
 * 모델 설정값을 검증·정규화한다.
 * - 비어 있으면 fallback 반환
 * - default / none / off 이면 "" 반환 (--model 생략)
 * - Windows shell:true 환경에서 메타문자 주입을 막기 위해 허용 문자만 받는다
 */
export function normalizeModelOption(raw, fallback = "") {
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const v = String(raw).trim();
  if (/^(?:default|none|off)$/i.test(v)) return "";
  if (!MODEL_NAME_RE.test(v)) throw new Error(`잘못된 모델 이름이에요: ${v}`);
  return v;
}

/**
 * 방 Claude 기본 인자. 묻지 않고 돌고, claude.ai 커넥터·MCP(--strict-mcp-config),
 * 슬래시 명령·스킬 목록(--disable-slash-commands), 동기화 플러그인·훅(claude-settings.json)을 끈다.
 */
export function baseClaudeArgs(permissionMode, settingsPath) {
  return [
    "-p",
    "--permission-mode",
    permissionMode || "bypassPermissions",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--settings",
    settingsPath,
  ];
}

/** 기본 CLI 인자에 --model·--effort 를 안전하게 붙인다 */
export function buildClaudeArgs(baseArgs, model, effort = "") {
  return [...baseArgs, ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])];
}

/**
 * 트리거가 사용자가 배포 대기 카드의 "반영" 버튼을 눌러 보낸 승인인지 판별한다.
 * scripts/claude-deploy.mjs 의 isClaudeDeployApproval 과 같은 조건.
 */
export function isClaudeDeployApprovalTrigger(message) {
  if (!message || typeof message !== "object") return false;
  if (message.sender_type !== "user") return false;
  if (message.metadata?.kind !== "approval_decision") return false;
  if (message.metadata?.decision !== "approved") return false;
  if (message.metadata?.action !== "deploy") return false;
  if (!Number.isInteger(message.reply_to_seq) || message.reply_to_seq <= 0) return false;
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  return mentions.includes("claude");
}

/** claude-deploy.mjs stdout 마지막 JSON 한 줄을 파싱한다 */
export function parseLastJsonLine(text) {
  const lines = String(text || "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // ignore non-JSON lines
    }
  }
  return null;
}

/**
 * 반영 승인(#N deploy)을 Claude LLM 없이 scripts/claude-deploy.mjs 로 직접 실행한다 (0토큰).
 * 스크립트가 방에 deploy_done / deploy_failed 를 이미 올렸거나 중복으로 건너뛰면 code: 0 으로 처리해
 * createDispatcher 의 onFail 중복 답장을 막는다. 스크립트 자체가 실행 실패(종료 코드 2 등)하면 그대로 실패 반환.
 */
export function makeDirectDeployRunner({
  nodeBin = process.execPath,
  scriptPath,
  cwd,
  proxyBase,
  timeoutMs = 30 * 60_000,
  logFile,
  childEnv,
  log,
  syncRepo,
}) {
  return async (job) => {
    if (!existsSync(scriptPath)) {
      log?.(`직접 반영 스크립트 없음 (${scriptPath}) → Claude 세션으로 넘김`);
      return { fallbackToClaude: true };
    }
    if (syncRepo) {
      await syncRepo().catch((e) => {
        log?.(`직접 반영 전 repo 동기화 건너뜀: ${e instanceof Error ? e.message : e}`);
      });
    }
    return await new Promise((resolveRun) => {
      const win = process.platform === "win32";
      const child = spawn(
        nodeBin,
        [scriptPath, "--room", job.roomId, "--seq", String(job.seq), "--base-url", proxyBase],
        { cwd, env: childEnv, shell: false, windowsHide: true },
      );
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        if (win) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        else child.kill("SIGKILL");
      }, timeoutMs);
      let stdout = "";
      let stderrTail = "";
      child.stdout.on("data", (d) => {
        stdout = (stdout + d.toString("utf8")).slice(-8000);
      });
      child.stderr.on("data", (d) => {
        stderrTail = (stderrTail + d.toString("utf8")).slice(-4000);
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        resolveRun({ code: -1, error: e.message, via: "direct-deploy" });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const parsed = parseLastJsonLine(stdout);
        const tail = [stdout.trim(), stderrTail.trim()].filter(Boolean).join("\n").slice(-2000);
        if (logFile && tail) appendFileSync(logFile, `--- #${job.seq} 직접 반영 출력\n${tail}\n`);
        log?.(
          `직접 반영 #${job.seq} 종료 코드 ${code ?? -1} ok=${parsed?.ok ?? "-"} kind=${parsed?.kind ?? "-"} seq=${parsed?.seq ?? "-"}`,
        );
        if (code === 0) {
          resolveRun({ code: 0, timedOut: false, via: "direct-deploy" });
          return;
        }
        // claude-deploy.mjs 가 방에 deploy_failed 를 이미 올렸거나 중복 건너뛰기(skipped: true) 했으면 onFail 중복 답장을 막는다.
        if (!timedOut && parsed && (parsed.seq != null || parsed.skipped === true)) {
          resolveRun({ code: 0, timedOut: false, via: "direct-deploy", deployFailed: !parsed.ok });
          return;
        }
        resolveRun({ code: code ?? -1, timedOut, via: "direct-deploy" });
      });
    });
  };
}

const EXCLUDED_REVIEW_TRIGGER_KINDS = new Set([
  "review_result",
  "deploy_done",
  "deploy_failed",
  "deploy_skipped",
  "obsidian_deploy_sync",
  "deploy_plan_sync",
  "deploy_request",
]);
const AGY_BRANCH_RE = /\bagy\/[A-Za-z0-9._/-]+/;
const AGY_CODE_CUE_RE = /(?:브랜치|커밋|push|푸시|반영|수정|리뷰|review)/i;
const REVIEW_REQUEST_RE = /(?:코드\s*리뷰|재리뷰|리뷰\s*(?:부탁|요청|해주|해\s*주|다시|확인)|code\s*review|please\s+review)/i;
const REVIEW_WORD_RE = /(?:코드\s*리뷰|재리뷰|리뷰|\breview\b)/i;
const USER_AGY_MENTION_RE = /(?:\bagy\b|아기|에이지와이)/i;
const USER_REVIEW_ASK_RE = /(?:코드\s*리뷰|재리뷰|리뷰\s*(?:해|부탁|요청|좀)|code\s*review)/i;

/** 트리거 메시지가 Agy 코드리뷰(또는 재리뷰) 요청인지 판별한다 */
export function isAgyCodeReviewTrigger(message) {
  if (!message || typeof message !== "object") return false;
  const senderType = typeof message.sender_type === "string" ? message.sender_type.toLowerCase() : "";
  const senderName = typeof message.sender_name === "string" ? message.sender_name.toLowerCase() : "";
  const isAgySender = senderType === "agy" || (!senderType && senderName === "agy");
  const isUserSender = senderType === "user";
  const kind = typeof message.metadata?.kind === "string" ? message.metadata.kind : "";
  const content = typeof message.content === "string" ? message.content : "";

  if (EXCLUDED_REVIEW_TRIGGER_KINDS.has(kind)) return false;

  if (kind === "review_request") {
    return isAgySender || (typeof message.metadata?.branch === "string" && message.metadata.branch.startsWith("agy/"));
  }

  if (isAgySender) {
    if (AGY_BRANCH_RE.test(content) && AGY_CODE_CUE_RE.test(content)) return true;
    return REVIEW_REQUEST_RE.test(content);
  }

  if (isUserSender) {
    if (AGY_BRANCH_RE.test(content) && REVIEW_WORD_RE.test(content)) return true;
    return USER_AGY_MENTION_RE.test(content) && USER_REVIEW_ASK_RE.test(content);
  }

  return false;
}

/**
 * 다른 작업이 도는 동안 답장 전용 세션으로 먼저 답해 볼 메시지인지 판별한다 (#5523).
 * 사용자가 직접 쓴 메시지만. 승인·반영·수동 확인처럼 kind 가 붙은 것과 코드 리뷰 요청은 순서대로 한다.
 */
export function isLightCandidate(message) {
  if (!message || typeof message !== "object") return false;
  if (message.sender_type !== "user" || message.metadata?.kind) return false;
  // 입력창에서 작업 모드를 직접 골랐으면 제 모드로 끝까지 하게 순서를 기다린다 (#6017)
  if (["dev", "review", "video"].includes(message.metadata?.mode)) return false;
  return !isAgyCodeReviewTrigger(message);
}

/** 방 API에서 트리거 메시지 1건을 조회한다. 실패 시 null 반환 (절대 throw하지 않음) */
export function makeTriggerFetcher({ roomApiBase, agentKey, fetchFn = fetch, timeoutMs = 3_000 }) {
  const base = roomApiBase.replace(/\/+$/, "");
  return async (job) => {
    try {
      const afterSeq = Math.max(0, job.seq - 1);
      const url = `${base}/api/messages?roomId=${encodeURIComponent(job.roomId)}&after_seq=${afterSeq}&limit=1`;
      const res = await fetchFn(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${agentKey}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const json = await res.json().catch(() => null);
      const list = Array.isArray(json?.messages) ? json.messages : [];
      return list.find((m) => m?.seq === job.seq) ?? null;
    } catch {
      return null;
    }
  };
}

/** 트리거 성격에 따라 실행 모델을 고른다. 모드(modes.mjs)를 껐거나 modes.json 을 못 읽을 때만 쓴다 */
export function makeModelResolver({ defaultModel, reviewModel, fetchTrigger, log }) {
  return async (job, prefetchedTrigger) => {
    if (!reviewModel || reviewModel === defaultModel) {
      return { model: defaultModel, reason: "default" };
    }
    const msg = prefetchedTrigger !== undefined ? prefetchedTrigger : await fetchTrigger(job);
    if (!msg) {
      log?.(`모델 판별 조회 실패 #${job.seq} → 기본 모델(${defaultModel || "CLI 기본"})`);
      return { model: defaultModel, reason: "fallback" };
    }
    if (isAgyCodeReviewTrigger(msg)) {
      return { model: reviewModel, reason: "agy_review" };
    }
    return { model: defaultModel, reason: "default" };
  };
}

/** 프로세스 트리째 끈다 (Windows 는 shell:true 라 child.kill() 만으로는 손자 프로세스가 남는다) */
export function killProcessTree(pid) {
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
  else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 이미 끝남
    }
  }
}

/**
 * 디스패처 본체. 테스트에서 runJob 을 바꿔 끼운다.
 * opts: { secret, agentKey, roomApiBase, port, log, runJob(job) → Promise<{code, timedOut}>, onFail(job, result),
 *         queueStore: { load, save } (queue-store.mjs), onInterrupted(job),
 *         canRunLight(job) → Promise<boolean>, onRequeue(job, mainSeq) }
 *
 * 작업은 한 번에 하나(running)만 돌고, 그동안 온 질문은 답장 전용 세션(light) 하나가 따로 답한다 (#5523).
 * light 는 답장 말고는 아무것도 바꾸지 않으므로, 못 끝내면 대기열로 되돌려 일반 작업으로 다시 해도 된다.
 * canRunLight 가 없으면 light 를 쓰지 않는다.
 */
export function createDispatcher(opts) {
  const queue = [];
  const seen = new Set(); // 같은 trigger_seq 는 한 번만 (최근 500개)
  let running = null;
  let light = null;
  let pickingLight = false;
  let swapHoldCount = 0;
  let paused = false; // 원격 일시정지: 새 작업을 꺼내지 않는다 (swapHoldCount 와 별개, 큐에는 계속 쌓임)
  let allowRoomSwapSeq = null;
  const idleWaiters = [];
  const log = opts.log ?? (() => {});

  /** 재시작 뒤 이어서 할 수 있게 대기열을 저장한다 */
  function persist() {
    const plain = (j) => ({ room_id: j.roomId, trigger_seq: j.seq, from: j.from });
    opts.queueStore?.save({
      running: running ? plain(running) : null,
      ...(light ? { light: plain(light) } : {}),
      queue: queue.map(plain),
      paused,
    });
  }

  /** 저장된 대기열을 되살린다. 포트를 잡은 뒤 한 번만 부른다 (중복 실행된 디스패처가 같은 일을 하지 않게) */
  function restoreQueue() {
    const saved = opts.queueStore?.load();
    if (!saved) return;
    paused = saved.paused === true;
    const restored = [];
    // 답장 전용 작업은 바꾼 것이 없어 끊겼어도 다시 해도 된다 (이미 답했으면 방이 중복으로 거른다)
    for (const raw of [...(saved.light ? [saved.light] : []), ...(Array.isArray(saved.queue) ? saved.queue : [])]) {
      const { job } = parseFire(raw);
      const key = job && `${job.roomId}:${job.seq}`;
      if (!job || seen.has(key)) continue;
      seen.add(key);
      restored.push(job);
    }
    queue.unshift(...restored);
    if (restored.length) log(`대기열 ${restored.length}건을 이어서 해요: ${restored.map((j) => `#${j.seq}`).join(", ")}`);
    // 실행 중이던 작업은 어디까지 했는지 몰라 다시 돌리지 않고 알리기만 한다
    const { job: interrupted } = saved.running ? parseFire(saved.running) : {};
    persist();
    if (interrupted) {
      log(`실행 중 끊긴 작업 #${interrupted.seq} (다시 돌리지 않음)`);
      Promise.resolve(opts.onInterrupted?.(interrupted)).catch((e) =>
        log(`끊긴 작업 알림 실패 #${interrupted.seq}: ${e instanceof Error ? e.message : e}`),
      );
    }
    kick();
  }

  /** 지금 교체해도 되는지: 답장 전용 세션은 없어야 하고, 일반 작업은 없거나 교체를 허용한 반영이어야 한다 */
  function canSwap(allowDuringDeploy) {
    if (light) return false;
    return !running || (allowDuringDeploy && allowRoomSwapSeq !== null && allowRoomSwapSeq === running.seq);
  }

  function flushIdleWaiters() {
    for (const waiter of idleWaiters.splice(0)) {
      if (canSwap(waiter.allowDuringDeploy)) waiter.resolve();
      else idleWaiters.push(waiter);
    }
  }

  function kick() {
    pump();
    void pumpLight();
  }

  /** 일반 작업이 도는 동안 대기열에서 답장 전용으로 할 만한 것을 하나 골라 돌린다 */
  async function pumpLight() {
    const blocked = () => light || !running || paused || swapHoldCount > 0;
    if (!opts.canRunLight || pickingLight || blocked()) return;
    pickingLight = true;
    let picked = null;
    try {
      for (;;) {
        const job = queue.find((j) => !j.mainOnly);
        if (!job) break;
        const ok = await Promise.resolve(opts.canRunLight(job)).catch(() => false);
        if (!ok) {
          job.mainOnly = true;
          continue;
        }
        if (blocked()) break;
        const i = queue.indexOf(job);
        if (i < 0) continue; // 고르는 사이 일반 작업으로 시작했거나 대기열을 비웠다
        queue.splice(i, 1);
        picked = job;
        break;
      }
    } finally {
      pickingLight = false;
    }
    if (picked) await runLight(picked);
  }

  async function runLight(job) {
    light = job;
    job.light = true;
    job.besideSeq = running.seq;
    persist();
    const started = Date.now();
    job.startedAt = new Date(started).toISOString();
    log(`답장 전용 시작 #${job.seq} (#${job.besideSeq} 작업 중)`);
    let result;
    try {
      result = await opts.runJob(job);
    } catch (e) {
      result = { code: -1, error: e instanceof Error ? e.message : String(e) };
    }
    const sec = Math.round((Date.now() - started) / 1000);
    const requeue = !job.cancelled && (job.deferred || result.timedOut);
    log(`답장 전용 끝 #${job.seq} 종료 코드 ${result.code}${result.timedOut ? " (시간 초과)" : ""} ${sec}초${requeue ? " → 대기열로" : ""}`);
    if (requeue) {
      const at = queue.findIndex((j) => j.seq > job.seq);
      queue.splice(at < 0 ? queue.length : at, 0, { roomId: job.roomId, seq: job.seq, from: job.from, mainOnly: true });
      // 앞 작업이 이미 끝났으면 곧바로 시작하니 알리지 않는다
      if (running) {
        const mainSeq = running.seq;
        Promise.resolve()
          .then(() => opts.onRequeue?.(job, mainSeq))
          .catch((e) => log(`대기 안내 실패 #${job.seq}: ${e instanceof Error ? e.message : e}`));
      }
    } else if (result.code !== 0 && !job.cancelled) {
      try {
        await opts.onFail?.(job, result);
      } catch (e) {
        log(`오류 답장 실패 #${job.seq}: ${e instanceof Error ? e.message : e}`);
      }
    }
    light = null;
    persist();
    flushIdleWaiters();
    kick();
  }

  /** 답장 전용 세션이 코드 작업이라고 알리면, 세션이 끝난 뒤 대기열로 되돌린다 */
  function deferLight(seq) {
    if (!light || light.seq !== seq) return false;
    light.deferred = true;
    return true;
  }

  async function pump() {
    if (running || paused || swapHoldCount > 0 || queue.length === 0) return;
    running = queue.shift();
    persist();
    allowRoomSwapSeq = null;
    const job = running;
    const started = Date.now();
    job.startedAt = new Date(started).toISOString();
    log(`시작 #${job.seq} (방 ${job.roomId.slice(0, 8)})`);
    let result;
    try {
      result = await opts.runJob(job);
    } catch (e) {
      result = { code: -1, error: e instanceof Error ? e.message : String(e) };
    }
    const sec = Math.round((Date.now() - started) / 1000);
    log(`끝 #${job.seq} 종료 코드 ${result.code}${result.timedOut ? " (시간 초과)" : ""} ${sec}초`);
    if (result.code !== 0 && !job.cancelled) {
      try {
        await opts.onFail?.(job, result);
      } catch (e) {
        log(`오류 답장 실패 #${job.seq}: ${e instanceof Error ? e.message : e}`);
      }
    }
    running = null;
    persist();
    allowRoomSwapSeq = null;
    flushIdleWaiters();
    kick();
  }

  /**
   * 방 서버 교체(Swap) 직전 진행 중인 claude 세션이 끝나기를 기다리고, 끝날 때까지 새 작업을 잠근다.
   * allowDuringDeploy: true 이고 allowRoomSwap(running.seq) 이 불린 경우에만 현재 배포 중인 세션과 동시 Swap 을 허용한다.
   */
  async function acquireSwapGate({ allowDuringDeploy = false } = {}) {
    swapHoldCount += 1;
    if (!canSwap(allowDuringDeploy)) {
      await new Promise((resolveIdle) => idleWaiters.push({ resolve: resolveIdle, allowDuringDeploy }));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      swapHoldCount = Math.max(0, swapHoldCount - 1);
      if (swapHoldCount === 0) kick();
    };
  }

  /** 실행 중인 작업을 프로세스 트리째 끈다. 반영(direct-deploy)은 merge/push 가 꼬일 수 있어 막는다 */
  function cancelJob() {
    const target = running ?? light; // 콘솔에 보이는 작업과 같다
    if (!target) return { ok: false, message: "실행 중인 작업이 없어요" };
    if (target.via === "direct-deploy") {
      return { ok: false, message: `반영 #${target.seq} 실행 중이라 중단하지 않았어요 (git 이 꼬일 수 있어요)` };
    }
    if (!target.pid) return { ok: false, message: "아직 프로세스가 시작되지 않았어요. 잠시 뒤 다시 시도해 주세요" };
    target.cancelled = true;
    (opts.killTree ?? killProcessTree)(target.pid);
    log(`원격 중단 #${target.seq} (pid ${target.pid})`);
    return { ok: true, message: `#${target.seq} 작업을 중단했어요` };
  }

  function clearQueue() {
    const n = queue.length;
    for (const j of queue.splice(0)) seen.delete(`${j.roomId}:${j.seq}`);
    persist();
    return n;
  }

  function setPaused(v) {
    paused = Boolean(v);
    persist();
    if (!paused) kick();
  }

  function allowRoomSwap(seq) {
    if (!running || running.seq !== seq) return false;
    allowRoomSwapSeq = seq;
    flushIdleWaiters();
    return true;
  }

  async function readBody(req, limit = 1_000_000) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > limit) throw new Error("too large");
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  }

  function send(res, status, obj) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj));
  }

  async function proxy(req, res, path, apiBase = opts.roomApiBase) {
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req, 60_000_000);
    const headers = {};
    for (const h of ["content-type", "accept"]) if (req.headers[h]) headers[h] = req.headers[h];
    headers.authorization = `Bearer ${opts.agentKey}`;
    const upstream = await fetch(apiBase + path, { method: req.method, headers, body });
    const buf = Buffer.from(await upstream.arrayBuffer());
    const out = {};
    const ct = upstream.headers.get("content-type");
    if (ct) out["Content-Type"] = ct;
    res.writeHead(upstream.status, out);
    res.end(buf);
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health" && req.method === "GET") {
        return send(res, 200, {
          ok: true,
          running: (running ?? light)?.seq ?? null,
          queued: queue.length,
          reloading: swapHoldCount > 0,
          paused,
          commit: opts.commit ?? null,
          pid: opts.pid ?? process.pid,
        });
      }
      if (url.pathname === "/reload-room" && req.method === "POST") {
        let body = {};
        const raw = (await readBody(req, 10_000)).toString("utf8").trim();
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            return send(res, 400, { error: "JSON 이 아니에요." });
          }
        }
        const seq = Number(body?.trigger_seq);
        const allowSwap = Number.isSafeInteger(seq) && seq > 0 ? allowRoomSwap(seq) : false;
        const reload = opts.triggerRoomReload ? opts.triggerRoomReload() : { triggered: false, reason: "disabled" };
        log(`방 서버 즉시 리로드 요청 (trigger_seq=${Number.isSafeInteger(seq) && seq > 0 ? seq : "-"}, allowSwap=${allowSwap}, triggered=${Boolean(reload?.triggered)})`);
        return send(res, reload?.triggered ? 202 : 200, { ok: true, allowSwap, ...reload });
      }
      if (url.pathname === "/defer" && req.method === "POST") {
        let body;
        try {
          body = JSON.parse((await readBody(req, 10_000)).toString("utf8"));
        } catch {
          return send(res, 400, { error: "JSON 이 아니에요." });
        }
        const ok = deferLight(Number(body?.trigger_seq));
        return send(res, ok ? 202 : 409, ok ? { deferred: true } : { error: "답장 전용으로 실행 중인 작업이 아니에요." });
      }
      if (url.pathname === "/fire" && req.method === "POST") {
        const auth = (req.headers.authorization ?? "").match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? "";
        if (!opts.secret || !auth || !sameSecret(auth, opts.secret)) return send(res, 401, { error: "인증 실패" });
        let body;
        try {
          body = JSON.parse((await readBody(req, 10_000)).toString("utf8"));
        } catch {
          return send(res, 400, { error: "JSON 이 아니에요." });
        }
        if (body?.agent === "agy") {
          const kind = AGY_WAKE_KINDS.includes(body.kind) ? body.kind : "inbox";
          if (!opts.wakeAgy) return send(res, 503, { error: "Agy 깨움이 설정되지 않았어요." });
          const ok = await opts.wakeAgy(kind).catch(() => false);
          if (!ok) log(`Agy 깨움 실패 (${kind})`);
          return send(res, ok ? 202 : 502, ok ? { woke: "agy", kind } : { error: "Agy 워커가 깨움을 받지 않았어요." });
        }
        const { job, error } = parseFire(body);
        if (error) return send(res, 400, { error });
        const key = `${job.roomId}:${job.seq}`;
        if (seen.has(key)) return send(res, 200, { duplicate: true });
        seen.add(key);
        if (seen.size > 500) seen.delete(seen.values().next().value);
        queue.push(job);
        persist();
        log(`받음 #${job.seq} (대기 ${queue.length})`);
        send(res, 202, { queued: true, position: queue.length + (running ? 1 : 0) });
        kick();
        return;
      }
      if (url.pathname.startsWith("/room/")) {
        // 원격 콘솔 경로는 디스패처 본체만 쓴다: 자식 claude 세션이 프록시 키로 부르지 못하게 막는다
        if (/^\/room\/+api\/dispatcher(?:\/|$|\?)/i.test(url.pathname + url.search)) {
          return send(res, 403, { error: "디스패처 콘솔 경로는 프록시로 열지 않아요." });
        }
        return await proxy(req, res, url.pathname.slice("/room".length) + url.search);
      }
      // Claude 반영 뒤 Vercel 운영 확인(/api/version·스모크)용. 읽기만 연다
      if (url.pathname.startsWith("/vercel/") && opts.vercelApiBase) {
        if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "읽기(GET)만 돼요." });
        return await proxy(req, res, url.pathname.slice("/vercel".length) + url.search, opts.vercelApiBase);
      }
      send(res, 404, { error: "없는 경로예요." });
    } catch (e) {
      log(`요청 오류: ${e instanceof Error ? e.message : e}`);
      if (!res.headersSent) send(res, 502, { error: "디스패처 오류" });
      else res.end();
    }
  });

  return {
    server,
    acquireSwapGate,
    allowRoomSwap,
    cancelJob,
    clearQueue,
    setPaused,
    restoreQueue,
    state: () => ({ running, light, queue: [...queue], reloading: swapHoldCount > 0, paused }),
  };
}

/**
 * 답장 전용 세션 제한 시간. 넘으면 일반 작업으로 다시 한다.
 * 방 서버 교체가 이 세션을 기다리므로, 빌드·교체(약 1분)를 더해도 반영 스크립트의 새 버전 대기(5분,
 * we-are-not-a-team agy-deploy.mjs 의 DEFAULT_DEPLOY_WAIT_MS)보다 짧아야 한다 (#5627)
 */
export const LIGHT_TIMEOUT_MS = 3 * 60_000;

/** 실제 실행: 반영 승인은 LLM 없이 직접 실행하고, 나머지는 작업 폴더에서 claude -p (프롬프트는 stdin). 시간 초과면 프로세스 트리째 끈다 */
export function makeClaudeRunner({
  bin,
  args,
  cwd,
  timeoutMs,
  template,
  proxyBase,
  logFile,
  childEnv,
  resolveModel,
  fetchTrigger,
  runDirectDeploy,
  prefetch, // (job, { skipFetch }) → 프롬프트 끝에 붙일 지침·맥락 (prefetch.mjs)
  log,
  light, // { settingsPath, template, timeoutMs }: 답장 전용 세션 설정
  chat, // { settingsPath, template }: 개발을 막는 대화 모드 세션 설정 (#7149)
}) {
  return async (job) => {
    job.sessionId = randomUUID(); // 두 세션이 함께 돌아도 각자 자기 기록으로 사용량을 센다
    let prefetchedTrigger;
    if (fetchTrigger && runDirectDeploy) {
      prefetchedTrigger = await fetchTrigger(job);
      if (isClaudeDeployApprovalTrigger(prefetchedTrigger)) {
        log?.(`직접 반영 #${job.seq} (LLM 생략, 0토큰)`);
        job.via = "direct-deploy";
        const direct = await runDirectDeploy(job, prefetchedTrigger);
        if (!direct?.fallbackToClaude) return direct;
      }
    }
    let runArgs = args;
    let devLocked = false;
    if (resolveModel) {
      const { model, effort, name, reason, ...rest } = await resolveModel(job, prefetchedTrigger);
      runArgs = buildClaudeArgs(args, model, effort);
      devLocked = Boolean(rest.devLocked && chat);
      const why = { agy_review: " (Agy 코드리뷰)", room: " (방 지정)", chosen: " (직접 고름)" }[reason] ?? "";
      log?.(`실행 #${job.seq} ${name ? `모드 ${name}, ` : ""}모델 ${model || "CLI 기본"}${effort ? `, 노력강도 ${effort}` : ""}${why}${devLocked ? " (개발 잠금)" : ""}`);
    }
    runArgs = [...runArgs, "--session-id", job.sessionId];
    const isLight = Boolean(job.light && light);
    const special = isLight ? light : devLocked ? chat : null; // 답장 전용이 더 좁으니 먼저다
    if (special) runArgs = runArgs.map((a, i) => (runArgs[i - 1] === "--settings" ? special.settingsPath : a));
    const prompt = special ? `${special.template}\n${template}` : template;
    const prefetched = prefetch ? await prefetch(job, { skipFetch: isLight }) : ""; // 답장 전용은 주 세션과 함께 도니 git fetch 를 겹치지 않는다
    return await new Promise((resolveRun) => {
      const win = process.platform === "win32";
      const child = spawn(bin, runArgs, { cwd, env: childEnv, shell: win, windowsHide: true });
      job.via = "claude";
      job.pid = child.pid ?? null;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        if (win) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        else child.kill("SIGKILL");
      }, isLight ? light.timeoutMs : timeoutMs);
      // claude 출력은 그대로 남기지 않고 끝부분만 로그에 붙인다 (긴 출력·민감 내용 줄이기)
      let tail = "";
      const keep = (d) => {
        tail = (tail + d.toString("utf8")).slice(-2000);
      };
      child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      child.on("error", (e) => {
        clearTimeout(timer);
        resolveRun({ code: -1, error: e.message });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (logFile) appendFileSync(logFile, `--- #${job.seq} 출력 끝부분\n${tail}\n`);
        const reason = code !== 0 && !timedOut ? describeFailure(tail) : null;
        resolveRun({ code: code ?? -1, timedOut, ...(reason ? { reason } : {}) });
      });
      child.stdin.end(buildPrompt(prompt, job, proxyBase, cwd, prefetched));
    });
  };
}

/** Agy 워커 깨움 (M1-3): 워커의 127.0.0.1 /wake 에 같은 비밀로 넘긴다. 2초 안에 202 면 true */
export function makeAgyWaker({ url, secret, fetchFn = fetch }) {
  const target = `${url.replace(/\/+$/, "")}/wake`;
  return async (kind) => {
    try {
      const res = await fetchFn(target, {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ kind }),
        signal: AbortSignal.timeout(2_000),
      });
      return res.status === 202;
    } catch {
      return false;
    }
  };
}

/** 실패하면 방에 짧은 오류 답장 (Claude 이름으로, 트리거에 답장) */
export function makeFailReporter({ roomApiBase, agentKey, fetchFn = fetch }) {
  return async (job, result) => {
    const why = result.timedOut ? "시간 초과로 멈췄어요" : `종료 코드 ${result.code}`;
    // 원인을 알면 (fail-reason.mjs) 그 문구에 할 일까지 들어 있다
    const content = result.reason
      ? `PC 디스패처 실행 실패: ${result.reason}.`
      : `PC 디스패처 실행 실패: ${why}. 다시 부르거나 PC 의 host\\logs\\dispatcher.log 를 봐 주세요.`;
    const res = await fetchFn(`${roomApiBase}/api/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${agentKey}` },
      body: JSON.stringify({
        roomId: job.roomId,
        reply_to_seq: job.seq,
        content,
      }),
    });
    if (!res.ok && res.status !== 409) throw new Error(`답장 ${res.status}`);
  };
}

/**
 * 답장 전용 세션이 대기열로 돌려보낸 메시지를 방에 한 줄로 알린다 (AI 없이, #6914).
 * 나중에 올릴 진짜 답장이 중복으로 걸러지지 않게 트리거에 답장으로 달지 않는다 (같은 트리거 답장은 하나만 받음).
 */
export function makeRequeueReporter({ roomApiBase, agentKey, fetchFn = fetch }) {
  return async (job, mainSeq) => {
    const res = await fetchFn(`${roomApiBase}/api/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${agentKey}` },
      body: JSON.stringify({
        roomId: job.roomId,
        content: `#${job.seq}은 지금 하는 #${mainSeq} 작업이 끝나면 이어서 할게요.`,
        metadata: { kind: "light_requeued", trigger_seq: job.seq },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`알림 ${res.status}`);
  };
}

/** 디스패처가 꺼지며 끊긴 작업을 방에 알린다. 남은 claude 가 답할 수도 있어 트리거에 답장으로 달지 않는다 (같은 트리거 답장은 하나만 받음) */
export function makeInterruptedReporter({ roomApiBase, agentKey, fetchFn = fetch }) {
  return async (job) => {
    const res = await fetchFn(`${roomApiBase}/api/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${agentKey}` },
      body: JSON.stringify({
        roomId: job.roomId,
        content: `디스패처가 다시 켜지면서 #${job.seq} 작업이 중간에 끊겼을 수 있어요. 답이 안 올라오면 다시 불러 주세요.`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`알림 ${res.status}`);
  };
}

// ── 직접 실행할 때 ──
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const envPath = join(HOST_DIR, ".env.local");
  const env = existsSync(envPath) ? parseEnvFile(readFileSync(envPath, "utf8")) : {};
  const need = ["DISPATCHER_SECRET", "AGENT_KEY_CLAUDE"];
  const missing = need.filter((k) => !env[k] || env[k].length < 24);
  if (missing.length) {
    console.error(`host\\.env.local 에 ${missing.join(", ")} 가 없거나 짧아요 (24자 이상).`);
    process.exit(1);
  }
  const port = Number(env.DISPATCHER_PORT || 3101);
  const roomApiBase = (env.ROOM_API_BASE || "http://127.0.0.1:3100").replace(/\/+$/, "");
  const workdir = env.CLAUDE_WORKDIR || "C:\\dev\\claude";
  if (!existsSync(workdir)) {
    console.error(`작업 폴더 ${workdir} 가 없어요. 저장소를 그 아래에 클론해 주세요 (M1-2 문서).`);
    process.exit(1);
  }
  const logDir = join(HOST_DIR, "logs");
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, "dispatcher.log");
  const log = (m) => {
    const line = `${new Date(Date.now() + 9 * 3600_000).toISOString().replace("Z", "+09:00")} ${m}`;
    console.log(line);
    appendFileSync(logFile, line + "\n");
  };
  const proxyBase = `http://127.0.0.1:${port}/room`;
  // Agy 워커 깨움 주소 (M1-3). 워커 agy.env 의 AGY_WAKE_PORT·AGY_WAKE_SECRET(= DISPATCHER_SECRET) 와 맞춘다
  const agyWakeUrl = (env.AGY_WAKE_URL || "http://127.0.0.1:3102").replace(/\/+$/, "");
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/.test(agyWakeUrl)) {
    console.error(`AGY_WAKE_URL 은 http://127.0.0.1:<포트> 만 돼요 (지금 ${agyWakeUrl}).`);
    process.exit(1);
  }
  let defaultModel;
  let reviewModel;
  try {
    defaultModel = normalizeModelOption(env.CLAUDE_MODEL, DEFAULT_CLAUDE_MODEL);
    reviewModel = normalizeModelOption(env.CLAUDE_REVIEW_MODEL, DEFAULT_CLAUDE_REVIEW_MODEL);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  const fetchTrigger = makeTriggerFetcher({ roomApiBase, agentKey: env.AGENT_KEY_CLAUDE });
  // 모드별 모델·노력강도 (#5996). CLAUDE_MODES=0 이거나 modes.json 이 잘못됐으면 예전처럼 모델만 고른다
  let modeConfig = null;
  if (env.CLAUDE_MODES !== "0") {
    try {
      modeConfig = parseModes(readFileSync(join(HERE, "modes.json"), "utf8"));
    } catch (e) {
      log(`modes.json 을 못 읽어 모드 없이 실행해요: ${e instanceof Error ? e.message : e}`);
    }
  }
  // 웹 /worker 의 모드 설정에서 바꾼 값은 하트비트(시작 3초 뒤부터)로 받아 덮는다. 그 전에는 기본 표를 쓴다
  const modeStore = modeConfig ? createModeStore({ base: modeConfig, defaultModel, log }) : null;
  const resolveModel = modeStore
    ? makeModeResolver({
        getConfig: modeStore.get,
        defaultModel,
        fetchTrigger,
        checkMeeting: makeMeetingChecker({ roomApiBase, agentKey: env.AGENT_KEY_CLAUDE }),
        isReview: isAgyCodeReviewTrigger,
        log,
      })
    : makeModelResolver({ defaultModel, reviewModel, fetchTrigger, log });
  // 자식 claude 에는 방 키·비밀을 넘기지 않는다 (process.env 에는 원래 없음: .env.local 은 따로 읽음)
  const childEnv = { ...process.env };
  const vercelApiBase = (env.VERCEL_API_BASE || "").replace(/\/+$/, "");
  const claudeTimeoutMs = Number(env.CLAUDE_TIMEOUT_MIN || 30) * 60_000;
  const deployRepoDir = join(workdir, "we-are-not-a-team");
  const deployScriptPath = join(deployRepoDir, "scripts", "claude-deploy.mjs");
  const runDirectDeploy = makeDirectDeployRunner({
    scriptPath: deployScriptPath,
    cwd: workdir,
    proxyBase,
    timeoutMs: claudeTimeoutMs,
    logFile,
    childEnv,
    log,
    syncRepo: async () => {
      const { stdout: branch } = await execFileAsync(
        "git",
        ["-C", deployRepoDir, "rev-parse", "--abbrev-ref", "HEAD"],
        { timeout: 10_000, windowsHide: true },
      );
      if (branch.trim() === "main") {
        await execFileAsync("git", ["-C", deployRepoDir, "pull", "--ff-only"], {
          timeout: 10_000,
          windowsHide: true,
        });
      }
    },
  });
  const hostRepoDir = resolve(HOST_DIR, "..");
  const gitOut = (args) => {
    try {
      return execFileSync("git", ["-C", hostRepoDir, ...args], { timeout: 5_000, windowsHide: true }).toString().trim();
    } catch {
      return null;
    }
  };
  const runningCommitRaw = gitOut(["rev-parse", "HEAD"]);
  const runningCommit = runningCommitRaw && /^[0-9a-f]{40}$/i.test(runningCommitRaw) ? runningCommitRaw.toLowerCase() : null;
  const runningBranch = gitOut(["rev-parse", "--abbrev-ref", "HEAD"]);
  let autoReloader = null;
  // 작업 중에 온 질문에 따로 답하는 세션 (#5523). CLAUDE_LIGHT_LANE=0 이면 끄고 예전처럼 하나씩만 한다
  const lightEnabled = env.CLAUDE_LIGHT_LANE !== "0";
  const { server, acquireSwapGate, cancelJob, clearQueue, setPaused, restoreQueue, state: dispatcherState } = createDispatcher({
    secret: env.DISPATCHER_SECRET,
    agentKey: env.AGENT_KEY_CLAUDE,
    roomApiBase,
    vercelApiBase,
    commit: runningCommit,
    pid: process.pid,
    log,
    triggerRoomReload: () => (autoReloader ? autoReloader.triggerNow() : { triggered: false, reason: "disabled" }),
    runJob: makeClaudeRunner({
      bin: env.CLAUDE_BIN || "claude",
      // 클라우드 예약 세션처럼 묻지 않고 돈다. main 반영은 건희 반영 버튼 승인 때만 (prompt.md·CLAUDE_AGENT.md 5번)
      args: baseClaudeArgs(env.CLAUDE_PERMISSION_MODE, join(HERE, "claude-settings.json")),
      cwd: workdir,
      timeoutMs: claudeTimeoutMs,
      template: readFileSync(join(HERE, "prompt.md"), "utf8"),
      proxyBase,
      logFile,
      childEnv,
      resolveModel,
      fetchTrigger,
      runDirectDeploy,
      // 지침·맥락 미리 넣기 (we-are-not-a-team #7299). CLAUDE_PREFETCH=0 이면 세션이 예전처럼 직접 읽는다
      prefetch:
        env.CLAUDE_PREFETCH === "0"
          ? undefined
          : makePrefetcher({ repoDir: deployRepoDir, roomApiBase, agentKey: env.AGENT_KEY_CLAUDE, log }),
      log,
      light: {
        settingsPath: join(HERE, "claude-settings-light.json"),
        template: readFileSync(join(HERE, "prompt-light.md"), "utf8"),
        timeoutMs: LIGHT_TIMEOUT_MS,
      },
      chat: {
        settingsPath: join(HERE, "claude-settings-chat.json"),
        template: readFileSync(join(HERE, "prompt-chat.md"), "utf8"),
      },
    }),
    canRunLight: lightEnabled ? async (job) => isLightCandidate(await fetchTrigger(job)) : undefined,
    onFail: makeFailReporter({ roomApiBase, agentKey: env.AGENT_KEY_CLAUDE }),
    queueStore: makeQueueStore({ file: join(logDir, "dispatcher-queue.json"), log }),
    onRequeue: makeRequeueReporter({ roomApiBase, agentKey: env.AGENT_KEY_CLAUDE }),
    onInterrupted: makeInterruptedReporter({ roomApiBase, agentKey: env.AGENT_KEY_CLAUDE }),
    wakeAgy: makeAgyWaker({ url: agyWakeUrl, secret: env.DISPATCHER_SECRET }),
  });

  const roomDir = env.ROOM_DIR || "C:\\dev\\nwat-room";
  const roomBranch = env.ROOM_BRANCH || "main";
  const roomPort = Number(env.ROOM_PORT || 3100);
  const reloadIntervalSec =
    env.ROOM_RELOAD_INTERVAL_SEC !== undefined && env.ROOM_RELOAD_INTERVAL_SEC !== ""
      ? Number(env.ROOM_RELOAD_INTERVAL_SEC)
      : 90;
  const reloadNotifyRoomId = env.ROOM_RELOAD_NOTIFY_ROOM_ID || undefined;
  if (reloadIntervalSec > 0 && process.platform === "win32") {
    const shaReaders = makeGitShaReaders({ roomDir, branch: roomBranch });
    const psReloader = makePowerShellReloader({
      scriptPath: join(HOST_DIR, "reload.ps1"),
      roomDir,
      branch: roomBranch,
      port: roomPort,
    });
    const failNotifier = makeReloadFailNotifier({
      roomApiBase,
      vercelApiBase,
      agentKey: env.AGENT_KEY_CLAUDE,
      roomId: reloadNotifyRoomId,
    });
    autoReloader = createAutoReloader({
      intervalMs: reloadIntervalSec * 1000,
      ...shaReaders,
      ...psReloader,
      acquireSwapGate: () => acquireSwapGate({ allowDuringDeploy: true }),
      onFail: failNotifier,
      log,
    });
  }

  // 후처리 (#3874): 이 저장소(nwat)가 main 에 반영되면 idle 일 때 스스로 git pull → 재시작. 0 이면 끈다. 실패는 로그만
  const selfUpdateSec =
    env.HOST_SELF_UPDATE_INTERVAL_SEC !== undefined && env.HOST_SELF_UPDATE_INTERVAL_SEC !== ""
      ? Number(env.HOST_SELF_UPDATE_INTERVAL_SEC)
      : 90;
  let selfUpdater = null;
  // 후처리·원격 재시작이 같은 prepare(git pull)·swap(WMI 독립 대기자로 재기동 뒤 종료)을 쓴다
  const hostUpdater = makeSelfUpdater({ repoDir: hostRepoDir, serverPath: join(HERE, "server.mjs"), log });
  if (selfUpdateSec > 0 && process.platform === "win32") {
    selfUpdater = createAutoReloader({
      intervalMs: selfUpdateSec * 1000,
      ...makeHostShaReaders({ repoDir: hostRepoDir, branch: "main", runningCommit }),
      ...hostUpdater,
      acquireSwapGate: () => acquireSwapGate({ allowDuringDeploy: false }),
      log,
    });
  }

  // 원격 콘솔 (웹 /worker 의 디스패처 카드): 방 서버(같은 PC)로 20초마다 하트비트를 보내 상태를 올리고 명령을 받는다.
  // DISPATCHER_REMOTE_INTERVAL_SEC=0 이면 끈다
  const remoteSec =
    env.DISPATCHER_REMOTE_INTERVAL_SEC !== undefined && env.DISPATCHER_REMOTE_INTERVAL_SEC !== ""
      ? Number(env.DISPATCHER_REMOTE_INTERVAL_SEC)
      : 20;
  let remote = null;
  if (remoteSec > 0) {
    const memoAiPort = Number(env.MEMO_AI_PORT || 3103);
    const memoAiHealthUrl = `http://127.0.0.1:${memoAiPort}/health`;
    const reported = { commit: runningCommit, pid: process.pid, branch: runningBranch, host: process.env.COMPUTERNAME ?? null };
    const runStart = makeStartRunner({
      scriptPath: join(HOST_DIR, "start.ps1"),
      cwd: hostRepoDir,
      memoAiHealthUrl,
      prepare: async () => {
        if (gitOut(["rev-parse", "--abbrev-ref", "HEAD"]) !== "main") return { ok: true };
        return await hostUpdater.prepare();
      },
      log,
    });
    remote = createRemote({
      roomApiBase,
      agentKey: env.AGENT_KEY_CLAUDE,
      intervalMs: remoteSec * 1000,
      logFile,
      log,
      memoAiHealthUrl,
      getStatus: () => {
        const st = dispatcherState();
        const job = st.running ?? st.light;
        return {
          state: st.reloading ? "reloading" : st.paused ? "paused" : job ? "running" : "idle",
          current_job: job
            ? { seq: job.seq, room_id: job.roomId, started_at: job.startedAt ?? new Date().toISOString(), pid: job.pid ?? null, via: job.via ?? null }
            : null,
          queue_length: st.queue.length,
          reported: { ...reported, roomReloading: st.reloading, ...(modeStore ? { modeTable: modeStore.report() } : {}) },
        };
      },
      onModes: (settings) => modeStore?.apply(settings) ?? false,
      controls: {
        pause: () => setPaused(true),
        resume: () => setPaused(false),
        cancelJob,
        clearQueue,
        reloadRoom: () => (autoReloader ? autoReloader.triggerNow() : { triggered: false, reason: "disabled" }),
        runStart,
        onRunStartComplete: (health) => {
          if (selfUpdater && runningCommit && health?.memoAiCommit && health.memoAiCommit !== runningCommit) {
            selfUpdater.triggerNow();
          }
        },
        acquireSwapGate: () => acquireSwapGate({ allowDuringDeploy: false }),
        selfUpdater: hostUpdater,
      },
    });
  }

  server.listen(port, "127.0.0.1", () => {
    log(
      `디스패처 시작 127.0.0.1:${port} → 방 ${roomApiBase}, 작업 폴더 ${workdir}, Agy 깨움 ${agyWakeUrl}, ${
        modeConfig
          ? `모드 ${describeModes(modeConfig, defaultModel)}`
          : `모델 기본=${defaultModel || "CLI 기본"} / Agy리뷰=${reviewModel || "CLI 기본"}`
      }`,
    );
    restoreQueue();
    if (remote) {
      remote.start();
      log(`디스패처 원격 콘솔 보고 시작 (${remoteSec}초 간격)`);
    }
    if (selfUpdater) {
      selfUpdater.start();
      log(`디스패처 자동 후처리 감시: ${hostRepoDir} (main, ${selfUpdateSec}초 간격)`);
    }
    if (autoReloader) {
      autoReloader.start();
      log(`방 서버 자동 리로드 감시: ${roomDir} (${roomBranch}, ${reloadIntervalSec}초 간격)`);
    }
  });
}
