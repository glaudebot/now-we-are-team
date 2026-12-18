// 후처리: 이 저장소(nwat)가 main 에 반영되면 디스패처가 스스로 git pull → 재시작한다 (#3874).
// 반영하는 PC Claude 세션이 자기 디스패처를 내리지 않도록, 반영(배포)과 후처리(재시작)의 주체를 나눈다.
// 방 서버(auto-reload.mjs)와 같은 createAutoReloader 를 쓴다: idle 게이트로 실행 중인 세션이 끝난 뒤에만 교체한다.
import { execFile, spawn } from "node:child_process";

const SHA40_RE = /^[0-9a-f]{40}$/i;

function git(repoDir, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile("git", ["-C", repoDir, ...args], { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout ?? "").trim(), err: String(stderr ?? err?.message ?? "").trim() });
    });
  });
}

/** 저장소가 main 을 체크아웃 중일 때만 SHA 를 돌려준다 (다른 브랜치면 건드리지 않는다) */
export function makeHostShaReaders({ repoDir, branch = "main", gitFn = git }) {
  return {
    getLocalSha: async () => {
      const cur = await gitFn(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"], 10_000);
      if (!cur.ok || cur.out !== branch) return null;
      const r = await gitFn(repoDir, ["rev-parse", "HEAD"], 10_000);
      return r.ok && SHA40_RE.test(r.out) ? r.out.toLowerCase() : null;
    },
    getRemoteSha: async () => {
      const r = await gitFn(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`], 15_000);
      const m = r.ok ? r.out.match(/\b([0-9a-f]{40})\b/i) : null;
      return m ? m[1].toLowerCase() : null;
    },
  };
}

/** 이 프로세스가 끝나길 기다렸다가 WMI 로 독립 프로세스를 띄우는 PowerShell 스크립트 (부모 작업·잡이 끝나도 살아남게) */
export function buildRelaunchScript({ pid, nodeBin, serverPath, cwd }) {
  const q = (s) => String(s).replace(/'/g, "''");
  const cmdline = `"${nodeBin}" "${serverPath}"`;
  return [
    `Wait-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue`,
    "Start-Sleep -Seconds 1",
    `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${q(cmdline)}'; CurrentDirectory = '${q(cwd)}' } | Out-Null`,
  ].join("; ");
}

/** createAutoReloader 에 꽂는 prepare(pull)·swap(재시작 예약 뒤 종료) */
export function makeSelfUpdater({
  repoDir,
  branch = "main",
  serverPath,
  nodeBin = process.execPath,
  pid = process.pid,
  gitFn = git,
  spawnFn = spawn,
  exitFn = (code) => process.exit(code),
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
}) {
  return {
    prepare: async () => {
      const r = await gitFn(repoDir, ["pull", "--ff-only", "origin", branch], 120_000);
      return r.ok ? { ok: true } : { ok: false, error: r.err.slice(0, 300) || "git pull 실패" };
    },
    swap: async () => {
      const script = buildRelaunchScript({ pid, nodeBin, serverPath, cwd: repoDir });
      try {
        const child = spawnFn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        child.unref();
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      log("디스패처 후처리: git pull 완료, 재시작해요");
      // 종료 전에 반환하면 게이트가 풀려 새 세션이 끊긴다 → 대기 후 종료까지 이 안에서 처리
      await sleepFn(500);
      exitFn(0);
      return { ok: true };
    },
  };
}
