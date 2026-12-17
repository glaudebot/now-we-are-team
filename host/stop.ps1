# 방 서버를 끈다. Funnel 설정은 남는다 (Funnel 까지 끄려면 tailscale funnel reset)
param([int]$Port = 3100)
$c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($c) {
  # IPv4·IPv6 로 소켓이 둘 잡히면 같은 PID 가 두 번 나오니 중복을 뺀다
  $pids = $c | Select-Object -ExpandProperty OwningProcess -Unique
  Stop-Process -Id $pids -Force
  Write-Host "방 서버 종료 (PID $($pids -join ', '))"
}
else { Write-Host "포트 $Port 에 떠 있는 방 서버가 없어요." }
