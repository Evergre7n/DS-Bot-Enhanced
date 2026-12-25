Unicode true
RequestExecutionLevel user
SetCompressor /SOLID zlib
SetDatablockOptimize off
CRCCheck force
ManifestDPIAware true
!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!define PRODUCT "DS Bot Enhanced"
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\DSBotEnhanced"
!define TARGET "$LOCALAPPDATA\Programs\DS Bot Enhanced"
Name "${PRODUCT}"
OutFile "${OUT}"
InstallDir "${TARGET}"
BrandingText "DS Bot Enhanced  ${VERSION}   |   Windows x64"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileDescription" "DS Bot Enhanced Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "DS Bot and DS Bot Enhanced contributors"
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${PRODUCT}.exe"
!define MUI_FINISHPAGE_RUN_NOTCHECKED
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${PAYLOAD}\LICENSE.txt"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"
LangString Existing ${LANG_ENGLISH} "The destination is not empty. Close and uninstall the previous Enhanced edition first. Your workspace and conversations will be kept."
LangString Existing ${LANG_SIMPCHINESE} "安装目录非空。请先退出并卸载上一版 DS Bot Enhanced。卸载会保留工作区和会话。"
LangString Running ${LANG_ENGLISH} "Close DS Bot Enhanced from its tray menu before uninstalling."
LangString Running ${LANG_SIMPCHINESE} "请先从托盘菜单退出 DS Bot Enhanced，再执行卸载。"
Var ExtractOnly
Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "Windows x64 required." /SD IDOK
    Abort
  ${EndIf}
  SetShellVarContext current
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/EXTRACTONLY" $R1
  IfErrors normal
  StrCpy $ExtractOnly "yes"
  Goto done
normal:
  StrCpy $INSTDIR "${TARGET}"
done:
FunctionEnd

Section "DS Bot Enhanced"
  SetShellVarContext current
  ${If} $ExtractOnly != "yes"
    StrCpy $INSTDIR "${TARGET}"
  ${EndIf}
  IfFileExists "$INSTDIR\*.*" occupied empty
occupied:
  MessageBox MB_ICONSTOP "$(Existing)" /SD IDOK
  Abort
empty:
  SetOutPath "$INSTDIR"
  !include "${INSTALL_LIST}"
  SetOutPath "$INSTDIR"
  ${If} $ExtractOnly != "yes"
    WriteUninstaller "$INSTDIR\Uninstall.exe"
    CreateShortCut "$SMPROGRAMS\${PRODUCT}.lnk" "$INSTDIR\${PRODUCT}.exe"
    CreateShortCut "$DESKTOP\${PRODUCT}.lnk" "$INSTDIR\${PRODUCT}.exe"
    WriteRegStr HKCU "${UNKEY}" "DisplayName" "${PRODUCT}"
    WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${VERSION}"
    WriteRegStr HKCU "${UNKEY}" "Publisher" "DS Bot Enhanced contributors"
    WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "$INSTDIR\${PRODUCT}.exe"
    WriteRegStr HKCU "${UNKEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegStr HKCU "${UNKEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
    WriteRegStr HKCU "${UNKEY}" "URLInfoAbout" "https://github.com/Evergre7n/DS-Bot-Enhanced"
    WriteRegDWORD HKCU "${UNKEY}" "EstimatedSize" ${SIZE_KB}
    WriteRegDWORD HKCU "${UNKEY}" "NoModify" 1
    WriteRegDWORD HKCU "${UNKEY}" "NoRepair" 1
  ${EndIf}
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  ReadRegStr $0 HKCU "${UNKEY}" "InstallLocation"
  ${If} $INSTDIR != "${TARGET}"
  ${OrIf} $INSTDIR != $0
    Abort
  ${EndIf}
  ClearErrors
  Delete "$INSTDIR\${PRODUCT}.exe"
  IfErrors running cleanup
running:
  MessageBox MB_ICONSTOP "$(Running)" /SD IDOK
  Abort
cleanup:
  !include "${UNINSTALL_LIST}"
  IfFileExists "$INSTDIR\resources\host-unpacked\src\host.mjs" 0 +2
    RMDir /r "$INSTDIR\resources\host-unpacked"
  RMDir "$INSTDIR\resources"
  IfFileExists "$INSTDIR\runtime\node.exe" 0 +3
    Delete "$INSTDIR\runtime\node.exe"
    RMDir "$INSTDIR\runtime"
  Delete "$DESKTOP\${PRODUCT}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT}.lnk"
  DeleteRegKey HKCU "${UNKEY}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
