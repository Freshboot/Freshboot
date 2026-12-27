. .\common.ps1
# What Windows made or turned on again meanwhile.
Stop-Background

Say 10 'Waiting for the index of the start menu'
Start-Sleep 60

if (Test-Path "$env:windir\Temp\freshboot-updated") {
    # Else the system grows by gigabytes with each month.
    Say 15 'Deleting what the updates replaced'
    dism.exe /Online /Cleanup-Image /StartComponentCleanup /ResetBase /Quiet
    if ($LASTEXITCODE -ne 0) { Write-Output "The clean up ended with $LASTEXITCODE" }
}

Say 30 'Letting Defender look at everything once'
# It uses half of the processor when nobody says something else.
$half = (Get-MpPreference).ScanAvgCPULoadFactor
Set-MpPreference -ScanAvgCPULoadFactor 100
try { Start-MpScan -ScanType QuickScan } catch { Write-Output "Defender did not finish: $_" }
Set-MpPreference -ScanAvgCPULoadFactor $half

Say 80 'Cleaning up'
Clear-DnsClientCache
Clear-RecycleBin -Force -ErrorAction SilentlyContinue
foreach ($folder in $env:TEMP, "$env:windir\Temp", "$env:windir\SoftwareDistribution\Download") {
    Get-ChildItem $folder -Force -Exclude 'freshboot-setup' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}
# The errors of the setup are not those of an app, and the first ones have a
# time that is hours ahead.
foreach ($log in 'Application', 'System', 'Setup') { Invoke-Program wevtutil.exe cl $log }
Show-Version
Say 100 'Done'
