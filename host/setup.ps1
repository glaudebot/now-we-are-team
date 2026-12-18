# M1-1: 방 앱을 PC에 받아 빌드한다. 다시 실행하면 git pull 후 다시 빌드한다.
param(
  [string]$RoomDir = "C:\dev\nwat-room",
  [string]$Branch = "main",
  [switch]$ForceCi
)
$ErrorActionPreference = "Stop"
$EnvFile = Join-Path $PSScriptRoot ".env.local"
if (-not (Test-Path $EnvFile)) { throw "host\.env.local 이 없어요. .env.example 을 복사해 값을 채워 주세요." }

if (-not (Test-Path $RoomDir)) {
  git clone --branch $Branch https://github.com/glaudebot/we-are-not-a-team $RoomDir
  if ($LASTEXITCODE -ne 0) { throw "git clone 실패" }
} else {
  git -C $RoomDir fetch origin $Branch
  if ($LASTEXITCODE -ne 0) { throw "git fetch 실패" }
  git -C $RoomDir checkout $Branch
  if ($LASTEXITCODE -ne 0) { throw "git checkout 실패" }
  git -C $RoomDir pull --ff-only origin $Branch
  if ($LASTEXITCODE -ne 0) { throw "git pull 실패 (로컬 변경이 있으면 정리해 주세요)" }
}

# Next.js 는 빌드 때 NEXT_PUBLIC_* 를 읽으니 방 앱 폴더에 .env.local 로 복사한다
Copy-Item $EnvFile (Join-Path $RoomDir ".env.local") -Force

Push-Location $RoomDir
try {
  $lockPath = Join-Path $RoomDir "package-lock.json"
  $nodeModulesDir = Join-Path $RoomDir "node_modules"
  $hashFile = Join-Path $nodeModulesDir ".nwat-lock-hash"
  $lockHash = if (Test-Path $lockPath) { (Get-FileHash $lockPath -Algorithm SHA256).Hash } else { "" }
  $savedHash = if (Test-Path $hashFile) { (Get-Content $hashFile -Raw).Trim() } else { "" }

  if (-not $ForceCi -and (Test-Path $nodeModulesDir) -and $lockHash -and ($savedHash -eq $lockHash)) {
    Write-Host "package-lock.json 변경이 없어 npm ci 를 건너뛰어요."
  } else {
    npm ci
    if ($LASTEXITCODE -ne 0) { throw "npm ci 실패" }
    if ($lockHash -and (Test-Path $nodeModulesDir)) {
      [System.IO.File]::WriteAllText($hashFile, $lockHash, [System.Text.UTF8Encoding]::new($false))
    }
  }
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "npm run build 실패" }
} finally { Pop-Location }
Write-Host "빌드 완료: $RoomDir ($(git -C $RoomDir rev-parse --short HEAD))"
