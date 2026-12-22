[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$taskName = 'HuibeiVideoCollector'
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$launcher = Join-Path $PSScriptRoot 'tick.vbs'
$arguments = '//B //NoLogo "{0}" "{1}"' -f $launcher, $node
$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\wscript.exe') -Argument $arguments -WorkingDirectory $PSScriptRoot
$existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($existing -and ($existing.Actions.Count -ne 1 -or $existing.Actions[0].Arguments -ne $arguments)) {
    throw 'A different scheduled task already uses this name.'
}
$onLogin = New-ScheduledTaskTrigger -AtLogOn -User $account
$periodic = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5)
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 2)
Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger @($onLogin,$periodic) -Settings $settings -Principal $principal -Description 'Check authorized channel and local finished MP4 files.' -Force | Out-Null
Start-ScheduledTask -TaskName $taskName -TaskPath '\'
Get-ScheduledTask -TaskName $taskName -TaskPath '\' | Select-Object TaskName,State,@{Name='WakeToRun';Expression={$_.Settings.WakeToRun}}
