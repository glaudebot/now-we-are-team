# M1-1: 무중단(최소 중단) 방 서버 리로드 스크립트
# -Phase Prepare : 옆 폴더(nwat-room-next)에 최신 main 을 받아 조건부 npm ci + npm run build (실패해도 현재 서버 유지)
# -Phase Swap    : stop.ps1 → 폴더 교체(실패 시 자동 롤백) → start.ps1 → /api/version 커밋 일치 확인
# -Phase All     : Prepare → (최신이면 종료) → 디스패처 idle 대기 → Swap
param(
  [string]$RoomDir = "C:\dev\nwat-room",
  [string]$NextDir = "",
  [string]$PrevDir = "",
  [string]$Branch = "main",
  [int]$Port = 3100,
  [ValidateSet("All", "Prepare", "Swap")][string]$Phase = "All",
  [int]$DispatcherPort = 0,
  [int]$IdleTimeoutSec = 1800,
  [switch]$Force,
  [switch]$ForceCi,
  [switch]$Elevate
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

if (-not $NextDir) { $NextDir = "$RoomDir-next" }
if (-not $PrevDir) { $PrevDir = "$RoomDir-prev" }

if ($Elevate) {
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin) {
    $argList = @(
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$PSCommandPath`"",
      "-RoomDir", "`"$RoomDir`"",
      "-NextDir", "`"$NextDir`"",
      "-PrevDir", "`"$PrevDir`"",
      "-Branch", "`"$Branch`"",
      "-Port", "$Port",
      "-Phase", "$Phase",
      "-DispatcherPort", "$DispatcherPort",
      "-IdleTimeoutSec", "$IdleTimeoutSec"
    )
    if ($Force) { $argList += "-Force" }
    if ($ForceCi) { $argList += "-ForceCi" }
    $proc = Start-Process -FilePath "powershell.exe" -ArgumentList ($argList -join " ") -Verb RunAs -Wait -PassThru
    exit $proc.ExitCode
  }
}

$LogDir = Join-Path $PSScriptRoot "logs"
New-Item -ItemType Directory -Force $LogDir | Out-Null
$LogFile = Join-Path $LogDir "reload.log"
$LockPath = Join-Path $LogDir "reload.lock"
$Utf8NoBom = [System.Text.UTF8Encoding]::new($false)

function Write-ReloadLog {
  param([string]$Message)
  $ts = (Get-Date).ToString("yyyy-MM-ddTHH:mm:ssK")
  $line = "$ts $Message"
  Write-Host $line
  [System.IO.File]::AppendAllText($LogFile, "$line`r`n", $Utf8NoBom)
}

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

function Invoke-Native {
  param(
    [string]$FilePath,
    [string[]]$Arguments = @(),
    [string]$WorkingDirectory = ""
  )
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  $pushed = $false
  try {
    if ($WorkingDirectory) {
      Push-Location $WorkingDirectory
      $pushed = $true
    }
    $output = & $FilePath @Arguments 2>&1
    $code = $LASTEXITCODE
  } finally {
    if ($pushed) { Pop-Location }
    $ErrorActionPreference = $prevEap
  }
  $text = ($output | ForEach-Object { "$_" }) -join "`n"
  return @{ Code = $code; Output = $text }
}

function Move-DirWithRetry {
  param(
    [string]$Source,
    [string]$Destination,
    [int]$MaxAttempts = 15,
    [int]$DelayMs = 500
  )
  $lastErr = $null
  for ($i = 1; $i -le $MaxAttempts; $i++) {
    try {
      Move-Item -Path $Source -Destination $Destination -Force -ErrorAction Stop
      return
    } catch {
      $lastErr = $_
      if ($i -lt $MaxAttempts) { Start-Sleep -Milliseconds $DelayMs }
    }
  }
  throw "폴더 이동 실패 ($Source -> $Destination): $($lastErr.Exception.Message)"
}

function Acquire-ReloadLock {
  for ($attempt = 1; $attempt -le 2; $attempt++) {
    try {
      $fs = [System.IO.File]::Open($LockPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      $bytes = $Utf8NoBom.GetBytes("$PID")
      $fs.Write($bytes, 0, $bytes.Length)
      $fs.Close()
      return $true
    } catch [System.IO.IOException] {
      $existingPid = 0
      if (Test-Path $LockPath) {
        $rawPid = (Get-Content $LockPath -Raw -ErrorAction SilentlyContinue)
        if ($rawPid) { [void][int]::TryParse($rawPid.Trim(), [ref]$existingPid) }
      }
      $alive = ($existingPid -gt 0) -and ($null -ne (Get-Process -Id $existingPid -ErrorAction SilentlyContinue))
      if ($alive) {
        Write-ReloadLog "이미 다른 리로드가 실행 중이에요 (PID $existingPid)."
        return $false
      }
      Remove-Item $LockPath -Force -ErrorAction SilentlyContinue
    }
  }
  Write-ReloadLog "리로드 락을 잡지 못했어요 ($LockPath)."
  return $false
}

function Invoke-PreparePhase {
  $envFile = Join-Path $PSScriptRoot ".env.local"
  if (-not (Test-Path $envFile)) { throw "host\.env.local 이 없어요. .env.example 을 복사해 값을 채워 주세요." }
  if (-not (Test-Path (Join-Path $RoomDir ".git"))) {
    throw "$RoomDir 에 방 앱 git 저장소가 없어요. setup.ps1 을 먼저 실행해 주세요."
  }

  $curRes = Invoke-Native -FilePath "git" -Arguments @("-C", $RoomDir, "rev-parse", "HEAD")
  if ($curRes.Code -ne 0) { throw "현재 방 앱 커밋을 읽지 못했어요: $($curRes.Output)" }
  $currentSha = $curRes.Output.Trim()

  $remRes = Invoke-Native -FilePath "git" -Arguments @("-C", $RoomDir, "ls-remote", "origin", "refs/heads/$Branch")
  if ($remRes.Code -ne 0) { throw "원격 커밋 조회(git ls-remote) 실패: $($remRes.Output)" }
  $remoteMatch = [regex]::Match($remRes.Output, "(?i)\b([0-9a-f]{40})\b")
  if (-not $remoteMatch.Success) { throw "원격 브랜치 origin/$Branch 커밋을 찾지 못했어요." }
  $remoteSha = $remoteMatch.Groups[1].Value.ToLowerInvariant()

  if (-not $Force -and ($remoteSha -eq $currentSha.ToLowerInvariant())) {
    Write-ReloadLog "최신 커밋($($currentSha.Substring(0,7)))이라 리로드를 건너뛰어요."
    return $false
  }

  if ((Test-Path $NextDir) -and -not (Test-Path (Join-Path $NextDir ".git"))) {
    Write-ReloadLog "비정상 대기 폴더를 정리해요: $NextDir"
    Remove-Item $NextDir -Recurse -Force
  }
  if (-not (Test-Path $NextDir) -and (Test-Path (Join-Path $PrevDir ".git"))) {
    Write-ReloadLog "이전 폴더를 다음 빌드 폴더로 재사용해요: $PrevDir -> $NextDir"
    Move-DirWithRetry -Source $PrevDir -Destination $NextDir
  }
  if (-not (Test-Path $NextDir)) {
    $urlRes = Invoke-Native -FilePath "git" -Arguments @("-C", $RoomDir, "remote", "get-url", "origin")
    $repoUrl = if ($urlRes.Code -eq 0 -and $urlRes.Output.Trim()) { $urlRes.Output.Trim() } else { "https://github.com/glaudebot/we-are-not-a-team" }
    Write-ReloadLog "대기 폴더가 없어 새로 클론해요: $NextDir"
    $cloneRes = Invoke-Native -FilePath "git" -Arguments @("clone", "--branch", $Branch, $repoUrl, $NextDir)
    if ($cloneRes.Code -ne 0) { throw "git clone 실패: $($cloneRes.Output)" }
  }

  Write-ReloadLog "대기 폴더($NextDir)에 origin/$Branch ($($remoteSha.Substring(0,7))) 받는 중..."
  $fetchRes = Invoke-Native -FilePath "git" -Arguments @("-C", $NextDir, "fetch", "origin", $Branch)
  if ($fetchRes.Code -ne 0) { throw "git fetch 실패: $($fetchRes.Output)" }
  $coRes = Invoke-Native -FilePath "git" -Arguments @("-C", $NextDir, "checkout", "-B", $Branch, "origin/$Branch")
  if ($coRes.Code -ne 0) { throw "git checkout 실패: $($coRes.Output)" }
  $resetRes = Invoke-Native -FilePath "git" -Arguments @("-C", $NextDir, "reset", "--hard", "origin/$Branch")
  if ($resetRes.Code -ne 0) { throw "git reset 실패: $($resetRes.Output)" }

  $builtRes = Invoke-Native -FilePath "git" -Arguments @("-C", $NextDir, "rev-parse", "HEAD")
  if ($builtRes.Code -ne 0) { throw "대기 폴더 커밋 확인 실패: $($builtRes.Output)" }
  $builtSha = $builtRes.Output.Trim()

  Copy-Item $envFile (Join-Path $NextDir ".env.local") -Force

  $lockFile = Join-Path $NextDir "package-lock.json"
  $nodeModulesDir = Join-Path $NextDir "node_modules"
  $hashFile = Join-Path $nodeModulesDir ".nwat-lock-hash"
  $lockHash = if (Test-Path $lockFile) { (Get-FileHash $lockFile -Algorithm SHA256).Hash } else { "" }
  $savedHash = if (Test-Path $hashFile) { (Get-Content $hashFile -Raw).Trim() } else { "" }

  if (-not $ForceCi -and (Test-Path $nodeModulesDir) -and $lockHash -and ($savedHash -eq $lockHash)) {
    Write-ReloadLog "package-lock.json 변경이 없어 npm ci 를 건너뛰어요."
  } else {
    Write-ReloadLog "npm ci 실행 중 ($NextDir)..."
    $ciRes = Invoke-Native -FilePath "cmd.exe" -Arguments @("/c", "npm ci") -WorkingDirectory $NextDir
    if ($ciRes.Code -ne 0) { throw "npm ci 실패: $($ciRes.Output)" }
    if ($lockHash -and (Test-Path $nodeModulesDir)) {
      [System.IO.File]::WriteAllText($hashFile, $lockHash, $Utf8NoBom)
    }
  }

  $staleNext = Join-Path $NextDir ".next"
  if (Test-Path $staleNext) { Remove-Item $staleNext -Recurse -Force }

  Write-ReloadLog "npm run build 실행 중 ($NextDir)..."
  $buildRes = Invoke-Native -FilePath "cmd.exe" -Arguments @("/c", "npm run build") -WorkingDirectory $NextDir
  if ($buildRes.Code -ne 0) { throw "npm run build 실패: $($buildRes.Output)" }

  Write-ReloadLog "옆 폴더 빌드 완료: $NextDir ($($builtSha.Substring(0,7)))"
  return $true
}

function Wait-DispatcherIdle {
  param([int]$DispPort, [int]$TimeoutSec)
  $healthUrl = "http://127.0.0.1:$DispPort/health"
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $waited = $false
  while ($true) {
    try {
      $h = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2 -ErrorAction Stop
      if ($null -eq $h.running) {
        if ($waited) { Write-ReloadLog "디스패처 작업이 끝나 교체를 이어가요." }
        return
      }
      if (-not $waited) {
        Write-ReloadLog "디스패처에 진행 중인 작업(#$($h.running))이 있어 끝날 때까지 기다려요..."
        $waited = $true
      }
    } catch {
      # 디스패처가 꺼져 있으면 바로 교체한다
      return
    }
    if ((Get-Date) -ge $deadline) {
      throw "디스패처 작업 대기가 ${TimeoutSec}초를 넘어 교체를 중단했어요 (현재 서버 유지)."
    }
    Start-Sleep -Seconds 3
  }
}

function Test-RoomVersion {
  param(
    [int]$RoomPort,
    [string]$TargetSha,
    [hashtable]$EnvMap
  )
  $apiKey = if ($EnvMap["AGENT_KEY_CLAUDE"]) { $EnvMap["AGENT_KEY_CLAUDE"] } elseif ($EnvMap["AGENT_KEY_AGY"]) { $EnvMap["AGENT_KEY_AGY"] } else { "" }
  if (-not $apiKey) {
    Write-ReloadLog "경고: AGENT_KEY_CLAUDE/AGENT_KEY_AGY 가 없어 /api/version 확인을 건너뛰어요."
    return
  }
  $uri = "http://127.0.0.1:$RoomPort/api/version"
  $headers = @{ Authorization = "Bearer $apiKey" }
  $lastErr = ""
  for ($i = 1; $i -le 10; $i++) {
    try {
      $res = Invoke-RestMethod -Uri $uri -Headers $headers -Method Get -TimeoutSec 3 -ErrorAction Stop
      if ($res.ok -eq $true -and $res.commit -eq $TargetSha) {
        return
      }
      $lastErr = "커밋 불일치 (기대=$($TargetSha.Substring(0,7)), 실제=$($res.commit))"
    } catch {
      $lastErr = $_.Exception.Message
    }
    if ($i -lt 10) { Start-Sleep -Milliseconds 1500 }
  }
  throw "/api/version 확인 실패: $lastErr"
}

function Invoke-SwapPhase {
  param([hashtable]$EnvMap)
  if (-not (Test-Path (Join-Path $NextDir ".git")) -or -not (Test-Path (Join-Path $NextDir ".next"))) {
    throw "교체할 빌드($NextDir)가 준비되지 않았어요. Prepare 를 먼저 실행해 주세요."
  }
  $shaRes = Invoke-Native -FilePath "git" -Arguments @("-C", $NextDir, "rev-parse", "HEAD")
  if ($shaRes.Code -ne 0) { throw "대기 폴더 커밋 확인 실패: $($shaRes.Output)" }
  $targetSha = $shaRes.Output.Trim()

  $stopScript = Join-Path $PSScriptRoot "stop.ps1"
  $startScript = Join-Path $PSScriptRoot "start.ps1"

  Write-ReloadLog "방 서버 중지 중 (포트 $Port)..."
  $stopRes = Invoke-Native -FilePath "powershell.exe" -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $stopScript, "-Port", "$Port")
  if ($stopRes.Code -ne 0) {
    throw "stop.ps1 실패 (현재 서버·폴더 유지): $($stopRes.Output)"
  }

  $movedRoomToPrev = $false
  $swapped = $false
  try {
    if (Test-Path $PrevDir) {
      Remove-Item $PrevDir -Recurse -Force
    }
    Move-DirWithRetry -Source $RoomDir -Destination $PrevDir
    $movedRoomToPrev = $true
    Move-DirWithRetry -Source $NextDir -Destination $RoomDir
    $swapped = $true

    Write-ReloadLog "새 방 서버 시작 중 ($($targetSha.Substring(0,7)))..."
    $startRes = Invoke-Native -FilePath "powershell.exe" -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $startScript, "-RoomDir", $RoomDir, "-Port", "$Port")
    if ($startRes.Code -ne 0) {
      throw "start.ps1 실패: $($startRes.Output)"
    }

    Test-RoomVersion -RoomPort $Port -TargetSha $targetSha -EnvMap $EnvMap
    Write-ReloadLog "방 서버 교체 완료: $($targetSha.Substring(0,7))"
  } catch {
    $errMsg = $_.Exception.Message
    if ($swapped) {
      Write-ReloadLog "교체 확인 실패로 이전 버전($PrevDir)으로 자동 롤백해요: $errMsg"
      [void](Invoke-Native -FilePath "powershell.exe" -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $stopScript, "-Port", "$Port"))
      try {
        if (Test-Path $RoomDir) { Move-DirWithRetry -Source $RoomDir -Destination $NextDir }
        if (Test-Path $PrevDir) { Move-DirWithRetry -Source $PrevDir -Destination $RoomDir }
        $rbStart = Invoke-Native -FilePath "powershell.exe" -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $startScript, "-RoomDir", $RoomDir, "-Port", "$Port")
        if ($rbStart.Code -eq 0) {
          Write-ReloadLog "자동 롤백 재시작 완료."
        } else {
          Write-ReloadLog "자동 롤백 재시작 실패: $($rbStart.Output)"
        }
      } catch {
        Write-ReloadLog "자동 롤백 중 폴더 복구 실패: $($_.Exception.Message)"
      }
    } else {
      Write-ReloadLog "폴더 교체 전 실패로 기존 방 서버를 복구·재시작해요: $errMsg"
      if ($movedRoomToPrev -and -not (Test-Path $RoomDir) -and (Test-Path $PrevDir)) {
        try {
          Move-DirWithRetry -Source $PrevDir -Destination $RoomDir
        } catch {
          Write-ReloadLog "기존 방 폴더($PrevDir -> $RoomDir) 복구 실패: $($_.Exception.Message)"
        }
      }
      if (Test-Path $RoomDir) {
        $recoverStart = Invoke-Native -FilePath "powershell.exe" -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $startScript, "-RoomDir", $RoomDir, "-Port", "$Port")
        if ($recoverStart.Code -eq 0) {
          Write-ReloadLog "기존 방 서버 재시작 완료."
        } else {
          Write-ReloadLog "기존 방 서버 재시작 실패: $($recoverStart.Output)"
        }
      } else {
        Write-ReloadLog "기존 방 폴더($RoomDir)가 없어 재시작하지 못했어요."
      }
    }
    throw $errMsg
  }
}

if (-not (Acquire-ReloadLock)) {
  exit 1
}

try {
  $envMap = Read-HostEnv -Path (Join-Path $PSScriptRoot ".env.local")
  $dispPort = $DispatcherPort
  if ($dispPort -le 0) {
    $parsedDisp = 0
    if ($envMap["DISPATCHER_PORT"] -and [int]::TryParse($envMap["DISPATCHER_PORT"], [ref]$parsedDisp) -and $parsedDisp -gt 0) {
      $dispPort = $parsedDisp
    } else {
      $dispPort = 3101
    }
  }

  $proceedToSwap = $true
  if ($Phase -eq "All" -or $Phase -eq "Prepare") {
    $proceedToSwap = Invoke-PreparePhase
  }

  if ($Phase -eq "All" -and $proceedToSwap) {
    Wait-DispatcherIdle -DispPort $dispPort -TimeoutSec $IdleTimeoutSec
  }

  if (($Phase -eq "Swap") -or ($Phase -eq "All" -and $proceedToSwap)) {
    Invoke-SwapPhase -EnvMap $envMap
  }
} catch {
  Write-ReloadLog "리로드 오류: $($_.Exception.Message)"
  exit 1
} finally {
  Remove-Item $LockPath -Force -ErrorAction SilentlyContinue
}
