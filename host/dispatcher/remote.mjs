// 원격 콘솔: 디스패처가 밖으로 폴링한다. 웹(/worker 의 디스패처 카드)에서 건 명령을 받아 실행한다.
//   - 방 서버(ROOM_API_BASE, 같은 PC)의 POST /api/dispatcher/heartbeat 로 상태·로그를 올리고 pending_command 를 돌려받는다
//     (Vercel 을 직접 부르지 않아 호출량이 늘지 않는다. 방 서버 리로드 중 실패는 조용히 다음 주기에 재시도)
//   - 명령: cancel_job · clear_queue · pause · resume · reload_room · restart · update_restart
//   - 재시작류는 종료 전에 ack 를 먼저 보낸다 (안 그러면 재기동 직후 같은 명령을 또 받아 무한 재시작)
import { existsSync, readFileSync, statSync } from "node:fs";

export const REMOTE_COMMANDS = ["cancel_job", "clear_queue", "pause", "resume", "reload_room", "restart", "update_restart"];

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

/**
 * deps:
 *  roomApiBase, agentKey, intervalMs, fetchFn, log, logFile
 *  getStatus() → { state, current_job, queue_length, reported }   (디스패처 상태)
 *  onModes(settings) → 바뀌었으면 true   (웹에서 바꾼 모드 설정. 서버가 못 읽었으면 부르지 않는다)
 *  controls: { pause(), resume(), cancelJob() → {ok,message}, clearQueue() → n, reloadRoom() → {triggered,reason?},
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

  function snapshot(extra = {}) {
    const s = getStatus();
    return {
      state: s.state,
      current_job: s.current_job ?? null,
      queue_length: s.queue_length ?? 0,
      reported: s.reported ?? {},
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
      await post({ ...snapshot(), ack_command_result: result });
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
    await sendAck({ id: cmd.id, action: cmd.action, ...result, finished_at: now() });
  }

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    try {
      const body = snapshot(pendingAck ? { ack_command_result: pendingAck } : {});
      const json = await post(body);
      if (pendingAck) pendingAck = null;
      // 바뀐 표를 다음 주기까지 기다리지 않고 바로 알린다 (설정 화면의 '적용됨')
      if (json?.modes && onModes?.(json.modes)) await post(snapshot());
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
