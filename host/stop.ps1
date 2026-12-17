# 방 서버를 끈다. Funnel 설정은 남는다 (Funnel 까지 끄려면 tailscale funnel reset)
# 로그온 작업(nwat-room)은 관리자 권한으로 띄우므로, 그 서버를 끄려면 관리자 PowerShell 에서 실행한다 (#3576)
param([int]$Port = 3100)
$c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if (-not $c) { Write-Host "포트 $Port 에 떠 있는 방 서버가 없어요."; return }
# IPv4·IPv6 로 소켓이 둘 잡히면 같은 PID 가 두 번 나오니 중복을 뺀다
$pids = $c | Select-Object -ExpandProperty OwningProcess -Unique
try {
  Stop-Process -Id $pids -Force -ErrorAction Stop
} catch {
  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
  $hint = if ($admin) { "" } else { " 관리자 PowerShell 에서 다시 실행해 주세요 (nwat-room 작업은 관리자 권한으로 떠요)." }
  Write-Error "방 서버를 끄지 못했어요 (PID $($pids -join ', ')): $($_.Exception.Message).$hint"
  exit 1
}
Write-Host "방 서버 종료 (PID $($pids -join ', '))"
