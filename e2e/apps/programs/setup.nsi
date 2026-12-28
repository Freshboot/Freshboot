; An installer that installs the demo app, or fails, or waits for a click.
;   makensis -DAPP=<exe> -DOUT=<file> [-DFAILS=<code>] [-DWAITS] setup.nsi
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
SectionEnd

Section Uninstall
  SetRegView 64
  SetShellVarContext all
  Delete "$SMPROGRAMS\Freshboot Demo.lnk"
  Delete "$INSTDIR\demo.exe"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKLM "${KEY}"
SectionEnd
