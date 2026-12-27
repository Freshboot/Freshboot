. .\common.ps1
Say 1 'Looking for updates'
$session = New-Object -ComObject Microsoft.Update.Session
$found = $session.CreateUpdateSearcher().Search("IsInstalled=0 and Type='Software' and IsHidden=0").Updates
$updates = New-Object -ComObject Microsoft.Update.UpdateColl
foreach ($update in $found) {
    if (-not $update.EulaAccepted) { $update.AcceptEula() }
    Write-Output "Update: $($update.Title)"
    [void]$updates.Add($update)
}
if ($updates.Count -gt 0) {
    [void](New-Item "$env:windir\Temp\freshboot-updated" -ItemType Directory -Force) # For finish.ps1, which deletes it.
    Say 5 "Downloading $($updates.Count) updates"
    $downloader = $session.CreateUpdateDownloader()
    $downloader.Updates = $updates
    $result = $downloader.Download().ResultCode
    # 2 is done, 3 is done with problems.
    if ($result -notin 2, 3) { throw "The updates could not be downloaded ($result)" }
    Say 40 "Installing $($updates.Count) updates"
    $installer = $session.CreateUpdateInstaller()
    $installer.Updates = $updates
    $result = $installer.Install().ResultCode
    if ($result -notin 2, 3) { throw "The updates could not be installed ($result)" }
}
Say 85 'Updating Edge'
Update-Edge
Say 90 'Updating Defender'
try { Update-MpSignature } catch { Write-Output "Defender has no new list: $_" }
Stop-Background
Say 100 'Done'
