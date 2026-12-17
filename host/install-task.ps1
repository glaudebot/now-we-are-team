# M1-1: 로그온할 때 start.ps1 을 실행하는 작업 스케줄러 작업을 등록한다 (관리자 PowerShell).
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
# 관리자 권한으로 실행한다 (tailscale funnel 설정 변경이 권한 때문에 막히지 않게). 로그온한 사용자 세션에서 돈다
$Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal -Force | Out-Null
Write-Host "등록 완료: 작업 '$TaskName' (로그온 30초 뒤 실행). 지우기: Unregister-ScheduledTask -TaskName $TaskName"
