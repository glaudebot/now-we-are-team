# 자동 복구: 방 서버·디스패처가 꺼져 있으면 start.ps1 로 꺼진 것만 켠다. 작업 스케줄러 nwat-watchdog 이 5분마다 부른다 (install-watchdog.ps1)
# - stop.ps1 로 직접 끈 동안(logs\watchdog.off)과 리로드 중(logs\reload.lock)에는 아무것도 하지 않는다
# - 포트가 열려 있는지만 본다 (떠 있지만 응답이 없는 상태는 다루지 않는다)
param(
  [string]$RoomDir = "C:\dev\nwat-room",
  [int]$Port = 3100,
  [int]$ConfirmSec = 15
)
$ErrorActionPreference = "Stop"
$LogDir = Join-Path $PSScriptRoot "logs"
New-Item -ItemType Directory -Force $LogDir | Out-Null
$OffFile = Join-Path $LogDir "watchdog.off"
$LockPath = Join-Path $LogDir "reload.lock"
. (Join-Path $PSScriptRoot "reload-lock.ps1")

function Write-WatchdogLog {
  param([string]$Message)
  $line = "$((Get-Date).ToString("yyyy-MM-ddTHH:mm:ssK")) $Message"
  Write-Host $line
  [System.IO.File]::AppendAllText((Join-Path $LogDir "watchdog.log"), "$line`r`n", [System.Text.UTF8Encoding]::new($false))
}

$DispPort = 3101
$EnvPath = Join-Path $PSScriptRoot ".env.local"
if (Test-Path $EnvPath) {
  foreach ($line in (Get-Content $EnvPath -Encoding UTF8)) {
    if ($line -match "^\s*DISPATCHER_PORT\s*=\s*[""']?(\d+)") { $DispPort = [int]$Matches[1] }
  }
}

function Get-DownServers {
  $down = @()
  if (-not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) { $down += "방 서버($Port)" }
  if (-not (Get-NetTCPConnection -LocalPort $DispPort -State Listen -ErrorAction SilentlyContinue)) { $down += "디스패처($DispPort)" }
  return $down
}

if ((Test-Path $OffFile) -or (@(Get-DownServers).Count -eq 0)) { exit 0 }
# 디스패처 자기 갱신·방 서버 교체처럼 잠깐 꺼진 것일 수 있어 한 번 더 확인한다
Start-Sleep -Seconds $ConfirmSec
if (-not (Enter-ReloadLock -Path $LockPath)) { exit 0 }
try {
  $down = @(Get-DownServers)
  if ((Test-Path $OffFile) -or ($down.Count -eq 0)) { exit 0 }
  Write-WatchdogLog "꺼져 있어 다시 켜요: $($down -join ', ')"
  # 메모 AI 는 start.ps1 이 늘 껐다 켜므로 건드리지 않는다
  $ErrorActionPreference = "Continue"
  $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "start.ps1") -RoomDir $RoomDir -Port $Port -SkipMemoAi 2>&1
  $still = @(Get-DownServers)
  if ($still.Count -eq 0) {
    Write-WatchdogLog "복구 완료"
    exit 0
  }
  $tail = ($output | Select-Object -Last 5 | ForEach-Object { "$_".Trim() }) -join " / "
  Write-WatchdogLog "복구 실패 (5분 뒤 다시 시도): $($still -join ', ') - $tail"
  exit 1
} finally {
  Remove-Item $LockPath -Force -ErrorAction SilentlyContinue
}
