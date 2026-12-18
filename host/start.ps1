# M1-1: 방 서버(next start)를 띄우고 Tailscale Funnel 로 공개한다. 로그온 작업이 이 스크립트를 부른다.
param(
  [string]$RoomDir = "C:\dev\nwat-room",
  [int]$Port = 3100
)
$ErrorActionPreference = "Stop"
$LogDir = Join-Path $PSScriptRoot "logs"
New-Item -ItemType Directory -Force $LogDir | Out-Null
$Log = Join-Path $LogDir "room.log"

# 이미 떠 있으면 그대로 둔다 (중복 실행 방지)
$busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($busy) {
  Write-Host "포트 $Port 이 이미 쓰이고 있어요 (PID $(($busy | Select-Object -First 1).OwningProcess)). 방 서버는 새로 띄우지 않아요."
} else {
  $HostEnv = Join-Path $PSScriptRoot ".env.local"
  $RoomEnv = Join-Path $RoomDir ".env.local"
  # host\.env.local 을 고친 뒤 start 만 해도 새 키가 들어가게 맞춘다 (#3558: 서버 키만 바꾸고 start 했더니 옛 키로 뜸)
  if ((Test-Path $HostEnv) -and (Test-Path $RoomDir)) {
    $changed = -not (Test-Path $RoomEnv) -or ((Get-FileHash $HostEnv).Hash -ne (Get-FileHash $RoomEnv).Hash)
    if ($changed) {
      Copy-Item $HostEnv $RoomEnv -Force
      Write-Host "host\.env.local 을 방 앱으로 복사했어요. NEXT_PUBLIC_* 값을 바꿨다면 setup.ps1 로 다시 빌드해야 화면에 반영돼요."
    }
  }
  if (-not (Test-Path $RoomEnv)) {
    throw "$RoomEnv 이 없어요. host\.env.local 을 채우고 setup.ps1 을 먼저 실행해 주세요."
  }
  # /api/version 이 Vercel 처럼 커밋을 돌려주게 한다 (Agy 반영 확인용)
  $sha = git -C $RoomDir rev-parse HEAD
  if ($LASTEXITCODE -ne 0 -or -not $sha) { throw "$RoomDir 에서 git 커밋을 못 읽었어요. setup.ps1 을 먼저 실행해 주세요." }
  $env:VERCEL_GIT_COMMIT_SHA = "$sha".Trim()
  $env:PORT = "$Port"
  Start-Process -FilePath "cmd.exe" -WorkingDirectory $RoomDir -WindowStyle Hidden `
    -ArgumentList "/c", "npx next start -p $Port >> `"$Log`" 2>&1"
  # 떴는지 확인한다: 60초 안에 포트가 안 열리면 로그 끝을 보여 주고 멈춘다
  $up = $false
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 2
    if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { $up = $true; break }
  }
  if (-not $up) {
    if (Test-Path $Log) { Get-Content $Log -Tail 20 }
    throw "방 서버가 60초 안에 뜨지 않았어요. 로그: $Log"
  }
  Write-Host "방 서버 시작: http://localhost:$Port (로그 $Log)"
}

# Funnel: --bg 설정은 tailscaled 서비스에 저장돼 재부팅 뒤에도 유지된다. 이미 포트 프록시가 열려 있으면 건드리지 않는다 (일반 권한에서도 안전)
function Resolve-TailscaleExe {
  $cmd = Get-Command tailscale -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  $fallback = Join-Path $env:ProgramFiles "Tailscale\tailscale.exe"
  if (Test-Path $fallback) { return $fallback }
  throw "tailscale 실행 파일을 찾지 못했어요. PATH 또는 '$fallback' 을 확인해 주세요."
}

$ts = Resolve-TailscaleExe
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
  $statusOut = & $ts funnel status 2>&1
  $statusCode = $LASTEXITCODE
} finally {
  $ErrorActionPreference = $prevEap
}
$statusText = ($statusOut | Out-String)
$alreadyOpen = ($statusCode -eq 0) -and ($statusText -match "Funnel on") -and ($statusText -match "proxy\s+http://(127\.0\.0\.1|localhost):$Port(\b|$)")

if ($alreadyOpen) {
  Write-Host "Tailscale Funnel 이 이미 포트 $Port 로 열려 있어 설정을 유지해요."
} else {
  & $ts funnel --bg $Port
  if ($LASTEXITCODE -ne 0) {
    throw "tailscale funnel 실패. 관리자 PowerShell 에서 실행했는지, MagicDNS·HTTPS·funnel 정책을 켰는지 확인해 주세요 (M1-1 문서 3번)."
  }
}
& $ts funnel status
