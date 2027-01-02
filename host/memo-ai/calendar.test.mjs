import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CALENDAR_COMMAND,
  CALENDAR_PARSE,
  calendarCommandPrompt,
  calendarParsePrompt,
  MAX_COMMAND_EVENTS,
  MAX_COMMAND_TEXT,
  MAX_PARSE_IMAGE,
  MAX_PARSE_TEXT,
  parseCalendarCommand,
  parseCalendarParse,
  toCalendarParseResponse,
  toCommandEvents,
  toCommandResult,
  toEventDraft,
} from "./calendar.mjs";
import { HttpError } from "./request.mjs";

const JPEG = { mediaType: "image/jpeg", data: "/9j/4AAQ" };
const BASE = { found: true, title: "치과", start: "2027-01-01", end: "2027-01-01", startTime: "19:30", endTime: "", note: "" };

test("parseCalendarParse: 글·이미지 조합과 크기·형식 오류를 구분한다", () => {
  assert.deepEqual(parseCalendarParse({ text: "  내일 3시 치과  " }), { text: "내일 3시 치과" });
  assert.deepEqual(parseCalendarParse({ text: "", image: JPEG }), { text: "", image: JPEG });
  assert.deepEqual(parseCalendarParse({ text: "설명", image: JPEG }), { text: "설명", image: JPEG });

  assert.equal(parseCalendarParse(null), null);
  assert.equal(parseCalendarParse({}), null);
  assert.equal(parseCalendarParse({ text: "   " }), null);
  assert.equal(parseCalendarParse({ text: 123 }), null);
  assert.equal(parseCalendarParse({ image: { mediaType: "image/gif", data: "R0lGODlh" } }), null);

  assert.throws(
    () => parseCalendarParse({ text: "가".repeat(MAX_PARSE_TEXT + 1) }),
    (e) => e instanceof HttpError && e.status === 413,
  );
  assert.throws(
    () => parseCalendarParse({ image: { mediaType: "image/jpeg", data: `/9j/${"A".repeat(MAX_PARSE_IMAGE)}` } }),
    (e) => e instanceof HttpError && e.status === 413,
  );
});

test("toEventDraft / toCalendarParseResponse: 날짜·시각 보정과 오류 응답을 구분한다", () => {
  assert.deepEqual(toEventDraft(BASE), {
    title: "치과",
    start: "2027-01-01",
    end: "2027-01-01",
    startTime: "19:30",
    endTime: "20:30",
    note: "",
  });
  assert.deepEqual(toEventDraft({ ...BASE, startTime: "23:30", endTime: "" }), {
    title: "치과",
    start: "2027-01-01",
    end: "2027-01-01",
    startTime: "23:30",
    endTime: "23:59",
    note: "",
  });
  assert.deepEqual(toEventDraft({ ...BASE, startTime: "", endTime: "10:00", end: "2026-12-01" }), {
    title: "치과",
    start: "2027-01-01",
    end: "2027-01-01",
    startTime: null,
    endTime: null,
    note: "",
  });
  assert.deepEqual(toEventDraft({ ...BASE, startTime: "15:00", endTime: "14:00" }), {
    title: "치과",
    start: "2027-01-01",
    end: "2027-01-01",
    startTime: "15:00",
    endTime: "15:00",
    note: "",
  });

  assert.equal(toEventDraft({ ...BASE, found: false }), null);
  assert.equal(toEventDraft({ ...BASE, start: "2027-02-30" }), null);
  assert.equal(toEventDraft({ ...BASE, title: "  " }), null);
  assert.deepEqual(toCalendarParseResponse({ ...BASE, found: false }), { event: null });
  assert.equal(toCalendarParseResponse(null), null);
  assert.equal(toCalendarParseResponse({ title: "누락" }), null);
});

test("parseCalendarCommand / toCommandResult: 순번·요일 부여와 변경 필터링", () => {
  const ev = { title: "치과", start: "2026-12-28", end: "2026-12-28", startTime: "19:00", endTime: "20:00", repeat: "NONE" };
  const parsed = parseCalendarCommand({ text: "  치과 옮겨줘  ", events: [ev] });
  assert.equal(parsed.request, "치과 옮겨줘");
  assert.deepEqual(parsed.events, [{ ref: 0, ...ev, weekday: "월" }]);

  assert.equal(parseCalendarCommand({ text: "  ", events: [ev] }), null);
  assert.equal(parseCalendarCommand({ text: "삭제", events: [] }), null);
  assert.equal(parseCalendarCommand({ text: "삭제", events: Array(MAX_COMMAND_EVENTS + 1).fill(ev) }), null);
  assert.equal(toCommandEvents([{ title: "x", start: "2026-02-30", end: "2026-02-30" }]), null);
  assert.throws(
    () => parseCalendarCommand({ text: "가".repeat(MAX_COMMAND_TEXT + 1), events: [ev] }),
    (e) => e instanceof HttpError && e.status === 413,
  );

  const change = { ref: 0, delete: false, title: "치과", start: "2026-12-29", end: "2026-12-29", startTime: "19:00", endTime: "20:00" };
  const filtered = toCommandResult(
    {
      changes: [change, { ...change, delete: true }, { ...change, ref: 7 }, { ...change, ref: 1, start: "내일" }],
      message: " ",
    },
    [ev, ev],
  );
  assert.deepEqual(filtered, { changes: [change], message: "" });

  const same = { ...change, start: "2026-12-28", end: "2026-12-28" };
  assert.deepEqual(toCommandResult({ changes: [same], message: "" }, [ev]).changes, []);
  assert.deepEqual(toCommandResult({ changes: [{ ...change, delete: true }], message: "" }, [ev]).changes[0], {
    ref: 0,
    delete: true,
    title: "치과",
    start: "2026-12-28",
    end: "2026-12-28",
    startTime: "19:00",
    endTime: "20:00",
  });
  assert.equal(toCommandResult(null, [ev]), null);
  assert.equal(toCommandResult({ message: "형식 오류" }, [ev]), null);
});

test("프롬프트 KST 날짜와 에이전트 지원 정책", () => {
  const fixed = new Date("2026-12-21T16:00:00Z"); // KST 2026-12-22
  assert.ok(calendarParsePrompt(fixed).includes("2026. 12. 22."));
  assert.ok(calendarCommandPrompt(fixed).includes("2026. 12. 22."));
  assert.equal(CALENDAR_PARSE.supportsAgy({ text: "내일 회의" }), true);
  assert.equal(CALENDAR_PARSE.supportsAgy({ text: "", image: JPEG }), false);
  assert.equal(CALENDAR_COMMAND.supportsAgy, true);
});
