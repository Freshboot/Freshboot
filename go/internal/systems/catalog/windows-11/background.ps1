# Turns off what Windows does by itself at some time. A copy gets the right time
# when it opens, so all of it would start at once and make the copy slow. It runs
# as the system, since not even an administrator may touch the tasks for updates.
$ErrorActionPreference = 'Stop'
$log = Join-Path $PSScriptRoot 'background.log'

# With a time or without: these look for something to do.
$folders = @(
    '\Microsoft\Windows\Application Experience\', '\Microsoft\Windows\Chkdsk\', '\Microsoft\Windows\CloudExperienceHost\',
    '\Microsoft\Windows\Customer Experience Improvement Program\', '\Microsoft\Windows\Defrag\', '\Microsoft\Windows\Diagnosis\',
    '\Microsoft\Windows\DiskCleanup\', '\Microsoft\Windows\DiskDiagnostic\', '\Microsoft\Windows\DiskFootprint\',
    '\Microsoft\Windows\Feedback\Siuf\', '\Microsoft\Windows\Flighting\FeatureConfig\', '\Microsoft\Windows\Flighting\OneSettings\',
    '\Microsoft\Windows\InstallService\', '\Microsoft\Windows\Maintenance\', '\Microsoft\Windows\MemoryDiagnostic\',
    '\Microsoft\Windows\RecoveryEnvironment\', '\Microsoft\Windows\Registry\', '\Microsoft\Windows\Servicing\',
    '\Microsoft\Windows\UpdateOrchestrator\', '\Microsoft\Windows\WaaSMedic\', '\Microsoft\Windows\Windows Defender\',
    '\Microsoft\Windows\Windows Error Reporting\', '\Microsoft\Windows\WindowsUpdate\', '\Microsoft\Windows\.NET Framework\'
)
$clock = 'MSFT_TaskTimeTrigger', 'MSFT_TaskDailyTrigger', 'MSFT_TaskWeeklyTrigger', 'MSFT_TaskMonthlyTrigger', 'MSFT_TaskIdleTrigger'
$left = foreach ($task in Get-ScheduledTask) {
    # The license of Windows is not ours to touch.
    if ($task.State -eq 'Disabled' -or $task.TaskPath -eq '\Microsoft\Windows\SoftwareProtectionPlatform\') { continue }
    $timed = $task.Triggers | Where-Object { $_.CimClass.CimClassName -in $clock }
    if (-not $timed -and $task.TaskPath -notin $folders) { continue }
    try { $task | Disable-ScheduledTask -ErrorAction Stop | Out-Null } catch { "$($task.TaskPath)$($task.TaskName) stays on: $($_.Exception.Message)" }
}
Set-Content $log $left

# UsoSvc looks for updates of Windows, the Store and Edge, and turns its tasks on
# again. Everybody can still install from the Store without it. InventorySvc sends
# lists of programs to Microsoft, and SysMain reads programs from the disk that
# somebody might use later today.
foreach ($service in 'UsoSvc', 'InventorySvc', 'SysMain') {
    Set-Service $service -StartupType Disabled
    Stop-Service $service -Force -ErrorAction SilentlyContinue
}
