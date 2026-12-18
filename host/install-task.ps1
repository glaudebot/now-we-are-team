# M1-1: 로그온할 때 start.ps1 을 실행하는 작업 스케줄러 작업을 등록한다.
# 최초 1회(기존 Highest 작업 교체 포함)만 관리자 PowerShell 에서 stop.ps1 → install-task.ps1 → start.ps1 순으로 실행한다.
param(
  [string]$TaskName = "nwat-room",
  [string]$RoomDir = "C:\dev\nwat-room",
  [int]$Port = 3100
)
$ErrorActionPreference = "Stop"
$Start = Join-Path $PSScriptRoot "start.ps1"
$Action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Start`" -RoomDir `"$RoomDir`" -Port $Port"
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Trigger.Delay = "PT30S"   # 네트워크·tailscaled 가 뜰 시간을 준다
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
# 일반 권한(Limited)으로 실행해 자동 리로드(host\reload.ps1)가 UAC 없이 stop/start 할 수 있게 한다. Funnel 설정은 tailscaled 에 이미 유지된다
$Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal -Force | Out-Null
Write-Host "등록 완료: 작업 '$TaskName' (일반 권한, 로그온 30초 뒤 실행). 지우기: Unregister-ScheduledTask -TaskName $TaskName"
