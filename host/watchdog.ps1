# 자동 복구: 방 서버·디스패처가 꺼져 있거나 응답이 없으면 start.ps1 로 그것만 다시 켠다. 작업 스케줄러 nwat-watchdog 이 5분마다 부른다 (install-watchdog.ps1)
# - stop.ps1 로 직접 끈 동안(logs\watchdog.off)과 리로드 중(logs\reload.lock)에는 아무것도 하지 않는다
# - 포트가 열려 있어도 HTTP 응답이 없으면 멈춘 것으로 본다. PC 가 잠깐 바쁜 것일 수 있어 세 번 이어서 응답이 없을 때만 끄고 다시 켠다
# - 오류 응답(401·500 등)도 응답으로 친다 (다시 켜도 낫지 않는 상태로 5분마다 재시작하지 않게)
param(
  [string]$RoomDir = "C:\dev\nwat-room",
  [int]$Port = 3100,
  [int]$ConfirmSec = 15,
  [int]$ProbeTimeoutSec = 10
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

function Test-HttpAlive {
  param([string]$Url)
  $req = [System.Net.WebRequest]::Create($Url)
  $req.Proxy = $null
  $req.KeepAlive = $false
  $req.AllowAutoRedirect = $false
  $req.Timeout = $ProbeTimeoutSec * 1000
  try {
    $req.GetResponse().Close()
    return $true
  } catch {
    # PowerShell 이 WebException 을 한 겹 싸서 던진다. 오류 상태 코드로라도 답했으면 살아 있는 것
    $webError = $_.Exception
    while ($webError -and $webError -isnot [System.Net.WebException]) { $webError = $webError.InnerException }
    if (-not $webError -or -not $webError.Response) { return $false }
    $webError.Response.Close()
    return $true
  }
}

$Servers = @(
  @{ Name = "방 서버($Port)"; Port = $Port; Url = "http://127.0.0.1:$Port/api/version"; Match = "next[\\/]dist[\\/]" },
  @{ Name = "디스패처($DispPort)"; Port = $DispPort; Url = "http://127.0.0.1:$DispPort/health"; Match = "dispatcher[\\/]server\.mjs" }
)

function Get-Listener {
  param([int]$LocalPort)
  Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
}

function Get-DownServers {
  foreach ($s in $Servers) {
    if (-not (Get-Listener $s.Port)) {
      @{ Server = $s; Hung = $false; Label = "$($s.Name) 꺼짐" }
    } elseif (-not (Test-HttpAlive -Url $s.Url)) {
      @{ Server = $s; Hung = $true; Label = "$($s.Name) 응답 없음" }
    }
  }
}

# 응답이 없는 서버를 끈다. 포트를 다른 프로그램이 쓰고 있으면 건드리지 않는다. 디스패처가 돌리던 claude 는 남겨 둔다
function Stop-HungServer {
  param($Server)
  $listener = Get-Listener $Server.Port
  if (-not $listener) { return }
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
  if (-not $proc -or $proc.CommandLine -notmatch $Server.Match) {
    Write-WatchdogLog "$($Server.Name) 포트를 다른 프로그램이 쓰고 있어 끄지 않아요 (PID $($listener.OwningProcess))"
    return
  }
  try {
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop
  } catch {
    Write-WatchdogLog "$($Server.Name) 를 끄지 못했어요 (PID $($proc.ProcessId)): $($_.Exception.Message)"
    return
  }
  for ($i = 0; $i -lt 40 -and (Get-Listener $Server.Port); $i++) { Start-Sleep -Milliseconds 250 }
}

if (Test-Path $OffFile) { exit 0 }
$first = @(Get-DownServers)
if ($first.Count -eq 0) { exit 0 }
# 디스패처 자기 갱신·방 서버 교체처럼 잠깐 꺼진 것일 수 있어 한 번 더 확인한다
Start-Sleep -Seconds $ConfirmSec
$second = @(Get-DownServers)
if ($second.Count -eq 0) { exit 0 }
# 두 번 다 응답이 없던 서버만 끌 수 있다. 끄기 전에 락을 잡고 세 번째로 확인한다
$firstHung = @($first | Where-Object { $_.Hung } | ForEach-Object { $_.Server.Port })
$hungPorts = @($second | Where-Object { $_.Hung -and ($firstHung -contains $_.Server.Port) } | ForEach-Object { $_.Server.Port })
if ($hungPorts.Count -gt 0) { Start-Sleep -Seconds $ConfirmSec }
if (-not (Enter-ReloadLock -Path $LockPath)) { exit 0 }
try {
  $down = @(Get-DownServers | Where-Object { -not $_.Hung -or ($hungPorts -contains $_.Server.Port) })
  if ((Test-Path $OffFile) -or ($down.Count -eq 0)) { exit 0 }
  Write-WatchdogLog "다시 켜요: $(@($down | ForEach-Object { $_.Label }) -join ', ')"
  foreach ($d in $down) { if ($d.Hung) { Stop-HungServer -Server $d.Server } }
  # 메모 AI 는 start.ps1 이 늘 껐다 켜므로 건드리지 않는다
  $ErrorActionPreference = "Continue"
  $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "start.ps1") -RoomDir $RoomDir -Port $Port -SkipMemoAi 2>&1
  $still = @(Get-DownServers)
  if ($still.Count -eq 0) {
    Write-WatchdogLog "복구 완료"
    exit 0
  }
  $tail = ($output | Select-Object -Last 5 | ForEach-Object { "$_".Trim() }) -join " / "
  Write-WatchdogLog "복구 실패 (5분 뒤 다시 시도): $(@($still | ForEach-Object { $_.Label }) -join ', ') - $tail"
  exit 1
} finally {
  Remove-Item $LockPath -Force -ErrorAction SilentlyContinue
}
