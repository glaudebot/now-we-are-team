# 방 서버를 끈다. Funnel 설정은 남는다 (Funnel 까지 끄려면 tailscale funnel reset)
param([int]$Port = 3100)
$c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($c) { Stop-Process -Id $c.OwningProcess -Force; Write-Host "방 서버 종료 (PID $($c.OwningProcess))" }
else { Write-Host "포트 $Port 에 떠 있는 방 서버가 없어요." }
