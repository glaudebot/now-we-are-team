// 후처리: 이 저장소(nwat)가 main 에 반영되면 디스패처가 스스로 git pull → 재시작한다 (#3874).
// 반영하는 PC Claude 세션이 자기 디스패처를 내리지 않도록, 반영(배포)과 후처리(재시작)의 주체를 나눈다.
// 방 서버(auto-reload.mjs)와 같은 createAutoReloader 를 쓴다: idle 게이트로 실행 중인 세션이 끝난 뒤에만 교체한다.
import { execFile } from "node:child_process";

const SHA40_RE = /^[0-9a-f]{40}$/i;

function git(repoDir, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile("git", ["-C", repoDir, ...args], { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout ?? "").trim(), err: String(stderr ?? err?.message ?? "").trim() });
    });
  });
}

/** 저장소가 main 을 체크아웃 중일 때만 SHA 를 돌려준다 (다른 브랜치면 건드리지 않는다). runningCommit 이 있으면 디스크가 먼저 pull 돼도 실행 중 커밋 기준으로 비교한다 */
export function makeHostShaReaders({ repoDir, branch = "main", runningCommit = null, gitFn = git }) {
  const fixedSha = typeof runningCommit === "string" && SHA40_RE.test(runningCommit.trim()) ? runningCommit.trim().toLowerCase() : null;
  return {
    getLocalSha: async () => {
      const cur = await gitFn(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"], 10_000);
      if (!cur.ok || cur.out !== branch) return null;
      if (fixedSha) return fixedSha;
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

/** PowerShell -EncodedCommand 용 UTF-16LE base64 인코더 */
export function encodePowerShellCommand(script) {
  return Buffer.from(String(script), "utf16le").toString("base64");
}

/**
 * 기존 디스패처 프로세스(pid)가 종료될 때까지 기다린 뒤 새 디스패처를 detached 로 띄우는 Node CJS 코드.
 * Windows PowerShell 5.1 은 Node detached:true 에서 스크립트 없이 즉시 종료되므로,
 * WMI 로 독립 node.exe 대기자 프로세스를 띄워 안전하게 재기동한다.
 */
export function buildWaiterCode({ pid, nodeBin, serverPath, cwd, maxWaitMs = 30_000, relaunchDelayMs = 1_000 }) {
  const safePid = Number(pid);
  const safeMaxWait = Number(maxWaitMs);
  const safeDelay = Number(relaunchDelayMs);
  return [
    'const { spawn } = require("node:child_process");',
    `const pid = ${safePid};`,
    `const deadline = Date.now() + ${safeMaxWait};`,
    "function waitExit() {",
    "  let alive = false;",
    "  try { process.kill(pid, 0); alive = true; } catch {}",
    "  if (alive && Date.now() < deadline) return setTimeout(waitExit, 200);",
    "  setTimeout(() => {",
    `    const child = spawn(${JSON.stringify(String(nodeBin))}, [${JSON.stringify(String(serverPath))}], { cwd: ${JSON.stringify(String(cwd))}, detached: true, stdio: "ignore", windowsHide: true });`,
    "    child.unref();",
    `  }, ${safeDelay});`,
    "}",
    "waitExit();",
  ].join(" ");
}

/** WMI 로 독립 대기자(node -e) 프로세스를 창 없이(ShowWindow=0) 생성하는 PowerShell 스크립트 */
export function buildRelaunchScript({ pid, nodeBin, serverPath, cwd }) {
  const q = (s) => String(s).replace(/'/g, "''");
  const waiterB64 = Buffer.from(buildWaiterCode({ pid, nodeBin, serverPath, cwd }), "utf8").toString("base64");
  const cmdline = `"${nodeBin}" -e "eval(Buffer.from('${waiterB64}','base64').toString('utf8'))"`;
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    "$si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly",
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${q(cmdline)}'; CurrentDirectory = '${q(cwd)}'; ProcessStartupInformation = $si }`,
    'if ($r.ReturnValue -ne 0) { Write-Error "Win32_Process.Create failed: $($r.ReturnValue)"; exit 1 }',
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
  execFileFn = execFile,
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
      const encoded = encodePowerShellCommand(script);
      const launch = await new Promise((resolveLaunch) => {
        execFileFn(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
          { timeout: 15_000, windowsHide: true },
          (err, _stdout, stderr) => {
            if (err) {
              const msg = String(stderr || err.message || err).trim().slice(0, 300);
              resolveLaunch({ ok: false, error: msg || "재시작 프로세스 생성 실패" });
              return;
            }
            resolveLaunch({ ok: true });
          },
        );
      });
      if (!launch.ok) {
        log(`디스패처 후처리 재시작 예약 실패: ${launch.error}`);
        return launch;
      }
      log("디스패처 후처리: git pull 완료, 재시작해요");
      // 종료 전에 반환하면 게이트가 풀려 새 세션이 끊긴다 → 대기 후 종료까지 이 안에서 처리
      await sleepFn(500);
      exitFn(0);
      return { ok: true };
    },
  };
}
