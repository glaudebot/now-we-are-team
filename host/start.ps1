# M1-1/M1-2: 방 서버(next start)를 띄우고 Tailscale Funnel 로 공개하며, 설정돼 있으면 디스패처(server.mjs)와 메모 AI 서버(memo-ai)도 함께 띄운다. 로그온 작업이 이 스크립트를 부른다.
param(
  [string]$RoomDir = "C:\dev\nwat-room",
  [int]$Port = 3100,
  [int]$DispatcherPort = 0,
  [switch]$SkipDispatcher,
  [switch]$SkipMemoAi
)
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$LogDir = Join-Path $PSScriptRoot "logs"
New-Item -ItemType Directory -Force $LogDir | Out-Null
$Log = Join-Path $LogDir "room.log"
# 직접 켜면 stop.ps1 이 멈춰 둔 자동 복구(watchdog.ps1)를 다시 켠다
Remove-Item (Join-Path $LogDir "watchdog.off") -Force -ErrorAction SilentlyContinue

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
  # 같은 Wi-Fi 에 열리지 않게 127.0.0.1 에만 연다. 공개 주소는 Funnel 이 127.0.0.1 로 넘긴다
  Start-Process -FilePath "cmd.exe" -WorkingDirectory $RoomDir -WindowStyle Hidden `
    -ArgumentList "/c", "npx next start -H 127.0.0.1 -p $Port >> `"$Log`" 2>&1"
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

function Read-HostEnv {
  param([string]$Path)
  $map = @{}
  if (-not (Test-Path $Path)) { return $map }
  foreach ($raw in (Get-Content $Path -Encoding UTF8)) {
    $line = $raw.Trim()
    if (-not $line -or $line.StartsWith("#")) { continue }
    $idx = $line.IndexOf("=")
    if ($idx -lt 1) { continue }
    $k = $line.Substring(0, $idx).Trim()
    $v = $line.Substring($idx + 1).Trim()
    if (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'"))) {
      if ($v.Length -ge 2) { $v = $v.Substring(1, $v.Length - 2) }
    }
    $map[$k] = $v
  }
  return $map
}

function Resolve-NodeExe {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  $fallback = Join-Path $env:ProgramFiles "nodejs\node.exe"
  if (Test-Path $fallback) { return $fallback }
  return $null
}

# M1-2 3단계: 디스패처(127.0.0.1) 자동 시작. 이미 떠 있거나 필수 설정이 없으면 방 서버 시작을 막지 않고 건너뛴다
if (-not $SkipDispatcher) {
  $HostEnvPath = Join-Path $PSScriptRoot ".env.local"
  $envMap = Read-HostEnv -Path $HostEnvPath
  $dispPort = $DispatcherPort
  if ($dispPort -le 0) {
    $parsedDisp = 0
    if ($envMap["DISPATCHER_PORT"] -and [int]::TryParse($envMap["DISPATCHER_PORT"], [ref]$parsedDisp) -and $parsedDisp -gt 0) {
      $dispPort = $parsedDisp
    } else {
      $dispPort = 3101
    }
  }

  $dispBusy = Get-NetTCPConnection -LocalPort $dispPort -State Listen -ErrorAction SilentlyContinue
  if ($dispBusy) {
    Write-Host "포트 $dispPort 이 이미 쓰이고 있어요 (PID $(($dispBusy | Select-Object -First 1).OwningProcess)). 디스패처는 새로 띄우지 않아요."
  } else {
    $DispatcherScript = Join-Path $PSScriptRoot "dispatcher\server.mjs"
    $ClaudeWorkdir = if ($envMap["CLAUDE_WORKDIR"]) { $envMap["CLAUDE_WORKDIR"] } else { "C:\dev\claude" }
    $hasSecret = $envMap["DISPATCHER_SECRET"] -and ($envMap["DISPATCHER_SECRET"].Length -ge 24)
    $hasAgentKey = $envMap["AGENT_KEY_CLAUDE"] -and ($envMap["AGENT_KEY_CLAUDE"].Length -ge 24)
    $nodeExe = Resolve-NodeExe

    if (-not (Test-Path $DispatcherScript)) {
      Write-Host "디스패처 스크립트($DispatcherScript)가 없어 자동 시작을 건너뛰어요."
    } elseif (-not $hasSecret -or -not $hasAgentKey) {
      Write-Host "host\.env.local 에 DISPATCHER_SECRET 또는 AGENT_KEY_CLAUDE(24자 이상)가 없어 디스패처 자동 시작을 건너뛰어요."
    } elseif (-not (Test-Path $ClaudeWorkdir)) {
      Write-Host "작업 폴더($ClaudeWorkdir)가 없어 디스패처 자동 시작을 건너뛰어요."
    } elseif (-not $nodeExe) {
      Write-Host "node 실행 파일을 찾지 못해 디스패처 자동 시작을 건너뛰어요."
    } else {
      $RepoRoot = Split-Path -Parent $PSScriptRoot
      $DispatcherLog = Join-Path $LogDir "dispatcher.log"
      $DispatcherOutLog = Join-Path $LogDir "dispatcher-startup-out.log"
      $DispatcherErrLog = Join-Path $LogDir "dispatcher-startup-err.log"
      # PS 5.1 에서 Start-Process -RedirectStandard* 는 UseShellExecute=false 로 동작해 부모 파이프 핸들을 상속하므로
      # reload.ps1(& ... 2>&1)·auto-reload.mjs(spawn close)가 자식 종료까지 멈춘다. cmd.exe /c 리다이렉션(UseShellExecute=true)으로 우회한다.
      $dispCmd = "`"$nodeExe`" `"$DispatcherScript`" > `"$DispatcherOutLog`" 2> `"$DispatcherErrLog`""
      Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "`"$dispCmd`"" -WorkingDirectory $RepoRoot -WindowStyle Hidden
      $dispUp = $false
      for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Seconds 1
        if (Get-NetTCPConnection -LocalPort $dispPort -State Listen -ErrorAction SilentlyContinue) { $dispUp = $true; break }
      }
      if (-not $dispUp) {
        if (Test-Path $DispatcherErrLog) { Get-Content $DispatcherErrLog -Tail 20 }
        if (Test-Path $DispatcherLog) { Get-Content $DispatcherLog -Tail 20 }
        throw "디스패처가 20초 안에 뜨지 않았어요. 로그: $DispatcherLog"
      }
      Write-Host "디스패처 시작: http://127.0.0.1:$dispPort (로그 $DispatcherLog)"
    }
  }
}

# not-a-memo 메모 AI (127.0.0.1:3103 → Tailscale Serve :8444). 상태가 없는 서버라 늘 껐다 켜서 새 코드를 쓴다. 실패해도 방 서버는 그대로 둔다
if (-not $SkipMemoAi) {
  $MemoAiPort = 3103
  $MemoAiScript = Join-Path $PSScriptRoot "memo-ai\server.mjs"
  $MemoAiOutLog = Join-Path $LogDir "memo-ai-startup-out.log"
  $MemoAiErrLog = Join-Path $LogDir "memo-ai-startup-err.log"
  $nodeExe = Resolve-NodeExe
  $listener = Get-NetTCPConnection -LocalPort $MemoAiPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  $blocked = $false
  if ($listener) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
    if ($proc -and $proc.CommandLine -match "memo-ai[\\/]server\.mjs") {
      Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 1
    } else {
      $blocked = $true
    }
  }
  if ($blocked) {
    Write-Warning "포트 $MemoAiPort 을 다른 프로그램이 쓰고 있어 메모 AI 서버를 띄우지 않아요."
  } elseif (-not $nodeExe) {
    Write-Warning "node 실행 파일을 찾지 못해 메모 AI 서버를 띄우지 않아요."
  } else {
    # PS 5.1 에서 Start-Process -RedirectStandard* 는 UseShellExecute=false 로 동작해 부모 파이프 핸들을 상속하므로
    # reload.ps1(& ... 2>&1)·auto-reload.mjs(spawn close)가 자식 종료까지 멈춘다. cmd.exe /c 리다이렉션(UseShellExecute=true)으로 우회한다.
    $memoCmd = "`"$nodeExe`" `"$MemoAiScript`" > `"$MemoAiOutLog`" 2> `"$MemoAiErrLog`""
    Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "`"$memoCmd`"" -WorkingDirectory (Split-Path -Parent $PSScriptRoot) -WindowStyle Hidden
    $memoUp = $false
    for ($i = 0; $i -lt 10; $i++) {
      Start-Sleep -Seconds 1
      if (Get-NetTCPConnection -LocalPort $MemoAiPort -State Listen -ErrorAction SilentlyContinue) { $memoUp = $true; break }
    }
    if (-not $memoUp) {
      Write-Warning "메모 AI 서버가 뜨지 않았어요. 로그: $MemoAiErrLog"
    } else {
      # serve 는 tailnet 안에서만 열린다. 8444 는 Funnel 이 쓸 수 없는 포트라 실수로 공개되지 않는다 (Funnel 은 443·8443·10000 만)
      & $ts serve --bg --https=8444 "http://127.0.0.1:$MemoAiPort" | Out-Null
      if ($LASTEXITCODE -ne 0) {
        Write-Warning "tailscale serve 실패. 관리자 PowerShell 에서 start.ps1 을 한 번 실행해 주세요."
      } else {
        Write-Host "메모 AI 서버 시작: 127.0.0.1:$MemoAiPort → Tailscale :8444 (tailnet 안에서만)"
      }
    }
  }
}
