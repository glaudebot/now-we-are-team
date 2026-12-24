// 실패한 claude -p 출력에서 방에 알릴 원인을 고른다 (#3734).
// 출력 원문은 방에 올리지 않는다 (대화 내용·경로가 섞일 수 있음). 아는 원인만 정해진 문구로 바꾸고, 모르면 null

const LIMIT_RE =
  /hit your ([a-z0-9][a-z0-9 -]{0,30}?)\s*limit\b(?:[^\n]{0,3}?resets\s+([a-z0-9:, ]{1,30}?(?:\s*\([a-z_/+-]{1,40}\))?)\s*(?:\n|$))?/i;
const LIMIT_NAMES = { "5-hour": "5시간", session: "5시간", weekly: "주간" };
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "4:40am (Asia/Seoul)" → "04:40", "Dec 26, 3pm (Asia/Seoul)" → "12-26 15:00". 모르는 모양이면 그대로 */
export function formatReset(raw) {
  const text = String(raw ?? "").trim();
  const m = /^(?:([a-z]{3}) (\d{1,2}),? (?:at )?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm) \(Asia\/Seoul\)$/i.exec(text);
  const month = m?.[1] ? MONTHS.indexOf(m[1].toLowerCase()) + 1 : 0;
  if (!m || (m[1] && !month)) return text;
  const hour = (Number(m[3]) % 12) + (m[5].toLowerCase() === "pm" ? 12 : 0);
  const pad = (n) => String(n).padStart(2, "0");
  return `${month ? `${pad(month)}-${pad(m[2])} ` : ""}${pad(hour)}:${m[4] ?? "00"}`;
}

const CAUSES = [
  [/usage limit reached/i, "Claude 사용 한도를 다 썼어요. 한도가 풀린 뒤 다시 불러 주세요"],
  [
    /please run \/login|not logged in|invalid api key|oauth token (?:has )?(?:expired|been revoked)|authentication_error/i,
    "Claude 로그인이 풀렸어요. PC 에서 claude 를 열어 /login 해 주세요",
  ],
  [/overloaded_error|\b529\b[^\n]*overloaded|API Error: 529/i, "Claude 서버가 붐벼요. 잠시 뒤 다시 불러 주세요"],
  [/rate_limit_error|API Error: 429/i, "Claude 요청이 잠깐 몰렸어요. 잠시 뒤 다시 불러 주세요"],
  [/API Error: 5\d\d/i, "Claude 서버 오류예요. 잠시 뒤 다시 불러 주세요"],
  [/prompt is too long/i, "대화가 너무 길어 Claude 가 처리하지 못했어요. 일을 나눠 다시 불러 주세요"],
  [/issue with the selected model/i, "설정한 Claude 모델을 쓸 수 없어요. host\\.env.local 의 CLAUDE_MODEL 을 확인해 주세요"],
  [
    /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|unable to connect to api|API Error: Connection error/i,
    "Claude 서버에 연결하지 못했어요. PC 인터넷을 확인해 주세요",
  ],
];

/** claude 출력 끝부분 → 방에 알릴 원인 문구 (모르면 null) */
export function describeFailure(output) {
  // 오류는 맨 끝에 찍힌다. 앞쪽은 작업 내용일 수 있어 끝부분만 본다
  const tail = String(output ?? "").trim().slice(-600);
  const limit = LIMIT_RE.exec(tail);
  if (limit) {
    const kind = limit[1].trim().toLowerCase();
    const reset = limit[2] ? formatReset(limit[2]) : "";
    return `Claude ${LIMIT_NAMES[kind] ?? kind} 사용 한도를 다 썼어요. ${reset ? `${reset} 에 풀리니 그 뒤에` : "한도가 풀린 뒤"} 다시 불러 주세요`;
  }
  return CAUSES.find(([re]) => re.test(tail))?.[1] ?? null;
}
