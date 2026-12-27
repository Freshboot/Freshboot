# For all scripts of Windows 11. They run as administrator, in the desktop of the
# person who is signed in.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Say([int]$percent, [string]$text) { Write-Output "::progress $percent $text" }

# Set-Value sets something in the registry. The key is made when it is missing.
function Set-Value([string]$key, [string]$name, $value) {
    $kind = if ($value -is [int]) { 'DWord' } else { 'String' }
    if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }
    New-ItemProperty -LiteralPath $key -Name $name -Value $value -PropertyType $kind -Force | Out-Null
}

# Invoke-Program runs a program that has to work.
function Invoke-Program([string]$program) {
    & $program @args
    if ($LASTEXITCODE -ne 0) { throw "$program ended with $LASTEXITCODE" }
}

# Stop-Background runs background.ps1 as the system.
function Stop-Background {
    $name = 'Freshboot setup'
    $action = New-ScheduledTaskAction powershell.exe "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File $PSScriptRoot\background.ps1"
    Register-ScheduledTask $name -Action $action -User SYSTEM -Force | Out-Null
    Start-ScheduledTask $name
    # These two say that it did not start yet and that it runs.
    do {
        Start-Sleep 1
        $result = (Get-ScheduledTaskInfo $name).LastTaskResult
    } while ($result -in 267011, 267009)
    Unregister-ScheduledTask $name -Confirm:$false
    if ($result -ne 0) { throw "background.ps1 ended with $result" }
    Get-Content "$PSScriptRoot\background.log"
}

# Update-Edge gets the Edge of today, also for apps that use it as a part. It does
# not do that by itself later. The program that is asked ends at once and others
# do the work.
function Update-Edge {
    $folder = "${env:ProgramFiles(x86)}\Microsoft\EdgeUpdate"
    & "$folder\MicrosoftEdgeUpdate.exe" /ua /installsource scheduler
    $end = (Get-Date).AddMinutes(15)
    $idle = 0
    $before = ''
    while ($idle -lt 10 -and (Get-Date) -lt $end) {
        Start-Sleep 3
        # They can stay for long after the work, so they also count as done when
        # they do nothing and no file grows.
        $busy = Get-Process | Where-Object { $_.Path -like "$folder\*" } | ForEach-Object { "$($_.Id) $([int]$_.CPU)" }
        $size = (Get-ChildItem $folder -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
        $now = "$busy $size"
        if ($now -eq $before) { $idle++ } else { $idle = 0 }
        $before = $now
    }
    Remove-Item "$folder\Download\*", "$folder\Install\*" -Recurse -Force -ErrorAction SilentlyContinue
    $edge = Get-Item "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
    Write-Output "Edge has version $($edge.VersionInfo.ProductVersion)"
}

# Show-Version says what was installed, and until when an evaluation works.
function Show-Version {
    $about = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    Write-Output "::version $($about.DisplayVersion) (build $($about.CurrentBuild).$($about.UBR))"
    if ($about.EditionID -like '*Eval') {
        $license = Get-CimInstance SoftwareLicensingProduct -Filter "ApplicationID='55c92734-d682-4d71-983e-d6ec3f16059f' and PartialProductKey is not null"
        $minutes = ($license | Measure-Object GracePeriodRemaining -Maximum).Maximum
        if (-not $minutes) { throw 'The evaluation does not say when it ends' }
        Write-Output "::expires $((Get-Date).ToUniversalTime().AddMinutes($minutes).ToString('yyyy-MM-ddTHH:mm:ssZ'))"
    }
}
