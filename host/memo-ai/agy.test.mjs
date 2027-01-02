import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  AGY_AGENT_DEF,
  AGY_AGENT_NAME,
  agyArgs,
  agyBin,
  agyEnv,
  agyModel,
  agyStreamInput,
  cleanupAgyRun,
  DEFAULT_AGY_MODEL,
  DENY_SETTINGS,
  ensureAgyWorkspace,
  parseAgyStream,
  prepareAgySchema,
  runAgy,
  validateAgyEnums,
} from "./agy.mjs";
import { ASK, ORGANIZE } from "./claude.mjs";
import { COMMAND } from "./command.mjs";
import { CHANGE, READ } from "./voice.mjs";

const MEMO = { title: "", body: "비밀이야기 치과 3시" };
const CONV_ID = "12345678-1234-4234-8234-1234567890ab";
const OTHER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function makeChild() {
  return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
}

test("agy 설정·인자·환경 변수·전용 무도구 에이전트: 도구 차단, 비밀값 제외, 메모 글은 stdin 으로만", () => {
  const args = agyArgs(ORGANIZE, { model: "gemini-4-neon-low", logFile: "C:\\tmp\\a.log" });
  assert.equal(args[args.indexOf("--model") + 1], "gemini-4-neon-low");
  assert.equal(args[args.indexOf("--agent") + 1], AGY_AGENT_NAME);
  assert.equal(args[args.indexOf("--log-file") + 1], "C:\\tmp\\a.log");
  assert.ok(args.includes("--disable-slash-commands"));
  assert.equal(args[args.indexOf("--input-format") + 1], "stream-json");
  assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
  assert.equal(args[args.indexOf("--json-schema") + 1], ORGANIZE.schema);
  assert.equal(args[args.indexOf("--settings") + 1], DENY_SETTINGS);
  assert.deepEqual(JSON.parse(DENY_SETTINGS), {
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
  assert.ok(!args.join(" ").includes("비밀이야기"));

  // 전용 무도구 에이전트 파일이 격리 폴더에 생성된다.
  const ws = mkdtempSync(join(tmpdir(), "memo-ai-ws-test-"));
  try {
    assert.equal(ensureAgyWorkspace(ws), ws);
    const agentFile = join(ws, ".agents", "agents", `${AGY_AGENT_NAME}.md`);
    assert.equal(readFileSync(agentFile, "utf8"), AGY_AGENT_DEF);
    assert.match(AGY_AGENT_DEF, /excludeDefaultComponents:\s*true/);
    assert.match(AGY_AGENT_DEF, /inheritCustomizations:\s*false/);
    assert.match(AGY_AGENT_DEF, /inheritMcp:\s*false/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }

  const payload = JSON.parse(agyStreamInput(ORGANIZE, MEMO));
  assert.equal(payload.event, "user");
  // 첫 줄은 항상 task.system 이므로 Agy 제목 요약에 메모 내용이 들어가지 않는다.
  assert.equal(payload.message.content.split("\n")[0], ORGANIZE.system.split("\n")[0]);
  assert.ok(payload.message.content.includes("비밀이야기"));

  assert.deepEqual(
    agyEnv({ Path: "p", LOCALAPPDATA: "la", CLAUDE_CODE_OAUTH_TOKEN: "secret", AGENT_KEY_CLAUDE: "k", GROQ_API_KEY: "g" }),
    { Path: "p", LOCALAPPDATA: "la" },
  );
  assert.equal(agyModel({}), DEFAULT_AGY_MODEL);
  assert.equal(agyModel({ MEMO_AI_AGY_MODEL: "gemini-4-carbon-low" }), "gemini-4-carbon-low");
  assert.equal(agyModel({ MEMO_AI_AGY_MODEL: "bad model; rm" }), DEFAULT_AGY_MODEL);
});

test("prepareAgySchema·validateAgyEnums: 실제 voice READ·CHANGE 스키마의 빈 문자열 enum 제거 및 사후 검증", () => {
  // 빈 문자열 enum 이 없는 스키마는 원문 그대로 유지
  for (const task of [ORGANIZE, ASK, COMMAND]) {
    const p = prepareAgySchema(task.schema);
    assert.equal(p.schema, task.schema);
    assert.deepEqual(p.removedEnums, []);
  }

  // 실제 READ·CHANGE 스키마에서는 repeat 의 enum 만 일반 문자열로 바꾸고 action·kind·op enum 은 유지
  for (const [name, task, keepEnumField] of [
    ["READ", READ, "action"],
    ["CHANGE", CHANGE, "op"],
  ]) {
    const p = prepareAgySchema(task.schema);
    const sanitized = JSON.parse(p.schema);
    assert.equal(sanitized.properties.repeat.type, "string", `${name} repeat type`);
    assert.equal(Object.hasOwn(sanitized.properties.repeat, "enum"), false, `${name} repeat enum removed`);
    assert.ok(Array.isArray(sanitized.properties[keepEnumField].enum), `${name} ${keepEnumField} enum kept`);
    assert.equal(p.removedEnums.length, 1);
    assert.equal(p.removedEnums[0].field, "repeat");
    assert.ok(p.removedEnums[0].values.includes(""));
    assert.ok(p.removedEnums[0].values.includes("WEEKLY"));

    // agyStreamInput 에 허용 값 안내가 들어간다
    const sent = JSON.parse(agyStreamInput(task, { text: "매주 회의" })).message.content;
    assert.ok(sent.includes("WEEKLY") && sent.includes("LUNAR_YEARLY"));

    // 사후 검증: 빈 문자열·유효 반복 값은 통과, 임의 문자열은 거부
    const baseVal = name === "READ" ? { action: "add", kind: "event" } : { op: "update" };
    assert.equal(validateAgyEnums({ ...baseVal, repeat: "" }, p.original), true);
    assert.equal(validateAgyEnums({ ...baseVal, repeat: "WEEKLY" }, p.original), true);
    assert.equal(validateAgyEnums({ ...baseVal, repeat: "매주" }, p.original), false);
    assert.equal(validateAgyEnums({ ...baseVal, repeat: "weekly" }, p.original), false);
  }
});

test("agyBin: 플랫폼별 설치 경로 탐색", () => {
  assert.equal(
    agyBin({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
      home: "C:\\Users\\me",
      exists: (p) => p.endsWith("agy\\bin\\agy.exe") || p.endsWith("agy/bin/agy.exe"),
    }),
    "C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe",
  );
  assert.equal(agyBin({ platform: "win32", env: {}, home: "C:\\Users\\me", exists: () => false }), null);
});

test("parseAgyStream: NDJSON 에서 마지막 result 이벤트를 꺼낸다", () => {
  const ndjson = [
    JSON.stringify({ event: "init", conversation_id: "c1" }),
    JSON.stringify({ event: "step_update", step_update: { text_delta: "안녕" } }),
    JSON.stringify({ event: "result", result: { status: "SUCCESS", structured_output: { title: "t", summary: "s", tags: [] } } }),
  ].join("\n");
  assert.deepEqual(parseAgyStream(ndjson), { status: "SUCCESS", structured_output: { title: "t", summary: "s", tags: [] } });
  assert.equal(parseAgyStream("not json"), null);
});

test("runAgy: READ·CHANGE 스키마 실행·enum 검증·한도·시간 초과 분류·성공/실패/취소 시 대화 정리", async () => {
  const cleanups = [];
  const ws = mkdtempSync(join(tmpdir(), "memo-ai-run-test-"));
  try {
    // 1) 성공: READ 스키마로 빈 enum 없이 전달되고 valid repeat 통과 + cleanup 호출
    const child = makeChild();
    let call;
    const spawnFn = (bin, args, options) => ((call = { bin, args, options }), child);
    const pending = runAgy(READ, { now: "2027-01-01 (금) 21:45", text: "비밀이야기 매주 월요일 회의" }, undefined, {
      bin: "agy",
      model: "gemini-4-neon-low",
      spawnFn,
      workspaceDir: ws,
      cleanupFn: async (info) => cleanups.push(info),
    });
    const sentSchema = JSON.parse(call.args[call.args.indexOf("--json-schema") + 1]);
    assert.equal(Object.hasOwn(sentSchema.properties.repeat, "enum"), false);
    assert.ok(call.args.includes("--log-file"));
    assert.equal(call.options.cwd, ws);
    assert.ok(!call.args.join(" ").includes("비밀이야기"));

    const resultLine = JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        structured_output: {
          action: "add", kind: "event", title: "회의", date: "2027-01-04", endDate: "",
          time: "09:00", endTime: "", repeat: "WEEKLY", days: [], reason: "",
        },
      },
    });
    child.stdout.write(JSON.stringify({ event: "init", conversation_id: CONV_ID }) + "\n" + resultLine.slice(0, 20));
    child.stdout.write(resultLine.slice(20) + "\n");
    await new Promise((r) => setImmediate(r));
    child.emit("close", 0);

    const out = await pending;
    assert.equal(out.repeat, "WEEKLY");
    assert.equal(cleanups.length, 1);
    assert.equal(cleanups[0].conversationId, CONV_ID);
    assert.ok(cleanups[0].logFile);

    // 2) CHANGE 스키마에서 모델이 원래 enum 밖 값("매주")을 돌려주면 거절 + cleanup 호출
    const badEnumChild = makeChild();
    const badEnumPending = runAgy(CHANGE, { now: "2027-01-01 (금) 21:45", text: "회의 바꿔줘", kind: "event", items: [] }, undefined, {
      bin: "agy",
      spawnFn: () => badEnumChild,
      workspaceDir: ws,
      cleanupFn: async (info) => cleanups.push(info),
    });
    badEnumChild.stdout.write(
      JSON.stringify({ event: "init", conversation_id: CONV_ID }) + "\n" +
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          structured_output: {
            op: "update", n: 1, title: "", date: "", endDate: "", time: "", endTime: "",
            repeat: "매주", days: [], reason: "",
          },
        },
      }) + "\n",
    );
    await new Promise((r) => setImmediate(r));
    badEnumChild.emit("close", 0);
    await assert.rejects(badEnumPending, /violated schema enum/);
    assert.equal(cleanups.length, 2);

    // 3) 한도 오류: quota: true 분류, 원문 미포함 + cleanup 호출
    const quotaChild = makeChild();
    const quotaPending = runAgy(ORGANIZE, MEMO, undefined, {
      bin: "agy",
      spawnFn: () => quotaChild,
      workspaceDir: ws,
      cleanupFn: async (info) => cleanups.push(info),
    });
    quotaChild.stdout.write(JSON.stringify({ event: "init", conversation_id: CONV_ID }) + "\n");
    quotaChild.stderr.write("error: RESOURCE_EXHAUSTED 비밀이야기");
    await new Promise((r) => setImmediate(r));
    quotaChild.emit("close", 1);
    await assert.rejects(quotaPending, (err) => err.quota === true && err.message === "agy quota" && !err.message.includes("비밀이야기"));
    assert.equal(cleanups.length, 3);

    // 4) 시간 초과(code === null): timeout: true 분류 + cleanup 호출
    const timeoutChild = makeChild();
    const timeoutPending = runAgy(ORGANIZE, MEMO, undefined, {
      bin: "agy",
      spawnFn: () => timeoutChild,
      workspaceDir: ws,
      cleanupFn: async (info) => cleanups.push(info),
    });
    timeoutChild.stdout.write(JSON.stringify({ event: "init", conversation_id: CONV_ID }) + "\n");
    await new Promise((r) => setImmediate(r));
    timeoutChild.emit("close", null);
    await assert.rejects(timeoutPending, (err) => err.timeout === true && err.message === "agy exit timeout");
    assert.equal(cleanups.length, 4);

    // 5) 취소(AbortError → close): 즉시 aborted 반환하고 프로세스 종료 시 대화 정리
    const abortChild = makeChild();
    const ac = new AbortController();
    const abortPending = runAgy(ORGANIZE, MEMO, ac.signal, {
      bin: "agy",
      spawnFn: () => abortChild,
      workspaceDir: ws,
      cleanupFn: async (info) => cleanups.push(info),
    });
    abortChild.stdout.write(JSON.stringify({ event: "init", conversation_id: CONV_ID }) + "\n");
    await new Promise((r) => setImmediate(r));
    ac.abort();
    abortChild.emit("error", Object.assign(new Error("aborted"), { name: "AbortError" }));
    await assert.rejects(abortPending, /aborted/);
    abortChild.emit("close", null);
    await new Promise((r) => setImmediate(r));
    assert.equal(cleanups.length, 5);
    assert.equal(cleanups[4].conversationId, CONV_ID);

    // 6) 실행 파일이 없으면 바로 실패
    await assert.rejects(runAgy(ORGANIZE, MEMO, undefined, { bin: null }), /agy not found/);

    // 7) 이미지 입력은 spawn 하지 않고 바로 거절
    let spawned = false;
    await assert.rejects(
      runAgy(ORGANIZE, { text: "", image: { mediaType: "image/jpeg", data: "/9j/4AAQ" } }, undefined, {
        bin: "agy",
        spawnFn: () => {
          spawned = true;
          return makeChild();
        },
        workspaceDir: ws,
      }),
      /does not support image/,
    );
    assert.equal(spawned, false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("cleanupAgyRun: 임시 로그·conversations·brain·presence 에서 해당 대화만 지우고 다른 대화는 보존", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memo-ai-clean-test-"));
  const logFile = join(dir, "run.log");
  try {
    mkdirSync(join(dir, "conversations"), { recursive: true });
    mkdirSync(join(dir, "brain", CONV_ID, ".system_generated", "logs"), { recursive: true });
    mkdirSync(join(dir, "brain", OTHER_ID), { recursive: true });
    mkdirSync(join(dir, "presence"), { recursive: true });
    writeFileSync(logFile, "비밀이야기");
    writeFileSync(join(dir, "conversations", `${CONV_ID}.db`), "비밀이야기");
    writeFileSync(join(dir, "conversations", `${OTHER_ID}.db`), "다른대화");
    writeFileSync(join(dir, "brain", CONV_ID, ".system_generated", "logs", "transcript.jsonl"), "비밀이야기");
    writeFileSync(join(dir, "brain", OTHER_ID, "keep.txt"), "유지");
    writeFileSync(join(dir, "presence", `${CONV_ID}.lock`), "");

    const cleanCalls = [];
    const spawnFn = (bin, args) => {
      cleanCalls.push({ bin, args });
      const c = new EventEmitter();
      setImmediate(() => c.emit("close", 0));
      return c;
    };

    await cleanupAgyRun({ bin: "agy", conversationId: CONV_ID, logFile, dataDir: dir, spawnFn });

    assert.equal(cleanCalls.length, 1);
    assert.equal(cleanCalls[0].args[0], "--log-file");
    assert.deepEqual(cleanCalls[0].args.slice(2), ["conversations", "clean", "--yes", CONV_ID]);
    assert.equal(existsSync(logFile), false);
    assert.equal(existsSync(join(dir, "conversations", `${CONV_ID}.db`)), false);
    assert.equal(existsSync(join(dir, "brain", CONV_ID)), false);
    assert.equal(existsSync(join(dir, "presence", `${CONV_ID}.lock`)), false);
    // 다른 대화는 건드리지 않는다.
    assert.equal(existsSync(join(dir, "conversations", `${OTHER_ID}.db`)), true);
    assert.equal(existsSync(join(dir, "brain", OTHER_ID, "keep.txt")), true);

    // UUID 형식이 아닌 값은 무시한다.
    await cleanupAgyRun({ bin: "agy", conversationId: "../other", dataDir: dir, spawnFn });
    assert.equal(cleanCalls.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
