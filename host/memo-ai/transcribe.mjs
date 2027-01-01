// 음성 명령 받아쓰기: not-a-voice 가 보낸 짧은 녹음을 Groq 로 보내 글자로 바꾼다.
// 녹음과 글자는 메모리에서만 다루고, 오류에도 내용을 담지 않는다. 키는 이 PC 의 파일에서만 읽는다.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { HttpError } from "./request.mjs";

const URL_GROQ = "https://api.groq.com/openai/v1/audio/transcriptions";
const KEY_FILE = join(homedir(), ".we-are-not-a-team", "groq.env");
/** 앞의 모델이 한도를 넘으면 다음 모델로 넘긴다. 한도는 모델마다 따로 센다. */
export const MODELS = ["whisper-large-v3", "whisper-large-v3-turbo"];
/** 자주 쓰는 말을 알려 주면 이름을 더 잘 맞힌다 (we-are-not-a-team #7460) */
const HINT = "헤이 글로드, 클로드한테 물어봐 줘. 채팅방, 일정, 할 일, 알람, 유튜브, 볼륨.";
const TIMEOUT_MS = 20_000;
/** 16kHz 16bit 한 채널로 20초. 앱은 호출어까지 17초 아래로 보낸다. */
const MAX_WAV = 44 + 20 * 32_000;

/** {audio: base64 WAV(16kHz·16bit·한 채널)} 를 확인한다. 틀리면 null */
export function parseAudio(body) {
  if (typeof body?.audio !== "string" || body.audio.length > Math.ceil(MAX_WAV / 3) * 4) return null;
  const wav = Buffer.from(body.audio, "base64");
  if (wav.length <= 44 || wav.toString("latin1", 0, 4) !== "RIFF" || wav.toString("latin1", 8, 16) !== "WAVEfmt ") return null;
  const pcm16kMono = wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 1 && wav.readUInt32LE(24) === 16_000 && wav.readUInt16LE(34) === 16;
  return pcm16kMono ? { wav } : null;
}

/** 녹음 앞에 함께 담긴 호출어("헤이 글로드")를 뺀다. 그 앞에 잡힌 다른 말도 명령이 아니라서 뺀다. */
export function dropHotword(text) {
  return text.replace(/^.{0,20}?(?:헤이|해이|에이|hey|hei)[\s,.!]*(?:글|클|그|크|굴|쿨|gl|cl|kl)[^\s,.!?]*[\s,.!?]*/i, "").trim();
}

/** Groq 의 verbose_json 에서 글자만 꺼낸다. 말이 없는 구간에 지어낸 글은 뺀다 (whisper 기본 기준). */
export function toTranscript(value) {
  if (!Array.isArray(value?.segments)) return null;
  const heard = value.segments.filter((s) => typeof s?.text === "string" && !(s.no_speech_prob > 0.6 && s.avg_logprob < -1));
  return { text: dropHotword(heard.map((s) => s.text).join("").replace(/\s+/g, " ").trim()).slice(0, 1000) };
}

export async function groqKey(file = KEY_FILE) {
  const text = await readFile(file, "utf8").catch(() => "");
  return /^\s*GROQ_API_KEY\s*=\s*["']?([^\s"']+)/m.exec(text)?.[1] ?? null;
}

export async function transcribe({ wav }, signal, { getKey = groqKey, fetchFn = fetch } = {}) {
  const key = await getKey();
  if (!key) throw new HttpError(503, "no_key");
  for (const model of MODELS) {
    const form = new FormData();
    form.set("file", new Blob([wav], { type: "audio/wav" }), "command.wav");
    for (const [k, v] of Object.entries({ model, language: "ko", prompt: HINT, temperature: "0", response_format: "verbose_json" })) form.set(k, v);
    let res;
    try {
      res = await fetchFn(URL_GROQ, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: form,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      if (res.ok) return await res.json();
    } catch {
      throw new HttpError(502, "groq_unreachable");
    }
    await res.body?.cancel().catch(() => {});
    if (res.status === 401 || res.status === 403) throw new HttpError(503, "bad_key");
    if (res.status !== 429) throw new HttpError(502, "groq_failed");
  }
  throw new HttpError(429, "groq_limit");
}
