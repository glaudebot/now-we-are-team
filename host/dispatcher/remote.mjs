// 원격 콘솔: 디스패처가 밖으로 폴링한다. 웹(/worker 의 디스패처 카드)에서 건 명령을 받아 실행한다.
//   - 방 서버(ROOM_API_BASE, 같은 PC)의 POST /api/dispatcher/heartbeat 로 상태·로그를 올리고 pending_command 를 돌려받는다
//     (Vercel 을 직접 부르지 않아 호출량이 늘지 않는다. 방 서버 리로드 중 실패는 조용히 다음 주기에 재시도)
//   - 명령: cancel_job · clear_queue · pause · resume · reload_room · run_start · restart · update_restart
//   - 재시작류는 종료 전에 ack 를 먼저 보낸다 (안 그러면 재기동 직후 같은 명령을 또 받아 무한 재시작)
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";

export const REMOTE_COMMANDS = [
  "cancel_job",
  "clear_queue",
  "pause",
  "resume",
  "reload_room",
  "run_start",
  "restart",
  "update_restart",
];
export const DEFAULT_RUN_START_TIMEOUT_MS = 60_000;
const MEMO_AI_HEALTH_TIMEOUT_MS = 1_500;

const SECRET_RE = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer ***"],
  [/(AGENT_KEY_[A-Z0-9_]+|DISPATCHER_SECRET|GEMINI_API_KEY|GITHUB_TOKEN|SUPABASE_SERVICE_ROLE_KEY)\s*[=:]\s*\S+/gi, "$1=***"],
];

/** 로그 줄에서 시크릿을 가리고 320자로 자른다 */
export function maskLogLine(line) {
  let out = String(line);
  for (const [re, rep] of SECRET_RE) out = out.replace(re, rep);
  return out.slice(0, 320);
}

/** 로그 파일 끝 maxLines 줄을 읽는다 (끝 64KB 만 본다). 파일이 없으면 [] */
export function readLogTail(file, maxLines = 40, readFn = readFileSync, statFn = statSync, existsFn = existsSync) {
  try {
    if (!file || !existsFn(file)) return [];
    const size = statFn(file).size;
    const text = readFn(file, "utf8");
    const slice = size > 65_536 ? text.slice(-65_536) : text;
    return slice
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-maxLines)
      .map(maskLogLine);
  } catch {
    return [];
  }
}

/** 같은 PC 의 memo-ai(:3103) /health 를 짧게 조회한다. 실패해도 예외를 던지지 않고 memoAiOk: false 를 돌려준다 */
export async function fetchMemoAiHealth({ url, fetchFn = fetch, timeoutMs = MEMO_AI_HEALTH_TIMEOUT_MS } = {}) {
  if (!url) return {};
  try {
    const res = await fetchFn(url, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { memoAiOk: false, memoAiCommit: null, memoAiPid: null };
    const json = await res.json().catch(() => null);
    if (!json || typeof json !== "object") return { memoAiOk: false, memoAiCommit: null, memoAiPid: null };
    const ok = Boolean(json.ok);
    const commit = typeof json.commit === "string" && json.commit.trim() ? json.commit.trim().toLowerCase() : null;
    const pid = typeof json.pid === "number" && Number.isSafeInteger(json.pid) && json.pid > 0 ? json.pid : null;
    return { memoAiOk: ok, memoAiCommit: commit, memoAiPid: pid };
  } catch {
    return { memoAiOk: false, memoAiCommit: null, memoAiPid: null };
  }
}

const PS_LOCATION_RE = /^(?:At\s+.+\s+char:\d+|위치\s+.+\s+문자:\d+)/i;
const PS_STACK_NOISE_RE = /^(?:\+\s|~+$|CategoryInfo\s*:|FullyQualifiedErrorId\s*:)/i;
const PS_META_HEADER_RE = /^\+\s*(?:CategoryInfo|FullyQualifiedErrorId)\s*:/i;

function extractErrorLine(text) {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";

  // PowerShell 오류 블록은 "실제 오류 문장" 뒤에 "At <file>:<line> char:<col>"(또는 한국어 "위치 ... 문자:")이 온다.
  for (let i = lines.length - 1; i >= 1; i -= 1) {
    if (!PS_LOCATION_RE.test(lines[i])) continue;
    for (let j = i - 1; j >= 0; j -= 1) {
      if (!PS_LOCATION_RE.test(lines[j]) && !PS_STACK_NOISE_RE.test(lines[j])) {
        return maskLogLine(lines[j]).slice(0, 160);
      }
    }
  }

  // 구조화 위치 줄이 없으면 CategoryInfo/FullyQualifiedErrorId 블록 이후 줄바꿈 조각을 제외하고 마지막 유효 줄을 고른다.
  const metaIdx = lines.findIndex((l) => PS_META_HEADER_RE.test(l));
  const candidateLines = metaIdx >= 0 ? lines.slice(0, metaIdx) : lines;
  for (let i = candidateLines.length - 1; i >= 0; i -= 1) {
    if (!PS_LOCATION_RE.test(candidateLines[i]) && !PS_STACK_NOISE_RE.test(candidateLines[i])) {
      return maskLogLine(candidateLines[i]).slice(0, 160);
    }
  }
  return maskLogLine(lines[lines.length - 1]).slice(0, 160);
}

/** start.ps1 실패 출력에서 + FullyQualifiedErrorId 같은 꼬리 대신 실제 오류 문장을 고른다 */
export function summarizeStartOutput(stderr, stdout = "") {
  return extractErrorLine(stderr) || extractErrorLine(stdout);
}

/**
 * `host\start.ps1 -SkipDispatcher` 를 파이프 상속 멈춤(#5135) 없이 실행하고,
 * 완료 뒤 memo-ai(:3103) `/health` 를 다시 조회해 `{ ok, message, health }` 를 돌려준다.
 *
 * - 실행 전 `prepare()`(main 일 때 git pull --ff-only)를 시도하되, 일시적 네트워크 오류로 실패해도
 *   start.ps1 실행 자체는 막지 않고 메시지에 pull 건너뜀만 남긴다.
 * - PS 5.1 에서 자식이 파이프를 물려받더라도 `exit` 뒤 짧은 대기(`exitGraceMs`) 후 스트림을 닫아 멈추지 않는다.
 * - 시간 초과 시에는 powershell.exe 본인만 종료(`/F`, `/T` 생략)해 방금 뜬 상주 서버를 죽이지 않는다.
 */
export function makeStartRunner({
  scriptPath,
  cwd,
  memoAiHealthUrl,
  prepare,
  timeoutMs = DEFAULT_RUN_START_TIMEOUT_MS,
  exitGraceMs = 300,
  healthRetries = 3,
  healthRetryDelayMs = 500,
  spawnFn = spawn,
  fetchFn = fetch,
  platform = process.platform,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
} = {}) {
  return async () => {
    let pullSkipped = false;
    if (prepare) {
      try {
        const prep = await prepare();
        if (prep && prep.ok === false) {
          pullSkipped = true;
          log(`run_start 전 git pull 건너뜀: ${prep.error ?? "알 수 없음"}`);
        }
      } catch (e) {
        pullSkipped = true;
        log(`run_start 전 git pull 건너뜀: ${e instanceof Error ? e.message : e}`);
      }
    }

    const run = await new Promise((resolveRun) => {
      const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-SkipDispatcher"];
      const child = spawnFn("powershell.exe", args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let settled = false;
      let timedOut = false;
      let exitTimer = null;
      let stdoutTail = "";
      let stderrTail = "";
      const keepStdout = (chunk) => {
        stdoutTail = (stdoutTail + chunk.toString("utf8")).slice(-4000);
      };
      const keepStderr = (chunk) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
      };
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (exitTimer) clearTimeout(exitTimer);
        resolveRun(res);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        if (platform === "win32" && child.pid) {
          spawnFn("taskkill", ["/pid", String(child.pid), "/F"], { windowsHide: true });
        } else {
          child.kill("SIGKILL");
        }
        child.stdout?.destroy?.();
        child.stderr?.destroy?.();
        finish({ ok: false, timedOut: true, stdoutTail, stderrTail });
      }, timeoutMs);

      child.stdout?.on("data", keepStdout);
      child.stderr?.on("data", keepStderr);
      child.on("error", (e) => finish({ ok: false, error: e.message, stdoutTail, stderrTail }));
      child.on("exit", (code) => {
        if (settled) return;
        exitTimer = setTimeout(() => {
          child.stdout?.destroy?.();
          child.stderr?.destroy?.();
          finish({ ok: code === 0 && !timedOut, code: code ?? -1, timedOut, stdoutTail, stderrTail });
        }, exitGraceMs);
        exitTimer.unref?.();
      });
      child.on("close", (code) => {
        finish({ ok: code === 0 && !timedOut, code: code ?? -1, timedOut, stdoutTail, stderrTail });
      });
    });

    if (run.timedOut) {
      return { ok: false, message: `start.ps1 실행 시간 초과 (${Math.round(timeoutMs / 1000)}초)` };
    }
    if (!run.ok) {
      const detail = run.error || summarizeStartOutput(run.stderrTail, run.stdoutTail) || `종료 코드 ${run.code ?? -1}`;
      return { ok: false, message: `start.ps1 실행 실패: ${detail}`.slice(0, 220) };
    }

    let health = { memoAiOk: false, memoAiCommit: null, memoAiPid: null };
    for (let i = 0; i < Math.max(1, healthRetries); i += 1) {
      health = await fetchMemoAiHealth({ url: memoAiHealthUrl, fetchFn, timeoutMs: 2_000 });
      if (health.memoAiOk) break;
      if (i + 1 < healthRetries) await sleepFn(healthRetryDelayMs);
    }

    if (!health.memoAiOk) {
      return {
        ok: false,
        message: "start.ps1 은 완료됐지만 memo-ai(:3103) /health 응답을 확인하지 못했어요",
        health,
      };
    }
    const sha = health.memoAiCommit ? health.memoAiCommit.slice(0, 7) : "unknown";
    const pidText = health.memoAiPid ? `pid ${health.memoAiPid}` : "pid ?";
    const note = pullSkipped ? " · git pull 건너뜀" : "";
    return {
      ok: true,
      message: `start.ps1 실행 완료 (memo-ai ${sha}, ${pidText})${note}`,
      health,
    };
  };
}

/**
 * deps:
 *  roomApiBase, agentKey, intervalMs, fetchFn, log, logFile, memoAiHealthUrl, memoAiTimeoutMs
 *  getStatus() → { state, current_job, queue_length, reported }   (디스패처 상태)
 *  onModes(settings) → 바뀌었으면 true   (웹에서 바꾼 모드 설정. 서버가 못 읽었으면 부르지 않는다)
 *  controls: { pause(), resume(), cancelJob() → {ok,message}, clearQueue() → n, reloadRoom() → {triggered,reason?},
 *              runStart() → Promise<{ok,message,health?}>, onRunStartComplete(health),
 *              acquireSwapGate() → release fn, selfUpdater: { prepare(), swap() } }
 */
export function createRemote(deps) {
  const {
    roomApiBase,
    agentKey,
    intervalMs = 20_000,
    fetchFn = fetch,
    log = () => {},
    logFile,
    memoAiHealthUrl,
    memoAiTimeoutMs = MEMO_AI_HEALTH_TIMEOUT_MS,
    getStatus,
    onModes,
    controls,
    now = () => new Date().toISOString(),
  } = deps;
  const base = roomApiBase.replace(/\/+$/, "");
  const inFlight = new Set(); // 처리 중이거나 처리한 명령 id (ack 전 재수신 방지)
  let pendingAck = null; // 아직 못 보낸 결과
  let timer = null;
  let stopped = false;
  let busy = false;

  async function post(body) {
    const res = await fetchFn(`${base}/api/dispatcher/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${agentKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`하트비트 ${res.status}`);
    return await res.json().catch(() => ({}));
  }

  async function snapshot(extra = {}) {
    const s = getStatus();
    const memoAi = memoAiHealthUrl
      ? await fetchMemoAiHealth({ url: memoAiHealthUrl, fetchFn, timeoutMs: memoAiTimeoutMs })
      : {};
    return {
      state: s.state,
      current_job: s.current_job ?? null,
      queue_length: s.queue_length ?? 0,
      reported: { ...(s.reported ?? {}), ...memoAi },
      recent_logs: readLogTail(logFile, 40),
      ...extra,
    };
  }

  async function runCommand(cmd) {
    switch (cmd.action) {
      case "pause":
        controls.pause();
        return { ok: true, message: "새 작업을 꺼내지 않아요 (실행 중인 작업은 계속)" };
      case "resume":
        controls.resume();
        return { ok: true, message: "재개했어요" };
      case "clear_queue": {
        const n = controls.clearQueue();
        return { ok: true, message: `대기열 ${n}건을 비웠어요` };
      }
      case "cancel_job": {
        const r = controls.cancelJob();
        return { ok: Boolean(r.ok), message: r.message };
      }
      case "reload_room": {
        const r = controls.reloadRoom();
        return r?.triggered
          ? { ok: true, message: "방 서버 리로드를 시작했어요" }
          : { ok: false, message: `리로드를 시작하지 못했어요 (${r?.reason ?? "알 수 없음"})` };
      }
      case "run_start": {
        if (!controls.runStart) return { ok: false, message: "start.ps1 실행이 설정되지 않았어요" };
        const r = await controls.runStart();
        return {
          ok: Boolean(r?.ok),
          message: r?.message ?? (r?.ok ? "start.ps1 을 실행했어요" : "start.ps1 실행 실패"),
          health: r?.health ?? null,
        };
      }
      default:
        return { ok: false, message: "지원하지 않는 명령이에요" };
    }
  }

  /** restart / update_restart: 실행 중 작업이 끝나길 기다린 뒤, 종료 전에 ack 를 먼저 보내고 교체한다 */
  async function runRestart(cmd) {
    const release = await controls.acquireSwapGate();
    const fail = async (message) => {
      release();
      await sendAck({ id: cmd.id, action: cmd.action, ok: false, message, finished_at: now() });
    };
    try {
      if (cmd.action === "update_restart") {
        const prep = await controls.selfUpdater.prepare();
        if (!prep.ok) return fail(`git pull 실패: ${prep.error ?? ""}`.trim());
      }
      // 종료 전에 ack: 재기동 직후 같은 명령을 다시 받지 않도록 pending_command 를 먼저 비운다
      const acked = await sendAck({
        id: cmd.id,
        action: cmd.action,
        ok: true,
        message: cmd.action === "update_restart" ? "pull 후 재시작해요" : "재시작해요",
        finished_at: now(),
      });
      if (!acked) {
        // ack 를 못 올렸다면 재기동 후 같은 명령이 되돌아와 루프가 된다 → 재시작하지 않는다
        release();
        inFlight.delete(cmd.id);
        log(`원격 명령 ${cmd.action} 취소: ack 전송 실패 (재시작 루프 방지)`);
        return;
      }
      const swapped = await controls.selfUpdater.swap();
      if (!swapped?.ok) {
        release();
        log(`원격 재시작 실패: ${swapped?.error ?? "알 수 없음"}`);
      }
    } catch (e) {
      await fail(e instanceof Error ? e.message : String(e));
    }
  }

  async function sendAck(result) {
    try {
      await post(await snapshot({ ack_command_result: result }));
      pendingAck = null;
      return true;
    } catch (e) {
      pendingAck = result;
      log(`원격 명령 결과 전송 실패: ${e instanceof Error ? e.message : e}`);
      return false;
    }
  }

  async function handle(cmd) {
    if (!cmd || typeof cmd.id !== "string" || !REMOTE_COMMANDS.includes(cmd.action)) return;
    if (inFlight.has(cmd.id)) return;
    inFlight.add(cmd.id);
    if (inFlight.size > 50) inFlight.delete(inFlight.values().next().value);
    log(`원격 명령 받음: ${cmd.action}`);
    if (cmd.action === "restart" || cmd.action === "update_restart") {
      // 대기 중에도 하트비트 루프는 계속 돈다 (inFlight 로 중복 실행 방지)
      void runRestart(cmd);
      return;
    }
    let result;
    try {
      result = await runCommand(cmd);
    } catch (e) {
      result = { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
    const acked = await sendAck({
      id: cmd.id,
      action: cmd.action,
      ok: Boolean(result.ok),
      message: result.message ?? "",
      finished_at: now(),
    });
    if (acked && cmd.action === "run_start" && result.ok && controls.onRunStartComplete) {
      controls.onRunStartComplete(result.health ?? null);
    }
  }

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    try {
      const body = await snapshot(pendingAck ? { ack_command_result: pendingAck } : {});
      const json = await post(body);
      if (pendingAck) pendingAck = null;
      // 바뀐 표를 다음 주기까지 기다리지 않고 바로 알린다 (설정 화면의 '적용됨')
      if (json?.modes && onModes?.(json.modes)) await post(await snapshot());
      if (json?.pending_command) await handle(json.pending_command);
    } catch (e) {
      // 방 서버 리로드 중 등 일시 실패는 조용히 재시도
      log(`원격 하트비트 실패(재시도): ${e instanceof Error ? e.message : e}`);
    } finally {
      busy = false;
    }
  }

  return {
    tick,
    handle,
    start() {
      if (timer) return;
      stopped = false;
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref?.();
      setTimeout(() => void tick(), 3_000).unref?.();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
