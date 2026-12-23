// node --test host/watchdog.test.mjs  (Windows 전용: 임시 폴더에 복사해 가짜 start.ps1 로 돌린다. 실제 서버는 건드리지 않는다)
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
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
const listen = () => new Promise((r) => { const s = createServer(); s.listen(0, "127.0.0.1", () => r(s)); });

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
    run: () => ps(join(dir, "watchdog.ps1"), "-Port", String(roomPort), "-ConfirmSec", "0"),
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
