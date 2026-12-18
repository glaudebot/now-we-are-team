// M1-2 디스패처: 방 앱이 보낸 @claude 깨움을 받아 PC 에서 `claude -p` 로 돌린다 (claude.ai 예약 작업 Fire URL 대체).
// 의존성 없음 (Node 내장만). 실행: node host/dispatcher/server.mjs  (설정은 host\.env.local)
//
//   POST /fire          {room_id, trigger_seq, from}  → 202 (큐에 넣음). 인증: Authorization: Bearer <DISPATCHER_SECRET>
//   POST /fire          {agent:"agy", kind}           → Agy 워커 127.0.0.1 /wake 로 넘김 (M1-3). 202 = 워커가 받음, 502 = 못 받음
//   GET  /health        → {ok, running, queued}
//   ANY  /room/<경로>    → ROOM_API_BASE/<경로> 로 넘김 + Authorization: Bearer <AGENT_KEY_CLAUDE> 를 붙임
//                          (클라우드 세션의 프록시 역할. 키는 claude 자식 프로세스에 넘기지 않는다)
//   GET  /vercel/<경로>  → VERCEL_API_BASE/<경로> (기본 Vercel 방 앱) + 같은 키. Claude 반영 뒤 운영 확인용, 읽기만
//
// 127.0.0.1 에만 연다 (Funnel·LAN 에 안 엶). 같은 PC 의 방 서버만 부른다.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  createAutoReloader,
  makeGitShaReaders,
  makePowerShellReloader,
  makeReloadFailNotifier,
} from "./auto-reload.mjs";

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

/** 프롬프트 틀(prompt.md)에 깨움 값을 넣는다 */
export function buildPrompt(template, job, proxyBase) {
  return template
    .replaceAll("{{ROOM_API}}", proxyBase)
    .replaceAll("{{PAYLOAD}}", [`room_id: ${job.roomId}`, `trigger_seq: ${job.seq}`, `from: ${job.from}`].join("\n"));
}

/**
 * 디스패처 본체. 테스트에서 runJob 을 바꿔 끼운다.
 * opts: { secret, agentKey, roomApiBase, port, log, runJob(job) → Promise<{code, timedOut}>, onFail(job, result) }
 */
export function createDispatcher(opts) {
  const queue = [];
  const seen = new Set(); // 같은 trigger_seq 는 한 번만 (최근 500개)
  let running = null;
  let swapHeld = false;
  const idleWaiters = [];
  const log = opts.log ?? (() => {});

  async function pump() {
    if (running || swapHeld || queue.length === 0) return;
    running = queue.shift();
    const job = running;
    const started = Date.now();
    log(`시작 #${job.seq} (방 ${job.roomId.slice(0, 8)})`);
    let result;
    try {
      result = await opts.runJob(job);
    } catch (e) {
      result = { code: -1, error: e instanceof Error ? e.message : String(e) };
    }
    const sec = Math.round((Date.now() - started) / 1000);
    log(`끝 #${job.seq} 종료 코드 ${result.code}${result.timedOut ? " (시간 초과)" : ""} ${sec}초`);
    if (result.code !== 0) {
      try {
        await opts.onFail?.(job, result);
      } catch (e) {
        log(`오류 답장 실패 #${job.seq}: ${e instanceof Error ? e.message : e}`);
      }
    }
    running = null;
    if (swapHeld) {
      while (idleWaiters.length) idleWaiters.shift()();
      return;
    }
    pump();
  }

  /** 방 서버 교체(Swap) 직전 진행 중인 claude 세션이 끝나기를 기다리고, 끝날 때까지 새 작업을 잠근다 */
  async function acquireSwapGate() {
    swapHeld = true;
    if (running) {
      await new Promise((resolveIdle) => idleWaiters.push(resolveIdle));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      swapHeld = false;
      pump();
    };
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
        return send(res, 200, { ok: true, running: running?.seq ?? null, queued: queue.length, reloading: swapHeld });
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
        log(`받음 #${job.seq} (대기 ${queue.length})`);
        send(res, 202, { queued: true, position: queue.length + (running ? 1 : 0) });
        pump();
        return;
      }
      if (url.pathname.startsWith("/room/")) {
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

  return { server, acquireSwapGate, state: () => ({ running, queue: [...queue], reloading: swapHeld }) };
}

/** 실제 실행: 작업 폴더에서 claude -p (프롬프트는 stdin). 시간 초과면 프로세스 트리째 끈다 */
export function makeClaudeRunner({ bin, args, cwd, timeoutMs, template, proxyBase, logFile, childEnv }) {
  return (job) =>
    new Promise((resolveRun) => {
      const win = process.platform === "win32";
      const child = spawn(bin, args, { cwd, env: childEnv, shell: win, windowsHide: true });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        if (win) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        else child.kill("SIGKILL");
      }, timeoutMs);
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
        resolveRun({ code: code ?? -1, timedOut });
      });
      child.stdin.end(buildPrompt(template, job, proxyBase));
    });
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
export function makeFailReporter({ roomApiBase, agentKey }) {
  return async (job, result) => {
    const why = result.timedOut ? "시간 초과로 멈췄어요" : `종료 코드 ${result.code}`;
    const res = await fetch(`${roomApiBase}/api/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${agentKey}` },
      body: JSON.stringify({
        roomId: job.roomId,
        reply_to_seq: job.seq,
        content: `PC 디스패처 실행 실패: ${why}. 다시 부르거나 PC 의 host\\logs\\dispatcher.log 를 봐 주세요.`,
      }),
    });
    if (!res.ok && res.status !== 409) throw new Error(`답장 ${res.status}`);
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
    const line = `${new Date().toISOString()} ${m}`;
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
  // 자식 claude 에는 방 키·비밀을 넘기지 않는다 (process.env 에는 원래 없음: .env.local 은 따로 읽음)
  const childEnv = { ...process.env };
  const vercelApiBase = (env.VERCEL_API_BASE || "https://we-are-not-a-team.vercel.app").replace(/\/+$/, "");
  const { server, acquireSwapGate } = createDispatcher({
    secret: env.DISPATCHER_SECRET,
    agentKey: env.AGENT_KEY_CLAUDE,
    roomApiBase,
    vercelApiBase,
    log,
    runJob: makeClaudeRunner({
      bin: env.CLAUDE_BIN || "claude",
      // 클라우드 예약 세션처럼 묻지 않고 돈다. main 반영은 건희 반영 버튼 승인 때만 (prompt.md·CLAUDE_AGENT.md 5번)
      args: ["-p", "--permission-mode", env.CLAUDE_PERMISSION_MODE || "bypassPermissions"],
      cwd: workdir,
      timeoutMs: Number(env.CLAUDE_TIMEOUT_MIN || 30) * 60_000,
      template: readFileSync(join(HERE, "prompt.md"), "utf8"),
      proxyBase,
      logFile,
      childEnv,
    }),
    onFail: makeFailReporter({ roomApiBase, agentKey: env.AGENT_KEY_CLAUDE }),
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
  let autoReloader = null;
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
      acquireSwapGate,
      onFail: failNotifier,
      log,
    });
  }

  server.listen(port, "127.0.0.1", () => {
    log(`디스패처 시작 127.0.0.1:${port} → 방 ${roomApiBase}, 작업 폴더 ${workdir}, Agy 깨움 ${agyWakeUrl}`);
    if (autoReloader) {
      autoReloader.start();
      log(`방 서버 자동 리로드 감시: ${roomDir} (${roomBranch}, ${reloadIntervalSec}초 간격)`);
    }
  });
}
