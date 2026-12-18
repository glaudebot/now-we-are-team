// M1-1/M1-2: PC 방 서버(C:\dev\nwat-room) 자동 리로드 모듈.
// 1~2분마다 origin/main 과 로컬 HEAD 를 비교해 다르면 옆 폴더 빌드(Prepare) 후 디스패처 idle 게이트를 잡아 교체(Swap)한다.
// 성공 시 로그만 남기고, 실패 시에만 방에 알린다.
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const SHA40_RE = /^[0-9a-f]{40}$/i;

/** `git ls-remote origin refs/heads/main` 출력에서 40자 커밋 SHA 를 뽑는다 */
export function parseLsRemoteSha(stdout) {
  const m = String(stdout ?? "").match(/\b([0-9a-f]{40})\b/i);
  return m ? m[1].toLowerCase() : null;
}

function execGit(args, timeoutMs) {
  return new Promise((resolve) => {
    execFile("git", args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(String(stdout ?? ""));
    });
  });
}

/** 로컬 방 폴더 HEAD 와 origin/<branch> 커밋 SHA 를 읽는 함수 쌍 */
export function makeGitShaReaders({ roomDir, branch = "main" }) {
  const hasGit = () => Boolean(roomDir) && existsSync(join(roomDir, ".git"));
  return {
    getLocalSha: async () => {
      if (!hasGit()) return null;
      const out = await execGit(["-C", roomDir, "rev-parse", "HEAD"], 10_000);
      const sha = out?.trim().toLowerCase() ?? "";
      return SHA40_RE.test(sha) ? sha : null;
    },
    getRemoteSha: async () => {
      if (!hasGit()) return null;
      const out = await execGit(["-C", roomDir, "ls-remote", "origin", `refs/heads/${branch}`], 15_000);
      return parseLsRemoteSha(out);
    },
  };
}

function summarizeTail(tail) {
  const lines = String(tail ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  const errLine = [...lines].reverse().find((l) => l.includes("리로드 오류:") || l.includes("실패"));
  const chosen = errLine || lines[lines.length - 1];
  return chosen.slice(0, 300);
}

export const DEFAULT_PREPARE_TIMEOUT_MS = 600_000;
export const DEFAULT_SWAP_TIMEOUT_MS = 300_000;

/** 시간 초과 시 Windows taskkill 인자 생성. Swap 은 start.ps1 이 띄운 방 서버를 살리기 위해 /T 를 뺀다 */
export function buildTimeoutKillArgs(pid, { killTree = true } = {}) {
  return killTree ? ["/pid", String(pid), "/T", "/F"] : ["/pid", String(pid), "/F"];
}

function runPsPhase({
  scriptPath,
  phase,
  roomDir,
  branch,
  port,
  timeoutMs,
  killTree = true,
  spawnFn = spawn,
  platform = process.platform,
}) {
  return new Promise((resolve) => {
    const args = [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      "-Phase",
      phase,
      "-RoomDir",
      roomDir,
      "-Branch",
      branch,
      "-Port",
      String(port),
    ];
    const child = spawnFn("powershell.exe", args, { windowsHide: true });
    let timedOut = false;
    let settled = false;
    let tail = "";
    const keep = (chunk) => {
      tail = (tail + chunk.toString("utf8")).slice(-4000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (platform === "win32" && child.pid) {
        spawnFn("taskkill", buildTimeoutKillArgs(child.pid, { killTree }), { windowsHide: true });
      } else {
        child.kill("SIGKILL");
      }
    }, timeoutMs);

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut) {
        child.stdout?.destroy?.();
        child.stderr?.destroy?.();
      }
      resolve(res);
    };

    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.on("error", (e) => finish({ ok: false, error: e.message }));
    child.on("exit", () => {
      if (timedOut) {
        finish({ ok: false, error: `${phase} 시간 초과 (${Math.round(timeoutMs / 1000)}초)` });
      }
    });
    child.on("close", (code) => {
      if (code === 0 && !timedOut) return finish({ ok: true });
      if (timedOut) {
        return finish({ ok: false, error: `${phase} 시간 초과 (${Math.round(timeoutMs / 1000)}초)` });
      }
      const summary = summarizeTail(tail);
      finish({ ok: false, error: summary || `종료 코드 ${code}` });
    });
  });
}

/** `host\reload.ps1` 의 Prepare / Swap 단계를 실행한다 */
export function makePowerShellReloader({
  scriptPath,
  roomDir,
  branch = "main",
  port = 3100,
  prepareTimeoutMs = DEFAULT_PREPARE_TIMEOUT_MS,
  swapTimeoutMs = DEFAULT_SWAP_TIMEOUT_MS,
  spawnFn = spawn,
  platform = process.platform,
}) {
  return {
    prepare: () =>
      runPsPhase({
        scriptPath,
        phase: "Prepare",
        roomDir,
        branch,
        port,
        timeoutMs: prepareTimeoutMs,
        killTree: true,
        spawnFn,
        platform,
      }),
    swap: () =>
      runPsPhase({
        scriptPath,
        phase: "Swap",
        roomDir,
        branch,
        port,
        timeoutMs: swapTimeoutMs,
        killTree: false,
        spawnFn,
        platform,
      }),
  };
}

/** 리로드 실패 시 채팅방에 알린다 (로컬 방 서버가 내려갔을 수 있어 VERCEL_API_BASE 설정 시 백업 폴백) */
export function makeReloadFailNotifier({ roomApiBase, vercelApiBase, agentKey, roomId, fetchFn = fetch }) {
  return async ({ phase, currentSha, targetSha, error }) => {
    const phaseLabel = phase === "prepare" ? "옆 폴더 빌드(Prepare)" : "서버 교체(Swap)";
    const cur = currentSha ? currentSha.slice(0, 7) : "알 수 없음";
    const tgt = targetSha ? targetSha.slice(0, 7) : "알 수 없음";
    const detail = error ? ` (${String(error).slice(0, 200)})` : "";
    const content = [
      `PC 방 서버 자동 반영 실패 (${phaseLabel}: ${cur} -> ${tgt})${detail}.`,
      "기존 서버는 유지하거나 자동 롤백을 시도했어요. PC 의 host\\logs\\reload.log 를 확인해 주세요.",
    ].join(" ");
    const payload = roomId ? { roomId, content } : { content };
    const bases = [roomApiBase, vercelApiBase].filter(Boolean).map((b) => b.replace(/\/+$/, ""));

    let lastErr;
    for (const base of bases) {
      try {
        const res = await fetchFn(`${base}/api/messages`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${agentKey}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok || res.status === 409) return { ok: true, base };
        lastErr = new Error(`HTTP ${res.status}`);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr ?? new Error("실패 알림 전송 대상을 찾지 못했어요.");
  };
}

/**
 * 주기적 방 서버 자동 리로더.
 * - 일시적인 git 조회 실패에는 onFail 을 부르지 않는다.
 * - 같은 targetSha 로 연속 실패하면 새 커밋이 올 때까지 중복 실행·알림을 막는다.
 */
export function createAutoReloader({
  intervalMs = 90_000,
  initialDelayMs = 15_000,
  getLocalSha,
  getRemoteSha,
  prepare,
  swap,
  acquireSwapGate,
  onFail,
  log = () => {},
}) {
  let busy = false;
  let rerunRequested = false;
  let lastFailedSha = null;
  let initTimer = null;
  let intervalTimer = null;
  let stopped = false;

  async function safeCallFail(info) {
    if (!onFail) return;
    try {
      await onFail(info);
    } catch (e) {
      log(`자동 리로드 실패 알림 전송 오류: ${e instanceof Error ? e.message : e}`);
    }
  }

  async function checkOnce() {
    if (busy) return { status: "busy" };
    busy = true;
    try {
      let localSha;
      let remoteSha;
      try {
        [localSha, remoteSha] = await Promise.all([getLocalSha(), getRemoteSha()]);
      } catch (e) {
        log(`자동 리로드 커밋 확인 건너뜀: ${e instanceof Error ? e.message : e}`);
        return { status: "skip", reason: "git_error" };
      }

      if (!localSha || !remoteSha) {
        log("자동 리로드 커밋 확인 건너뜀: 로컬 또는 원격 SHA 를 읽지 못했어요.");
        return { status: "skip", reason: "missing_sha" };
      }

      if (localSha === remoteSha) {
        lastFailedSha = null;
        return { status: "up_to_date", sha: localSha };
      }

      if (remoteSha === lastFailedSha) {
        return { status: "skipped_failed", sha: remoteSha };
      }

      log(`방 서버 새 커밋 감지: ${localSha.slice(0, 7)} -> ${remoteSha.slice(0, 7)} (옆 폴더 빌드 시작)`);

      let prep;
      try {
        prep = await prepare(remoteSha);
      } catch (e) {
        prep = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      if (!prep?.ok) {
        lastFailedSha = remoteSha;
        const err = prep?.error || "알 수 없는 빌드 오류";
        log(`방 서버 자동 반영 실패 (prepare ${remoteSha.slice(0, 7)}): ${err}`);
        await safeCallFail({ phase: "prepare", currentSha: localSha, targetSha: remoteSha, error: err });
        return { status: "failed", phase: "prepare", sha: remoteSha, error: err };
      }

      const release = acquireSwapGate ? await acquireSwapGate() : () => {};
      let sw;
      try {
        sw = await swap(remoteSha);
      } catch (e) {
        sw = { ok: false, error: e instanceof Error ? e.message : String(e) };
      } finally {
        release();
      }

      if (!sw?.ok) {
        lastFailedSha = remoteSha;
        const err = sw?.error || "알 수 없는 교체 오류";
        log(`방 서버 자동 반영 실패 (swap ${remoteSha.slice(0, 7)}): ${err}`);
        await safeCallFail({ phase: "swap", currentSha: localSha, targetSha: remoteSha, error: err });
        return { status: "failed", phase: "swap", sha: remoteSha, error: err };
      }

      lastFailedSha = null;
      log(`방 서버 자동 반영 완료: ${localSha.slice(0, 7)} -> ${remoteSha.slice(0, 7)}`);
      return { status: "reloaded", from: localSha, to: remoteSha };
    } finally {
      busy = false;
      if (rerunRequested && !stopped) {
        rerunRequested = false;
        queueMicrotask(() => {
          if (!stopped) void checkOnce();
        });
      }
    }
  }

  function triggerNow() {
    if (stopped) return { triggered: false, reason: "stopped" };
    if (busy) {
      rerunRequested = true;
      return { triggered: true, queued: true };
    }
    void checkOnce();
    return { triggered: true, queued: false };
  }

  function start() {
    stopped = false;
    const run = () => {
      if (!stopped) void checkOnce();
    };
    initTimer = setTimeout(() => {
      initTimer = null;
      run();
      if (!stopped && intervalMs > 0) {
        intervalTimer = setInterval(run, intervalMs);
        intervalTimer.unref?.();
      }
    }, initialDelayMs);
    initTimer.unref?.();
  }

  function stop() {
    stopped = true;
    if (initTimer) {
      clearTimeout(initTimer);
      initTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  }

  return {
    checkOnce,
    triggerNow,
    start,
    stop,
    state: () => ({ busy, lastFailedSha, running: Boolean(initTimer || intervalTimer) }),
  };
}
