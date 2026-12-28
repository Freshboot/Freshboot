; An installer that installs the demo app, or fails, or waits for a click. With
; MORE=<certificate> it does everything that a list of changes has a section for.
;   makensis -DAPP=<exe> -DOUT=<file> [-DFAILS=<code>] [-DWAITS] [-DMORE=<cer>] setup.nsi
Unicode true
Name "Freshboot Demo"
OutFile "${OUT}"
RequestExecutionLevel admin
InstallDir "$PROGRAMFILES64\Freshboot Demo"
SetCompressor zlib
VIProductVersion "1.2.3.0"
VIAddVersionKey "ProductName" "Freshboot Demo"
VIAddVersionKey "ProductVersion" "1.2.3"
VIAddVersionKey "FileVersion" "1.2.3"
VIAddVersionKey "FileDescription" "Freshboot Demo Setup"
Page directory
Page instfiles
UninstPage instfiles
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\FreshbootDemo"
!define ENVIRONMENT "System\CurrentControlSet\Control\Session Manager\Environment"

Section
  SetRegView 64
!ifdef WAITS
  ; Without /SD it also shows in a quiet install, which many installers forget.
  MessageBox MB_OK "Close all other apps before you go on."
!endif
!ifdef FAILS
  SetErrorLevel ${FAILS}
  Quit
!endif
  SetOutPath "$INSTDIR"
  File "/oname=demo.exe" "${APP}"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  SetShellVarContext all
  CreateShortcut "$SMPROGRAMS\Freshboot Demo.lnk" "$INSTDIR\demo.exe"
  WriteRegStr HKLM "${KEY}" "DisplayName" "Freshboot Demo"
  WriteRegStr HKLM "${KEY}" "DisplayVersion" "1.2.3"
  WriteRegStr HKLM "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKLM "${KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
!ifdef MORE
  File "/oname=demo.cer" "${MORE}"
  nsExec::Exec 'sc.exe create FreshbootDemo binPath= "$\"$INSTDIR\demo.exe$\" --service" start= auto DisplayName= "Freshboot Demo Service"'
  nsExec::Exec 'schtasks.exe /Create /F /RU SYSTEM /SC DAILY /ST 03:00 /TN "Freshboot Demo" /TR "\"$INSTDIR\demo.exe\" --task"'
  nsExec::Exec 'netsh.exe advfirewall firewall add rule name="Freshboot Demo" dir=in action=allow protocol=TCP localport=8123'
  nsExec::Exec 'certutil.exe -f -addstore Root "$INSTDIR\demo.cer"'
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "Freshboot Demo" '"$INSTDIR\demo.exe" --tray'
  ReadRegStr $0 HKLM "${ENVIRONMENT}" "Path"
  WriteRegExpandStr HKLM "${ENVIRONMENT}" "Path" "$0;$INSTDIR"
  WriteRegStr HKLM "${ENVIRONMENT}" "FRESHBOOT_DEMO" "1"
  WriteRegStr HKLM "Software\Classes\.fbdemo" "" "FreshbootDemo.File"
  WriteRegStr HKLM "Software\Classes\FreshbootDemo.File\shell\open\command" "" '"$INSTDIR\demo.exe" "%1"'
  WriteRegStr HKLM "Software\Classes\freshboot-demo" "URL Protocol" ""
  WriteRegStr HKLM "Software\Classes\freshboot-demo\shell\open\command" "" '"$INSTDIR\demo.exe" "%1"'
  WriteRegStr HKLM "Software\Freshboot Demo" "InstallId" "1234"
  CreateDirectory "$APPDATA\Freshboot Demo"
  FileOpen $1 "$APPDATA\Freshboot Demo\install.log" w
  FileWrite $1 "installed"
  FileClose $1
  SetShellVarContext current
  CreateDirectory "$APPDATA\Freshboot Demo"
  FileOpen $1 "$APPDATA\Freshboot Demo\settings.json" w
  FileWrite $1 "{}"
  FileClose $1
!endif
SectionEnd

Section Uninstall
  SetRegView 64
  SetShellVarContext all
!ifdef MORE
  ; It leaves its settings, a log and a value in the registry.
  nsExec::Exec 'sc.exe delete FreshbootDemo'
  nsExec::Exec 'schtasks.exe /Delete /F /TN "Freshboot Demo"'
  nsExec::Exec 'netsh.exe advfirewall firewall delete rule name="Freshboot Demo"'
  nsExec::Exec 'certutil.exe -delstore Root "Freshboot Demo"'
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "Freshboot Demo"
  ReadRegStr $0 HKLM "${ENVIRONMENT}" "Path"
  StrLen $1 ";$INSTDIR"
  StrCpy $0 $0 -$1
  WriteRegExpandStr HKLM "${ENVIRONMENT}" "Path" "$0"
  DeleteRegValue HKLM "${ENVIRONMENT}" "FRESHBOOT_DEMO"
  DeleteRegKey HKLM "Software\Classes\.fbdemo"
  DeleteRegKey HKLM "Software\Classes\FreshbootDemo.File"
  DeleteRegKey HKLM "Software\Classes\freshboot-demo"
  Delete "$INSTDIR\demo.cer"
!endif
  Delete "$SMPROGRAMS\Freshboot Demo.lnk"
  Delete "$INSTDIR\demo.exe"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKLM "${KEY}"
SectionEnd
