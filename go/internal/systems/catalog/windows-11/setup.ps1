. .\common.ps1
$policies = 'HKLM:\SOFTWARE\Policies\Microsoft'
$windows = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion'
$mine = 'HKCU:\Software\Microsoft\Windows\CurrentVersion'

Say 1 'Changing settings'

# The answers for the setup have the key, when somebody gave one.
foreach ($folder in "$env:windir\Panther", "$env:windir\System32\Sysprep") {
    Get-ChildItem $folder -Recurse -Filter '*unattend*.xml' -ErrorAction SilentlyContinue | Remove-Item -Force
}

# The same person is signed in after every restart, also in a year.
$logon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
Set-Value $logon 'AutoAdminLogon' '1'
Set-Value $logon 'DefaultUserName' $env:FRESHBOOT_USER
Set-Value $logon 'DefaultPassword' $env:FRESHBOOT_PASSWORD
Set-Value $logon 'DefaultDomainName' '.'
Remove-ItemProperty $logon 'AutoLogonCount' -ErrorAction SilentlyContinue
Set-Value 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device' 'DevicePasswordLessBuildVersion' 0
Set-LocalUser -Name $env:FRESHBOOT_USER -PasswordNeverExpires $true

# Administrators get their rights without a question. The slider in the settings
# turns the question on again, without a restart.
Set-Value "$windows\Policies\System" 'ConsentPromptBehaviorAdmin' 0
Set-Value "$windows\Policies\System" 'PromptOnSecureDesktop' 0

# It never sleeps, locks or turns off its screen. A USB keyboard that sleeps
# would not wake up in a copy.
Invoke-Program powercfg.exe /hibernate off
foreach ($what in 'monitor-timeout-ac', 'monitor-timeout-dc', 'standby-timeout-ac', 'standby-timeout-dc', 'disk-timeout-ac', 'disk-timeout-dc') {
    Invoke-Program powercfg.exe /change $what 0
}
Invoke-Program powercfg.exe /setacvalueindex SCHEME_CURRENT 2a737441-1930-4402-8d77-b2bebba308a3 48e6b7a6-50f5-4782-a5d4-53bb8f07e226 0
Invoke-Program powercfg.exe /setactive SCHEME_CURRENT
Set-Value "$policies\Windows\Personalization" 'NoLockScreen' 1
Set-Value 'HKCU:\Control Panel\Desktop' 'ScreenSaveActive' '0'

# Nothing is sent to Microsoft about how it is used, and files of an app that
# somebody tests stay here. Defender itself stays on.
Set-Value "$policies\Windows\DataCollection" 'AllowTelemetry' 0
Set-Value "$policies\Windows\DataCollection" 'DoNotShowFeedbackNotifications' 1
Set-Service DiagTrack -StartupType Disabled
Stop-Service DiagTrack -Force -ErrorAction SilentlyContinue
Set-MpPreference -SubmitSamplesConsent NeverSend

# A new Windows tries Smart App Control for some weeks and then decides alone if
# it stays on. Copies would act differently from one day to the next.
Set-Value 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' 'VerifiedAndReputablePolicyState' 0

# Nothing comes up by itself.
Set-Value "$policies\Dsh" 'AllowNewsAndInterests' 0
Set-Value "$policies\Windows\Windows Search" 'EnableDynamicContentInWSB' 0
Set-Value "$policies\Edge" 'HideFirstRunExperience' 1
Set-Value "$policies\Edge" 'StartupBoostEnabled' 0
Set-Value "$policies\Edge" 'BackgroundModeEnabled' 0
Set-Value "$policies\Windows\CurrentVersion\PushNotifications" 'NoCloudApplicationNotification' 1
Set-Value "$mine\UserProfileEngagement" 'ScoobeSystemSettingEnabled' 0
Set-Value 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OneDrive' 'DisableFileSyncNGSC' 1

# No maintenance and no scans on a schedule.
Set-Value 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\Maintenance' 'MaintenanceDisabled' 1
Set-MpPreference -ScanScheduleDay Never -RemediationScheduleDay Never -SignatureScheduleDay Never -SignatureUpdateInterval 0 `
    -CheckForSignaturesBeforeRunningScan $false -DisableCatchupQuickScan $true -DisableCatchupFullScan $true
Disable-ComputerRestore -Drive 'C:\'
Stop-Background

Say 5 'Updating Edge'
Update-Edge
foreach ($service in 'edgeupdate', 'edgeupdatem') { Set-Service $service -StartupType Manual }

Say 40 'Updating Defender'
try { Update-MpSignature } catch { Write-Output "Defender has no new list: $_" }

Say 50 'Compiling .NET'
foreach ($folder in 'Framework64', 'Framework') {
    & "$env:windir\Microsoft.NET\$folder\v4.0.30319\ngen.exe" executeQueuedItems /nologo /silent | Out-Null
}
Say 100 'Done'
