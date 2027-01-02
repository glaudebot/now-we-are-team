// 음성으로 데스크톱 조작하기 (not-a-voice): 노트북이 등록된 리모컨 기기로서 데스크톱의 not-a-remote 에 정해진 액션만 보낸다 (#7701).
// 등록 열쇠는 이 PC 의 파일에만 두고, 오류와 로그에 담지 않는다. 등록은 pair-pc.mjs 로 한다.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { COMMAND, MAX_TEXT, parseCommand, toCommand } from "./command.mjs";
import { Refused } from "./request.mjs";

/** 켜기 신호를 보내고 등록할 데스크톱의 Tailscale 이름 (wake.mjs 의 PCS 에 있는 이름) */
export const PC = "desktop-fig0egd";
export const PC_FILE = join(homedir(), ".we-are-not-a-team", "pc-remote.json");
const DEVICE = "노트북 (음성 명령)";
const STATUS_TIMEOUT_MS = 8_000;
/** 시작 메뉴를 처음 읽을 때는 오래 걸린다. */
const LIST_TIMEOUT_MS = 20_000;
const ACTION_TIMEOUT_MS = 15_000;
// 서버가 받는 양을 넘지 않게 자른다 (리모컨 앱과 같은 수).
const MAX_APPS = 400;
const MAX_FOLDERS = 50;
const MAX_NAME = 100;

/** 끊기거나 저장하지 않은 작업을 잃을 수 있어 폰에서 `실행`을 눌러야 하는 것 */
const ASK_FIRST = ["sleep", "restart", "shutdown"];
const LABELS = {
  play: "재생", pause: "멈춤", previous: "이전 곡", next: "다음 곡", mute_on: "음소거", mute_off: "음소거 풀기",
  screen_off: "모니터 끄기", lock: "잠금", sleep: "절전", restart: "재시작", shutdown: "PC 끄기",
};

const NOT_PAIRED = "데스크톱에 노트북이 등록돼 있지 않아요. 노트북에서 등록 명령을 실행해 주세요.";
const PAIR_REFUSED = "데스크톱이 등록을 받아 주지 않았어요. 데스크톱에서 등록 창을 다시 열고 새 코드로 해 주세요.";

export const PC_COMMAND = {
  system: [
    COMMAND.system,
    "- text 는 음성을 받아쓴 글이라 맞춤법이나 비슷한 소리가 틀릴 수 있다. 뜻이 분명할 때만 바로잡고, 확실하지 않으면 steps 를 비운다.",
    "- 일정·할 일·알람처럼 PC 조작이 아닌 일이 섞이면 steps 를 비우고 나눠서 말해 달라고 적는다.",
  ].join("\n"),
  schema: COMMAND.schema,
};

/** 등록 열쇠가 tailnet 밖으로 나가지 않게 주소를 확인한다. 127.0.0.1 은 시험용이다. */
export function isPcUrl(url) {
  return typeof url === "string" && (/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net:8446$/.test(url) || /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url));
}

/** 저장할 때와 읽을 때 같은 형식만 받는다. */
const isToken = (token) => typeof token === "string" && /^[\w-]+$/.test(token);

/** {url, id, token}. 등록하지 않았거나 파일이 이상하면 null */
export async function loadPc(file = PC_FILE) {
  try {
    const pc = JSON.parse(await readFile(file, "utf8"));
    return isPcUrl(pc?.url) && isToken(pc.token) ? pc : null;
  } catch {
    return null;
  }
}

/** 실패하면 사용자에게 보여 줄 이유를 담은 Refused 를 던진다. */
export async function callPc(pc, path, { body, timeoutMs = STATUS_TIMEOUT_MS, signal, fetchFn = fetch } = {}) {
  const limit = AbortSignal.timeout(timeoutMs);
  let res;
  let value = null;
  try {
    res = await fetchFn(pc.url + path, {
      method: body ? "POST" : "GET",
      headers: { ...(pc.token ? { Authorization: `Bearer ${pc.token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    value = await res.json().catch((e) => {
      if (e instanceof SyntaxError) return null;
      throw e;
    });
  } catch {
    if (signal?.aborted) throw new Error("aborted");
    // 보낸 뒤에 끊겼으면 이미 실행됐을 수 있다.
    throw new Refused(body ? "데스크톱의 답을 받지 못했어요. 실행됐는지 데스크톱에서 확인해 주세요." : "데스크톱이 꺼져 있거나 연결되지 않아요.");
  }
  if (res.ok && value && typeof value === "object") return value;
  if (res.status === 401) throw new Refused(pc.token ? NOT_PAIRED : PAIR_REFUSED);
  const reason = typeof value?.error === "string" ? value.error.replace(/\s+/g, " ").trim().slice(0, 200) : "";
  if (reason) throw new Refused(Number.isInteger(value.step) && value.step > 1 ? `${value.step}번째에서 멈췄어요. ${reason}` : reason);
  // Tailscale 은 받았는데 뒤의 리모컨 프로그램이 없다.
  if (res.status === 502 || res.status === 503) throw new Refused("데스크톱은 켜져 있는데 리모컨 프로그램이 응답하지 않아요. 윈도우에 로그인했는지 확인해 주세요.");
  throw new Refused("데스크톱이 이해할 수 없는 답을 보냈어요.");
}

/** PC 에 보이는 코드로 노트북을 등록한다. 다시 등록하면 같은 기기로 남고 이전 열쇠는 못 쓴다. → PC 이름 */
export async function pairPc(url, code, { file = PC_FILE, fetchFn = fetch } = {}) {
  if (!isPcUrl(url)) throw new Refused("데스크톱 주소가 맞지 않아요.");
  const id = (await loadPc(file))?.id ?? randomUUID();
  const { token, name } = await callPc({ url }, "/pair", { body: { id, name: DEVICE, code }, timeoutMs: 40_000, fetchFn });
  if (!isToken(token)) throw new Refused("데스크톱이 이해할 수 없는 답을 보냈어요.");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify({ url, id, token }), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
  return typeof name === "string" && name ? name : "데스크톱";
}

const named = (list, max) =>
  (Array.isArray(list) ? list : []).filter((x) => typeof x?.id === "string" && typeof x.name === "string").slice(0, max);

/**
 * 말을 데스크톱에 보낼 액션으로 바꾼다. 여기서는 읽기만 하고 실행하지 않는다.
 * → {reason} 또는 {summary, needsConfirm, send()}
 */
export async function planPc(text, { run, signal, load = loadPc, fetchFn = fetch }) {
  if (text.length > MAX_TEXT) return { reason: "말이 너무 길어요. 나눠서 말해 주세요." };
  const pc = await load();
  if (!pc) return { reason: NOT_PAIRED };
  const read = (path, timeoutMs) => callPc(pc, path, { timeoutMs, signal, fetchFn });
  // 꺼져 있으면 목록을 기다리지 않고 바로 알린다.
  const status = await read("/status", STATUS_TIMEOUT_MS);
  const [a, f] = await Promise.all([read("/apps", LIST_TIMEOUT_MS), read("/folders", LIST_TIMEOUT_MS)]);
  const apps = named(a.apps, MAX_APPS);
  const folders = named(f.folders, MAX_FOLDERS);
  const names = (list) => list.map((x) => x.name.slice(0, MAX_NAME));
  const input = parseCommand({ text, volume: status.volume, muted: status.muted, apps: names(apps), folders: names(folders), buttons: [] });
  if (!input) throw new Error("no usable value");
  const made = toCommand(await run(PC_COMMAND, input, signal), input);
  if (!made) throw new Error("no usable value");
  if (!made.steps.length) return { reason: made.reason };

  const steps = made.steps.map(({ type, value }) => {
    if (type === "launch" || type === "folder") {
      const item = (type === "launch" ? apps : folders)[value - 1];
      return { label: `${item.name.slice(0, MAX_NAME)} 열기`, action: { type, app: item.id } };
    }
    if (type === "volume_set") return { label: `볼륨 ${value}%`, action: { type, value } };
    if (type === "seek") return { label: `${Math.abs(value)}초 ${value < 0 ? "뒤로" : "앞으로"}`, action: { type, value } };
    return { label: LABELS[type], action: { type } };
  });
  const actions = steps.map((s) => s.action);
  const body = actions.length === 1 ? actions[0] : { type: "macro", steps: actions };
  return {
    summary: steps.map((s) => s.label).join(" → "),
    needsConfirm: actions.some((x) => ASK_FIRST.includes(x.type)),
    // 보내기 시작하면 앱이 끊겨도 멈추지 않는다.
    send: () => callPc(pc, "/action", { body, timeoutMs: ACTION_TIMEOUT_MS, fetchFn }),
  };
}
