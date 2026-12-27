@echo off
rem The setup runs this before the first account is made. What is here has to be
rem in place before somebody signs in for the first time.
pnputil /add-driver %~dp0viogpudo\*.inf /install

set policies=HKLM\SOFTWARE\Policies\Microsoft

rem No questions about privacy, no animation, no apps that Microsoft suggests.
reg add %policies%\Windows\OOBE /v DisablePrivacyExperience /t REG_DWORD /d 1 /f
reg add HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System /v EnableFirstLogonAnimation /t REG_DWORD /d 0 /f
reg add "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v EnableFirstLogonAnimation /t REG_DWORD /d 0 /f
reg add %policies%\Windows\CloudContent /v DisableWindowsConsumerFeatures /t REG_DWORD /d 1 /f
reg add %policies%\Windows\CloudContent /v DisableSoftLanding /t REG_DWORD /d 1 /f

rem No updates and no new drivers while a machine runs. Somebody can still look
rem for updates in the settings, and the Store works.
reg add %policies%\Windows\WindowsUpdate /v ExcludeWUDriversInQualityUpdate /t REG_DWORD /d 1 /f
reg add %policies%\Windows\WindowsUpdate\AU /v NoAutoUpdate /t REG_DWORD /d 1 /f
reg add %policies%\WindowsStore /v AutoDownload /t REG_DWORD /d 2 /f
reg add HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\DriverSearching /v SearchOrderConfig /t REG_DWORD /d 0 /f

rem An encrypted disk could not be made small, and nobody would have the key.
reg add HKLM\SYSTEM\CurrentControlSet\Control\BitLocker /v PreventDeviceEncryption /t REG_DWORD /d 1 /f

rem The clock of the computer is UTC.
reg add HKLM\SYSTEM\CurrentControlSet\Control\TimeZoneInformation /v RealTimeIsUniversal /t REG_DWORD /d 1 /f

rem No question about the network.
reg add HKLM\SYSTEM\CurrentControlSet\Control\Network\NewNetworkWindowOff /f

rem The same for every account that is made.
set hive=HKU\freshboot
reg load %hive% %SystemDrive%\Users\Default\NTUSER.DAT
set content=%hive%\Software\Microsoft\Windows\CurrentVersion\ContentDeliveryManager
for %%v in (ContentDeliveryAllowed FeatureManagementEnabled OemPreInstalledAppsEnabled PreInstalledAppsEnabled PreInstalledAppsEverEnabled SilentInstalledAppsEnabled SoftLandingEnabled SubscribedContentEnabled SystemPaneSuggestionsEnabled SubscribedContent-310093Enabled SubscribedContent-338388Enabled SubscribedContent-338389Enabled SubscribedContent-338393Enabled SubscribedContent-353694Enabled SubscribedContent-353696Enabled SubscribedContent-353698Enabled) do reg add %content% /v %%v /t REG_DWORD /d 0 /f
reg add %hive%\Software\Microsoft\Windows\CurrentVersion\UserProfileEngagement /v ScoobeSystemSettingEnabled /t REG_DWORD /d 0 /f
reg add %hive%\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\Windows.SystemToast.BackupReminder /v Enabled /t REG_DWORD /d 0 /f
rem The normal wallpaper, and not a new picture from the internet every day.
reg add %hive%\Software\Policies\Microsoft\Windows\CloudContent /v DisableSpotlightCollectionOnDesktop /t REG_DWORD /d 1 /f
rem OneDrive installs itself for each new account and then asks to sign in.
reg delete %hive%\Software\Microsoft\Windows\CurrentVersion\Run /v OneDriveSetup /f
reg unload %hive%
exit /b 0
