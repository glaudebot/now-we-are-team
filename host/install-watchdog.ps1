# 5분마다 watchdog.ps1 을 실행하는 작업 스케줄러 작업을 등록한다. 일반 권한 PowerShell 에서 한 번만 실행한다
param(
  [string]$TaskName = "nwat-watchdog",
  [string]$RoomDir = "C:\dev\nwat-room",
  [int]$Port = 3100
)
$ErrorActionPreference = "Stop"
$Script = Join-Path $PSScriptRoot "watchdog.ps1"
# conhost --headless: 5분마다 콘솔 창이 깜빡이지 않게 한다 (-WindowStyle Hidden 만으로는 잠깐 보인다)
$Action = New-ScheduledTaskAction -Execute "conhost.exe" `
  -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$Script`" -RoomDir `"$RoomDir`" -Port $Port"
$Trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
$Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal -Force | Out-Null
Write-Host "등록 완료: 작업 '$TaskName' (5분마다 확인). 지우기: Unregister-ScheduledTask -TaskName $TaskName"
