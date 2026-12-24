// node --test host/watchdog.test.mjs  (Windows 전용: 임시 폴더에 복사해 가짜 start.ps1 로 돌린다. 실제 서버는 건드리지 않는다)
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const skip = process.platform !== "win32";

const ps = (file, ...args) =>
  new Promise((r) => {
    execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file, ...args], { windowsHide: true }, (err, stdout, stderr) =>
      r({ code: err ? err.code : 0, out: stdout + stderr }),
    );
  });
/** 오류 상태(401)도 살아 있는 것으로 봐야 하므로 401 로 답한다 */
const listen = () => new Promise((r) => { const s = createServer((_q, res) => { res.statusCode = 401; res.end(); }); s.listen(0, "127.0.0.1", () => r(s)); });

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "nwat-watchdog-"));
  mkdirSync(join(dir, "logs"));
  for (const f of ["watchdog.ps1", "reload-lock.ps1", "stop.ps1"]) copyFileSync(join(HERE, f), join(dir, f));
  writeFileSync(join(dir, "start.ps1"), 'param($RoomDir, $Port, [switch]$SkipMemoAi)\nAdd-Content (Join-Path $PSScriptRoot "called.txt") "$Port $SkipMemoAi"\n');
  const room = await listen();
  const disp = await listen();
  const roomPort = room.address().port;
  writeFileSync(join(dir, ".env.local"), `DISPATCHER_PORT=${disp.address().port}\n`);
  t.after(() => {
    room.close();
    disp.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    room,
    roomPort,
    lock: join(dir, "logs", "reload.lock"),
    run: () => ps(join(dir, "watchdog.ps1"), "-Port", String(roomPort), "-ConfirmSec", "0", "-ProbeTimeoutSec", "2"),
    calls: () => (existsSync(join(dir, "called.txt")) ? readFileSync(join(dir, "called.txt"), "utf8").trim().split(/\r?\n/) : []),
  };
}

test("watchdog: 다 떠 있으면 아무것도 안 하고, 꺼지면 메모 AI 를 빼고 켠다", { skip }, async (t) => {
  const s = await setup(t);
  assert.equal((await s.run()).code, 0);
  assert.deepEqual(s.calls(), []);

  await new Promise((r) => s.room.close(r));
  // 끝난 프로세스가 남긴 락은 치우고 진행한다
  writeFileSync(s.lock, "999999");
  assert.equal((await s.run()).code, 1); // 가짜 start 라 여전히 꺼져 있음
  assert.deepEqual(s.calls(), [`${s.roomPort} True`]);
  assert.equal(existsSync(s.lock), false);
  assert.match(readFileSync(join(s.dir, "logs", "watchdog.log"), "utf8"), /방 서버\(\d+\)[\s\S]*복구 실패/);
});

test("watchdog: 리로드 중이거나 직접 끈 동안에는 켜지 않는다", { skip }, async (t) => {
  const s = await setup(t);
  await new Promise((r) => s.room.close(r));

  const holder = spawn("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep 60"], { windowsHide: true });
  t.after(() => holder.kill());
  writeFileSync(s.lock, String(holder.pid));
  await s.run();
  assert.deepEqual(s.calls(), []);
  assert.equal(existsSync(s.lock), true);
  rmSync(s.lock);

  const off = join(s.dir, "logs", "watchdog.off");
  await ps(join(s.dir, "stop.ps1"), "-Port", String(s.roomPort), "-KeepWatchdog");
  assert.equal(existsSync(off), false);
  await ps(join(s.dir, "stop.ps1"), "-Port", String(s.roomPort));
  assert.equal(existsSync(off), true);
  await s.run();
  assert.deepEqual(s.calls(), []);
});

/** 접속은 받지만 답하지 않는 서버를 따로 띄운다. 파일 경로가 watchdog 이 아는 이름이어야 끈다 */
async function spawnHung(t, dir, ...path) {
  const file = join(dir, ...path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'require("net").createServer(() => {}).listen(0, "127.0.0.1", function () { console.log(this.address().port); });');
  const child = spawn(process.execPath, [file], { windowsHide: true });
  t.after(() => child.kill());
  const port = await new Promise((r) => child.stdout.once("data", (d) => r(Number(d))));
  return { child, port, exited: new Promise((r) => child.once("exit", () => r(true))) };
}

test("watchdog: 떠 있지만 응답이 없는 방 서버는 끄고 다시 켠다", { skip }, async (t) => {
  const s = await setup(t);
  const hung = await spawnHung(t, s.dir, "next", "dist", "server.cjs");
  await ps(join(s.dir, "watchdog.ps1"), "-Port", String(hung.port), "-ConfirmSec", "0", "-ProbeTimeoutSec", "1");
  assert.equal(await hung.exited, true);
  assert.deepEqual(s.calls(), [`${hung.port} True`]);
  assert.match(readFileSync(join(s.dir, "logs", "watchdog.log"), "utf8"), /방 서버\(\d+\) 응답 없음/);
});

test("watchdog: 포트를 다른 프로그램이 쓰고 있으면 끄지 않는다", { skip }, async (t) => {
  const s = await setup(t);
  const other = await spawnHung(t, s.dir, "other.cjs");
  await ps(join(s.dir, "watchdog.ps1"), "-Port", String(other.port), "-ConfirmSec", "0", "-ProbeTimeoutSec", "1");
  assert.equal(other.child.exitCode, null);
  assert.match(readFileSync(join(s.dir, "logs", "watchdog.log"), "utf8"), /다른 프로그램이 쓰고 있어/);
});
