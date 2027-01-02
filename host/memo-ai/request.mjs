// 메모 AI 서버의 요청 확인: 본문 읽기, 입력 검사, Tailscale 주인 계정
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const MAX_BODY = 2_000_000;
/** 앱이 보내는 한도(메모 10만 자)보다 조금 넉넉하게 */
const MAX_CHARS = 110_000;

export class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

/** 이유를 적어 거절한 것. 이유는 폰에만 보여 주고 로그에는 남기지 않는다. */
export class Refused extends Error {}

const text = (v) => typeof v === "string";

/** 앱이 보낸 이미지 값을 확인한다. 형식 표시와 실제 첫 바이트가 맞는 JPEG·PNG 만 받는다. */
export function asImage(value) {
  if (!value || typeof value !== "object") return null;
  const { mediaType, data } = value;
  if (mediaType !== "image/jpeg" && mediaType !== "image/png") return null;
  if (typeof data !== "string" || data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  if (!data.startsWith(mediaType === "image/jpeg" ? "/9j/" : "iVBORw0KGgo")) return null;
  return { mediaType, data };
}

/** 요청 값을 확인하고 모델에 넘길 것만 골라 담는다. 틀리면 null */
export function parseInput(path, body) {
  if (path === "/organize") {
    if (!text(body?.title) || !text(body?.body) || !(body.title + body.body).trim()) return null;
    if (body.title.length + body.body.length > MAX_CHARS) return null;
    return { title: body.title, body: body.body };
  }
  if (!text(body?.question) || !body.question.trim() || body.question.length > 1000) return null;
  if (!Array.isArray(body.memos) || !body.memos.length) return null;
  if (!body.memos.every((m) => text(m?.title) && text(m?.body))) return null;
  if (body.memos.reduce((n, m) => n + m.title.length + m.body.length, 0) > MAX_CHARS) return null;
  return { question: body.question, memos: body.memos.map((m, i) => ({ n: i + 1, title: m.title, body: m.body })) };
}

/** 이 PC 의 Tailscale 주인 계정. tailscale status --json 에서 읽는다. */
export function ownerFrom(status) {
  return status?.User?.[String(status?.Self?.UserID)]?.LoginName ?? null;
}

export function tailscaleOwner() {
  const installed = join(process.env.ProgramFiles ?? "", "Tailscale", "tailscale.exe");
  const bin = existsSync(installed) ? installed : "tailscale";
  return new Promise((done) => {
    execFile(bin, ["status", "--json"], { timeout: 10_000, windowsHide: true, maxBuffer: 20_000_000 }, (err, out) => {
      try {
        done(err ? null : ownerFrom(JSON.parse(out)));
      } catch {
        done(null);
      }
    });
  });
}

export async function readJson(req, maxBody = MAX_BODY) {
  const declared = Number(req.headers?.["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > maxBody) throw new HttpError(413, "too_large");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) throw new HttpError(413, "too_large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "bad_request");
  }
}
