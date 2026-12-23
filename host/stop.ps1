# 방 서버를 끈다. Funnel 설정은 남는다 (Funnel 까지 끄려면 tailscale funnel reset)
# 기존 Highest 작업으로 뜬 서버를 일반 권한으로 끄면 실패하므로, 최초 1회 관리자 PowerShell 에서 일반 권한 작업으로 전환한다
# 직접 끄면 자동 복구(watchdog.ps1)도 멈춘다. start.ps1 을 실행하면 다시 켜진다. reload.ps1 은 -KeepWatchdog 로 부른다
param([int]$Port = 3100, [switch]$KeepWatchdog)
$OffFile = Join-Path $PSScriptRoot "logs\watchdog.off"
if (-not $KeepWatchdog) {
  New-Item -ItemType Directory -Force (Split-Path -Parent $OffFile) | Out-Null
  Set-Content -Path $OffFile -Value (Get-Date -Format o) -Encoding ascii
}
$c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if (-not $c) { Write-Host "포트 $Port 에 떠 있는 방 서버가 없어요."; return }
# IPv4·IPv6 로 소켓이 둘 잡히면 같은 PID 가 두 번 나오니 중복을 뺀다
$pids = $c | Select-Object -ExpandProperty OwningProcess -Unique
try {
  Stop-Process -Id $pids -Force -ErrorAction Stop
} catch {
  # 끄지 못했으면 자동 복구를 멈춘 채로 두지 않는다
  if (-not $KeepWatchdog) { Remove-Item $OffFile -Force -ErrorAction SilentlyContinue }
  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
  $hint = if ($admin) { "" } else { " 관리자 PowerShell 에서 stop.ps1 → install-task.ps1 → start.ps1 을 한 번 실행해 일반 권한 작업으로 전환해 주세요." }
  Write-Error "방 서버를 끄지 못했어요 (PID $($pids -join ', ')): $($_.Exception.Message).$hint"
  exit 1
}
# 포트 해제와 래퍼(cmd/npx) 작업 폴더 핸들 해제를 잠깐 기다린다
$deadline = (Get-Date).AddSeconds(10)
while ((Get-Date) -lt $deadline) {
  if (-not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 250
}
Start-Sleep -Milliseconds 300
Write-Host "방 서버 종료 (PID $($pids -join ', '))"
