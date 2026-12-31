#!/usr/bin/env node
// 방 Claude 세션이 답장을 한 번에 올리는 명령 (we-are-not-a-team #7299). 본문은 stdin, 사용량은 세션 기록에서 센다.
//   node reply.mjs --base <방 API> --room <id> --seq <트리거> --session <id> [--meta <metadata.json>] [--separate] <<'EOF' … EOF
// --separate: 트리거에 답장으로 달지 않는 추가 메시지 (답장은 트리거마다 하나만 받음). 사용량은 붙이지 않는다.
// 인증은 디스패처 프록시가 붙인다.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const RETRY_DELAYS_MS = [3_000, 7_000, 15_000]; // 방 서버 교체(약 10초)보다 넉넉하게

/** 세션 기록(JSONL)에서 토큰 사용량 합계. 같은 응답이 여러 줄로 나뉘어 있어 id 로 한 번만 센다 */
export function sumUsage(jsonl) {
  const byId = new Map();
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      if (m.type === "assistant" && m.message?.usage) byId.set(m.message.id, m.message);
    } catch {
      // 쓰는 중이라 잘린 마지막 줄
    }
  }
  if (byId.size === 0) return null;
  const total = { input: 0, output: 0, cache_write: 0, cache_read: 0 };
  const models = new Map();
  for (const { usage: u, model } of byId.values()) {
    total.input += u.input_tokens ?? 0;
    total.output += u.output_tokens ?? 0;
    total.cache_write += u.cache_creation_input_tokens ?? 0;
    total.cache_read += u.cache_read_input_tokens ?? 0;
    if (typeof model === "string" && model.startsWith("claude-")) models.set(model, (models.get(model) ?? 0) + 1);
  }
  const top = [...models].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "unknown";
  return { ...total, model: top.replace(/[^a-z0-9.-]/g, "") };
}

/** 세션 사용량. 못 읽어도 답장은 올라가야 하니 던지지 않고 null */
export function readSessionUsage(sessionId, projectsDir = join(homedir(), ".claude", "projects")) {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId ?? "") || !existsSync(projectsDir)) return null;
  try {
    for (const dir of readdirSync(projectsDir)) {
      const file = join(projectsDir, dir, `${sessionId}.jsonl`);
      if (existsSync(file)) return sumUsage(readFileSync(file, "utf8"));
    }
  } catch (e) {
    console.error(`사용량을 못 읽어 빼고 올려요: ${e instanceof Error ? e.message : e}`);
  }
  return null;
}

export function buildBody({ room, seq, content, meta = {}, usage = null, separate = false }) {
  const text = content.replace(/^\uFEFF/, "").trim();
  if (!text) throw new Error("본문이 비어 있어요 (stdin).");
  if (!room) throw new Error("--room 이 필요해요.");
  if (!separate && (!Number.isSafeInteger(seq) || seq <= 0)) throw new Error("--seq 가 필요해요.");
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error("--meta 는 JSON 객체여야 해요.");
  return {
    roomId: room,
    content: text,
    ...(separate ? {} : { reply_to_seq: seq }),
    metadata: { ...(usage && !separate ? { usage } : {}), ...meta },
  };
}

/** 연결 실패·5xx 면 다시 올린다. 추가 메시지는 서버가 중복을 못 막으니 한 번만 */
export async function postReply(base, body, { fetchFn = fetch, delays = RETRY_DELAYS_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const waits = body.reply_to_seq ? delays : [];
  for (let i = 0; ; i++) {
    let failure;
    try {
      const res = await fetchFn(`${base}/api/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      const json = await res.json().catch(() => null);
      if (res.ok) return { seq: json?.message?.seq ?? null, duplicate: Boolean(json?.duplicate) };
      failure = new Error(`HTTP ${res.status}: ${json?.error ?? "이유 없음"}`);
      if (res.status < 500) throw Object.assign(failure, { final: true });
    } catch (e) {
      if (e?.final) throw e;
      failure = e;
    }
    if (i >= waits.length) throw failure;
    await sleep(waits[i]);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values: v } = parseArgs({
      options: {
        base: { type: "string" },
        room: { type: "string" },
        seq: { type: "string" },
        session: { type: "string" },
        meta: { type: "string" },
        separate: { type: "boolean", default: false },
      },
    });
    if (!/^http:\/\/127\.0\.0\.1:\d{2,5}\/room$/.test(v.base ?? "")) throw new Error("--base 는 디스패처 프록시 주소만 돼요.");
    const body = buildBody({
      room: v.room,
      seq: Number(v.seq),
      content: readFileSync(0, "utf8"),
      meta: v.meta ? JSON.parse(readFileSync(v.meta, "utf8")) : {},
      usage: v.separate ? null : readSessionUsage(v.session),
      separate: v.separate,
    });
    const out = await postReply(v.base, body);
    console.log(`올림: #${out.seq}${out.duplicate ? " (이미 올린 답장이 있어 그대로 둠)" : ""}`);
  } catch (e) {
    console.error(`답장 실패: ${e instanceof Error ? e.message : e}`);
    process.exitCode = 1;
  }
}
