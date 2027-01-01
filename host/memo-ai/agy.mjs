// 메모 AI (Agy): PC 에 로그인된 Agy CLI 를 도구 차단 설정과 함께 한 번 실행해 JSON 스키마 응답만 받는다.
// 메모·질문·음성 글은 명령줄·파일·로그에 남기지 않고 stream-json 표준 입력으로만 넘긴다.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isQuotaText, quotaError, TIMEOUT_MS } from "./claude.mjs";

export const DEFAULT_AGY_MODEL = "gemini-4-neon-low";
const MAX_LINE = 200_000;
const MAX_ERR = 16_000;
const MODEL_RE = /^[A-Za-z0-9._:/-]{1,80}$/;

/** Agy 세션 전용 도구 차단 설정 (파일 읽기/쓰기·명령·MCP 모두 거부). */
export const DENY_SETTINGS = JSON.stringify({
  permissions: {
    deny: ["read_file(*)", "write_file(*)", "command(*)", "mcp(*)"],
  },
});

/** Agy CLI 에는 실행에 필요한 OS 환경 변수만 넘긴다 (Claude 토큰·.env.local 비밀값 제외). */
export function agyEnv(env) {
  const keep = new Set([
    "path", "pathext", "systemroot", "comspec", "temp", "tmp", "home", "userprofile",
    "appdata", "localappdata",
  ]);
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => keep.has(k.toLowerCase()) && v !== undefined));
}

export function agyModel(env = process.env) {
  const raw = typeof env?.MEMO_AI_AGY_MODEL === "string" ? env.MEMO_AI_AGY_MODEL.trim() : "";
  return raw && MODEL_RE.test(raw) ? raw : DEFAULT_AGY_MODEL;
}

export function agyBin({ env = process.env, home = homedir(), platform = process.platform, exists = existsSync } = {}) {
  const candidates =
    platform === "win32"
      ? [
          join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "agy", "bin", "agy.exe"),
          join(home, ".local", "bin", "agy.exe"),
        ]
      : [join(home, ".local", "bin", "agy")];
  return candidates.find((p) => exists(p)) ?? null;
}

export function agyArgs(task, { model = agyModel() } = {}) {
  return [
    "--model", model,
    "--disable-slash-commands",
    "--settings", DENY_SETTINGS,
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--json-schema", task.schema,
  ];
}

/** 시스템 안내와 사용자 입력 JSON 을 stream-json 표준 입력 한 줄로 만든다. */
export function agyStreamInput(task, input) {
  const content = `${task.system}\n- 도구는 사용하지 않는다.\n\n${JSON.stringify(input)}`;
  return `${JSON.stringify({ event: "user", message: { content } })}\n`;
}

/** NDJSON 출력에서 마지막 result 이벤트를 꺼낸다. 없으면 null */
export function parseAgyStream(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed?.event === "result" && parsed.result && typeof parsed.result === "object") {
        return parsed.result;
      }
    } catch {
      // JSON 이 아닌 줄은 건너뛴다
    }
  }
  return null;
}

/** [signal] 이 취소되면 실행 중인 Agy CLI 도 끈다. 오류에는 메모·질문 내용을 담지 않는다. */
export function runAgy(task, input, signal, { bin = agyBin(), model = agyModel(), spawnFn = spawn } = {}) {
  if (!bin) return Promise.reject(new Error("agy not found"));
  return new Promise((resolve, reject) => {
    // 저장소 밖에서 실행해 프로젝트 설정을 읽지 않게 한다.
    const child = spawnFn(bin, agyArgs(task, { model }), {
      cwd: tmpdir(),
      env: agyEnv(process.env),
      windowsHide: true,
      timeout: TIMEOUT_MS,
      signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    let finalResult = null;
    let lastLine = "";
    let errOut = "";

    function consumeLine(raw) {
      const line = raw.trim();
      if (!line) return;
      lastLine = line.slice(-2000);
      if (!line.startsWith("{")) return;
      try {
        const parsed = JSON.parse(line);
        if (parsed?.event === "result" && parsed.result && typeof parsed.result === "object") {
          finalResult = parsed.result;
        }
      } catch {
        // ignore non-JSON line
      }
    }

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        consumeLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
      if (buf.length > MAX_LINE) buf = buf.slice(-MAX_LINE);
    });
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on?.("data", (chunk) => {
      if (errOut.length < MAX_ERR) errOut += chunk;
    });
    child.on("error", (e) => reject(new Error(e.name === "AbortError" ? "aborted" : "agy spawn failed")));
    child.stdin.on("error", () => {});
    child.on("close", (code) => {
      if (buf) consumeLine(buf);
      if (code !== 0) {
        if (isQuotaText(errOut) || isQuotaText(finalResult?.error) || isQuotaText(lastLine)) {
          return reject(quotaError("agy quota"));
        }
        return reject(new Error(`agy exit ${code ?? "timeout"}`));
      }
      if (!finalResult) return reject(new Error("agy output is not JSON"));
      if (finalResult.status !== "SUCCESS") {
        if (isQuotaText(finalResult.error) || isQuotaText(errOut)) return reject(quotaError("agy quota"));
        return reject(new Error("agy returned an error"));
      }
      if (finalResult.structured_output === undefined) return reject(new Error("agy output has no structured_output"));
      resolve(finalResult.structured_output);
    });
    child.stdin.end(agyStreamInput(task, input));
  });
}
