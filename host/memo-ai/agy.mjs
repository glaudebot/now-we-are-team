// 메모 AI (Agy): PC 에 로그인된 Agy CLI 를 전용 무도구 에이전트·권한 차단 설정과 함께 한 번 실행해 JSON 스키마 응답만 받는다.
// 메모·질문·음성 글은 명령줄·파일·로그에 남기지 않고 stream-json 표준 입력으로만 넘기며, 실행 종료(실패·취소 포함) 시 임시 로그와 해당 대화 기록(conversations·brain)을 즉시 지운다.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { inputImages, isQuotaText, quotaError, TIMEOUT_MS, timeoutError } from "./claude.mjs";

export const DEFAULT_AGY_MODEL = "gemini-4-neon-low";
export const AGY_AGENT_NAME = "memo-ai-notools";
const MAX_LINE = 200_000;
const MAX_ERR = 16_000;
const CLEANUP_TIMEOUT_MS = 15_000;
const MODEL_RE = /^[A-Za-z0-9._:/-]{1,80}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Agy 전용 무도구 에이전트 정의.
 * excludeDefaultComponents + inheritCustomizations:false + inheritMcp:false + tools:[finish] 로
 * 파일·명령·웹 검색·브라우저·하위 에이전트·예약·MCP 도구를 모델 선언 단계에서 제거하고
 * structured_output 전달에 필요한 finish 만 남긴다.
 */
export const AGY_AGENT_DEF = [
  "---",
  `name: ${AGY_AGENT_NAME}`,
  "description: Structured JSON only, no external tools.",
  "mainAgent: true",
  "subagent: false",
  "inheritCustomizations: false",
  "inheritMcp: false",
  "excludeDefaultComponents: true",
  "tools:",
  "  - finish",
  "---",
  "Return only the requested structured output. Do not call any external tools.",
  "",
].join("\n");

/** Agy 세션 전용 권한 차단 설정 (심층 방어: 엄격 모드 + 파일·명령·MCP·URL 전체 거부). */
export const DENY_SETTINGS = JSON.stringify({
  agentMode: "",
  toolPermission: "strict",
  permissions: {
    deny: [
      "read_file(*)",
      "write_file(*)",
      "command(*)",
      "mcp(*)",
      "read_url(*)",
      "execute_url(*)",
      "download_url(*)",
    ],
  },
});

/** 저장소 밖 임시 폴더에 전용 에이전트 정의만 둔 격리 작업 폴더를 준비한다. */
export function ensureAgyWorkspace(dir = join(tmpdir(), "memo-ai-agy-sandbox")) {
  const agentsDir = join(dir, ".agents", "agents");
  const agentPath = join(agentsDir, `${AGY_AGENT_NAME}.md`);
  mkdirSync(agentsDir, { recursive: true });
  try {
    if (readFileSync(agentPath, "utf8") === AGY_AGENT_DEF) return dir;
  } catch {
    // 파일이 없거나 읽지 못하면 새로 쓴다.
  }
  writeFileSync(agentPath, AGY_AGENT_DEF, "utf8");
  return dir;
}

export function agyDataDir({ env = process.env, home = homedir() } = {}) {
  const root = env.USERPROFILE || env.HOME || home;
  return join(root, ".gemini", "antigravity-cli");
}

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

/**
 * Gemini 는 문자열 enum 안에 빈 문자열("")이 있으면 400(cannot be empty)으로 거절한다.
 * 빈 값이 든 enum 은 일반 문자열로 바꿔 보내고, 원래 허용 값 목록은 사후 검증과 안내 문구에 쓴다.
 */
export function prepareAgySchema(rawSchema) {
  const original = JSON.parse(rawSchema);
  const removedEnums = [];
  function walk(node, fieldName) {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((item) => walk(item, fieldName));
    const copy = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
        const props = {};
        for (const [propName, propSchema] of Object.entries(v)) {
          props[propName] = walk(propSchema, propName);
        }
        copy[k] = props;
      } else {
        copy[k] = walk(v, fieldName);
      }
    }
    if (copy.type === "string" && Array.isArray(copy.enum) && copy.enum.includes("")) {
      removedEnums.push({ field: fieldName || "value", values: [...copy.enum] });
      delete copy.enum;
    }
    return copy;
  }
  const sanitized = walk(original, "");
  return {
    schema: removedEnums.length ? JSON.stringify(sanitized) : rawSchema,
    removedEnums,
    original,
  };
}

/** 모델이 돌려준 값이 원래 스키마의 enum 제약(빈 문자열 포함)을 지키는지 확인한다. */
export function validateAgyEnums(value, schemaNode) {
  if (!schemaNode || typeof schemaNode !== "object") return true;
  if (Array.isArray(schemaNode.enum)) {
    return schemaNode.enum.includes(value);
  }
  if (schemaNode.type === "object" && schemaNode.properties && value && typeof value === "object" && !Array.isArray(value)) {
    for (const [k, propSchema] of Object.entries(schemaNode.properties)) {
      if (Object.hasOwn(value, k) && !validateAgyEnums(value[k], propSchema)) return false;
    }
  }
  if (schemaNode.type === "array" && schemaNode.items && Array.isArray(value)) {
    for (const item of value) {
      if (!validateAgyEnums(item, schemaNode.items)) return false;
    }
  }
  return true;
}

export function agyArgs(task, { model = agyModel(), logFile, schema } = {}) {
  const effectiveSchema = schema ?? prepareAgySchema(task.schema).schema;
  return [
    "--model", model,
    "--agent", AGY_AGENT_NAME,
    "--disable-slash-commands",
    ...(logFile ? ["--log-file", logFile] : []),
    "--settings", DENY_SETTINGS,
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--json-schema", effectiveSchema,
  ];
}

/**
 * 시스템 안내와 사용자 입력 JSON 을 stream-json 표준 입력 한 줄로 만든다.
 * 첫 줄에는 늘 task.system 이 오므로 Agy 내부 제목 요약에 메모·질문 내용이 들어가지 않는다.
 */
export function agyStreamInput(task, input, { removedEnums } = {}) {
  const removed = removedEnums ?? prepareAgySchema(task.schema).removedEnums;
  const lines = [task.system, "- 도구는 사용하지 않는다."];
  if (removed.length) {
    const desc = removed.map((r) => `${r.field}(${r.values.map((v) => JSON.stringify(v)).join(", ")})`).join("; ");
    lines.push(`- 다음 필드는 지정된 값 중 하나만 쓴다: ${desc}`);
  }
  const content = `${lines.join("\n")}\n\n${JSON.stringify(input)}`;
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

/**
 * 이번 실행에서 생긴 임시 로그·대화 DB·brain 폴더를 지운다.
 * conversationId 는 UUID 형식일 때만 처리해 다른 대화나 경로를 건드리지 않는다.
 */
export async function cleanupAgyRun({
  bin,
  conversationId,
  logFile,
  dataDir = agyDataDir(),
  env = agyEnv(process.env),
  spawnFn = spawn,
  rmFn = rm,
} = {}) {
  const safeRm = async (target, opts) => {
    if (!target) return;
    try {
      await rmFn(target, opts);
    } catch {
      // 이미 지워졌거나 잠긴 경우에도 원래 요청 오류를 가리지 않는다.
    }
  };

  await safeRm(logFile, { force: true });

  if (!conversationId || !UUID_RE.test(conversationId)) return;

  if (bin) {
    const cleanLog = join(tmpdir(), `memo-ai-agy-clean-${randomUUID()}.log`);
    await new Promise((resolve) => {
      try {
        const cleaner = spawnFn(bin, ["--log-file", cleanLog, "conversations", "clean", "--yes", conversationId], {
          cwd: tmpdir(),
          env,
          windowsHide: true,
          timeout: CLEANUP_TIMEOUT_MS,
          stdio: "ignore",
        });
        cleaner.on("error", () => resolve());
        cleaner.on("close", () => resolve());
      } catch {
        resolve();
      }
    });
    await safeRm(cleanLog, { force: true });
  }

  // agy conversations clean 은 brain/<id> 의 transcript 로그를 남기므로 함께 지운다.
  await safeRm(join(dataDir, "brain", conversationId), { recursive: true, force: true });
  // clean 실패 대비 해당 conversationId 파일만 추가로 정리한다.
  await safeRm(join(dataDir, "conversations", `${conversationId}.db`), { force: true });
  await safeRm(join(dataDir, "conversations", `${conversationId}.db-wal`), { force: true });
  await safeRm(join(dataDir, "conversations", `${conversationId}.db-shm`), { force: true });
  await safeRm(join(dataDir, "presence", `${conversationId}.lock`), { force: true });
}

/** [signal] 이 취소되면 실행 중인 Agy CLI 도 끈다. 오류에는 메모·질문 내용을 담지 않는다. */
export function runAgy(
  task,
  input,
  signal,
  {
    bin = agyBin(),
    model = agyModel(),
    spawnFn = spawn,
    workspaceDir,
    cleanupFn = cleanupAgyRun,
    dataDir,
  } = {},
) {
  if (!bin) return Promise.reject(new Error("agy not found"));
  if (inputImages(input)) return Promise.reject(new Error("agy does not support image input"));
  const prepared = prepareAgySchema(task.schema);
  const cwd = workspaceDir ?? ensureAgyWorkspace();
  const logFile = join(tmpdir(), `memo-ai-agy-${randomUUID()}.log`);
  const env = agyEnv(process.env);

  return new Promise((resolve, reject) => {
    const child = spawnFn(bin, agyArgs(task, { model, logFile, schema: prepared.schema }), {
      cwd,
      env,
      windowsHide: true,
      timeout: task.timeoutMs ?? TIMEOUT_MS,
      signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    let conversationId = null;
    let finalResult = null;
    let lastLine = "";
    let errOut = "";
    let settled = false;
    let cleanupPromise = null;

    function runCleanup() {
      cleanupPromise ??= Promise.resolve(
        cleanupFn({ bin, conversationId, logFile, dataDir, env, spawnFn }),
      ).catch(() => {});
      return cleanupPromise;
    }

    function finishResolve(value) {
      if (settled) return;
      settled = true;
      resolve(value);
    }

    function finishReject(err) {
      if (settled) return;
      settled = true;
      reject(err);
    }

    function consumeLine(raw) {
      const line = raw.trim();
      if (!line) return;
      lastLine = line.slice(-2000);
      if (!line.startsWith("{")) return;
      try {
        const parsed = JSON.parse(line);
        if (parsed?.event === "init" && typeof parsed.conversation_id === "string") {
          conversationId = parsed.conversation_id;
        }
        if (parsed?.event === "result" && parsed.result && typeof parsed.result === "object") {
          finalResult = parsed.result;
          if (!conversationId && typeof parsed.result.conversation_id === "string") {
            conversationId = parsed.result.conversation_id;
          }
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
    child.on("error", (e) => {
      if (e?.name === "AbortError") {
        // 프로세스 종료(close) 시점에 대화 기록을 정리하도록 맡기고 취소 오류는 즉시 반환한다.
        finishReject(new Error("aborted"));
        return;
      }
      void runCleanup().finally(() => finishReject(new Error("agy spawn failed")));
    });
    child.stdin.on("error", () => {});
    child.on("close", (code) => {
      if (buf) consumeLine(buf);
      void runCleanup().finally(() => {
        if (settled) return;
        if (code !== 0) {
          if (signal?.aborted) return finishReject(new Error("aborted"));
          if (isQuotaText(errOut) || isQuotaText(finalResult?.error) || isQuotaText(lastLine)) {
            return finishReject(quotaError("agy quota"));
          }
          if (code === null) return finishReject(timeoutError("agy exit timeout"));
          return finishReject(new Error(`agy exit ${code}`));
        }
        if (!finalResult) return finishReject(new Error("agy output is not JSON"));
        if (finalResult.status !== "SUCCESS") {
          if (isQuotaText(finalResult.error) || isQuotaText(errOut)) return finishReject(quotaError("agy quota"));
          return finishReject(new Error("agy returned an error"));
        }
        if (finalResult.structured_output === undefined) return finishReject(new Error("agy output has no structured_output"));
        if (!validateAgyEnums(finalResult.structured_output, prepared.original)) {
          return finishReject(new Error("agy output violated schema enum"));
        }
        finishResolve(finalResult.structured_output);
      });
    });
    child.stdin.end(agyStreamInput(task, input, { removedEnums: prepared.removedEnums }));
  });
}
