# 방 서버를 바꾸거나 켜는 스크립트(reload.ps1·watchdog.ps1)가 겹치지 않게 하는 락. 파일에 PID 를 적는다
function Test-ReloadLockAlive {
  param([string]$Path)
  $raw = Get-Content $Path -Raw -ErrorAction SilentlyContinue
  $lockPid = 0
  if (-not $raw -or -not [int]::TryParse($raw.Trim(), [ref]$lockPid) -or $lockPid -le 0) { return $false }
  # 재부팅 뒤 같은 PID 를 다른 프로그램이 받을 수 있어 PowerShell 인지도 본다
  $proc = Get-Process -Id $lockPid -ErrorAction SilentlyContinue
  return ($null -ne $proc) -and ($proc.ProcessName -match "^(powershell|pwsh)$")
}

function Enter-ReloadLock {
  param([string]$Path)
  for ($attempt = 1; $attempt -le 2; $attempt++) {
    try {
      $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      $bytes = [System.Text.Encoding]::ASCII.GetBytes("$PID")
      $fs.Write($bytes, 0, $bytes.Length)
      $fs.Close()
      return $true
    } catch [System.IO.IOException] {
      if (Test-ReloadLockAlive -Path $Path) { return $false }
      Remove-Item $Path -Force -ErrorAction SilentlyContinue
    }
  }
  return $false
}
