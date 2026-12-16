; electron-builder accepts one nsis.include; keep every customInstall/customUnInstall hook here.

!include "${__FILEDIR__}\orca-process-check.nsh"
!include "${__FILEDIR__}\orca-user-path-cleanup.nsh"
!include "${__FILEDIR__}\orca-other-install-check.nsh"

; #10138/#23225: electron-builder’s APP_ASSOCIATE overwrites the extension’s default without backup,
; and APP_UNASSOCIATE never restores it. Register only additive ProgID/OpenWithProgids/SupportedTypes
; entries; never write the extension’s default handler. Sync extensions with isOsOpenedDocumentName().
!define MARKDOWN_PROGID "DeepJointOrca.Markdown"
!define TABULAR_PROGID "DeepJointOrca.Tabular"

; Isolate per-user installs from official Orca's %LOCALAPPDATA%\Programs\orca when no existing InstallLocation is registered.
!macro preInit
  ${if} $INSTDIR == ""
  ${andIf} $installMode != "all"
    ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${if} $R0 == ""
      StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT_FILENAME}"
    ${endIf}
  ${endIf}
!macroend

; Terminate processes whose full image path starts with PREFIX (ending in "\"), never touching sibling Orca installs.
!macro ORCA_TERMINATE_PROCESS_PREFIX PREFIX
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R7
  Push $R9
  StrCpy $R7 "${PREFIX}"
  System::Call "kernel32::GetCurrentProcessId() i .R9"
  System::Call "kernel32::CreateToolhelp32Snapshot(i 2, i 0) p .R0"
  System::Alloc 556
  Pop $R1
  ${If} $R1 = 0
    ${If} $R0 <> -1
      System::Call "kernel32::CloseHandle(p R0)"
    ${EndIf}
    StrCpy $R0 -1
  ${EndIf}
  ${If} $R0 <> -1
    System::Call "*$R1(i 556)"
    System::Call "kernel32::Process32FirstW(p R0, p R1) i .R2"
    ${DoWhile} $R2 != 0
      System::Call "*$R1(i, i, i .R3)"
      ${If} $R3 != $R9
        System::Call "kernel32::OpenProcess(i 0x1000, i 0, i R3) p .R4"
        ${If} $R4 != 0
          System::Call "kernel32::QueryFullProcessImageNameW(p R4, i 0, w .R5, *i ${NSIS_MAX_STRLEN}) i .R6"
          System::Call "kernel32::CloseHandle(p R4)"
          ${If} $R6 != 0
            StrLen $R6 $R7
            StrCpy $R5 $R5 $R6
            ${If} $R5 == $R7
              System::Call "kernel32::OpenProcess(i 1, i 0, i R3) p .R4"
              ${If} $R4 != 0
                System::Call "kernel32::TerminateProcess(p R4, i 1)"
                System::Call "kernel32::CloseHandle(p R4)"
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
      System::Call "kernel32::Process32NextW(p R0, p R1) i .R2"
    ${Loop}
    System::Call "kernel32::CloseHandle(p R0)"
  ${EndIf}
  ${If} $R1 <> 0
    System::Free $R1
  ${EndIf}
  Pop $R9
  Pop $R7
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!macro ORCA_REGISTER_DOCUMENT_OPEN_WITH EXT PROGID
  WriteRegNone SHELL_CONTEXT "Software\Classes\${EXT}\OpenWithProgids" "${PROGID}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" "${EXT}" ""
!macroend

!macro ORCA_UNREGISTER_DOCUMENT_OPEN_WITH EXT PROGID
  DeleteRegValue SHELL_CONTEXT "Software\Classes\${EXT}\OpenWithProgids" "${PROGID}"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" "${EXT}"
!macroend

!macro ORCA_REGISTER_DOCUMENT_PROGID PROGID NAME
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PROGID}" "" "${NAME}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PROGID}\DefaultIcon" "" "$appExe,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PROGID}\shell\open" "" "Open with ${PRODUCT_NAME}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PROGID}\shell\open\command" "" '"$appExe" "%1"'
!macroend

; keepShortcuts leaves the first install's .lnk untouched on update. If the shell resolved it while the
; old uninstaller had moved Orca.exe to $PLUGINSDIR\old-install, link tracking retargeted it there.
; Rewrite only a shortcut whose stored target is that moved copy, with the same args and AUMI as
; electron-builder's addStartMenuLink/addDesktopLink, so pins, taskbar grouping and any user
; customization (args, icon, hotkey, working dir) on a healthy shortcut are kept.
!macro ORCA_REWRITE_SHORTCUT LINK
  CreateShortCut "${LINK}" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
  ClearErrors
  WinShell::SetLnkAUMI "${LINK}" "${APP_ID}"
!macroend

!define ORCA_CLSID_SHELL_LINK "{00021401-0000-0000-C000-000000000046}"
!define ORCA_IID_SHELL_LINK_W "{000214F9-0000-0000-C000-000000000046}"
!define ORCA_IID_PERSIST_FILE "{0000010b-0000-0000-C000-000000000046}"

; OUT: the link's stored target path (read without resolving), or "" if it can't be read.
!macro ORCA_READ_SHORTCUT_TARGET LINK OUT
  StrCpy ${OUT} ""
  System::Call 'ole32::CoCreateInstance(g "${ORCA_CLSID_SHELL_LINK}", p 0, i 1, g "${ORCA_IID_SHELL_LINK_W}", *p .R1) i .R0'
  ${if} $R0 == 0
    System::Call '$R1->0(g "${ORCA_IID_PERSIST_FILE}", *p .R2) i .R0'
    ${if} $R0 == 0
      ; IPersistFile::Load, then IShellLinkW::GetPath.
      System::Call '$R2->5(w "${LINK}", i 0) i .R0'
      ${if} $R0 == 0
        System::Call '$R1->3(w .R3, i ${NSIS_MAX_STRLEN}, p 0, i 0) i .R0'
        ${if} $R0 == 0
          StrCpy ${OUT} $R3
        ${endIf}
      ${endIf}
      System::Call '$R2->2()'
    ${endIf}
    System::Call '$R1->2()'
  ${endIf}
!macroend

; A shortcut that starts another install (the taskbar pin is shared by per-user and per-machine
; installs), this install, or an unreadable target is left alone.
!macro ORCA_REPAIR_MOVED_SHORTCUT LINK
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  StrCpy $R5 "${LINK}"
  ${if} ${FileExists} $R5
    !insertmacro ORCA_READ_SHORTCUT_TARGET $R5 $R4
    StrCpy $R1 "\old-install\${APP_EXECUTABLE_FILENAME}"
    StrLen $R2 $R1
    IntOp $R2 0 - $R2
    StrCpy $R0 $R4 "" $R2
    ${if} $R0 == $R1
      !insertmacro ORCA_REWRITE_SHORTCUT $R5
    ${endIf}
  ${endIf}
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!macro customInstall
  !insertmacro ORCA_REGISTER_DOCUMENT_PROGID "${MARKDOWN_PROGID}" "Markdown Document"
  !insertmacro ORCA_REGISTER_DOCUMENT_PROGID "${TABULAR_PROGID}" "Tabular Document"
  !insertmacro ORCA_REGISTER_DOCUMENT_OPEN_WITH ".md" "${MARKDOWN_PROGID}"
  !insertmacro ORCA_REGISTER_DOCUMENT_OPEN_WITH ".markdown" "${MARKDOWN_PROGID}"
  !insertmacro ORCA_REGISTER_DOCUMENT_OPEN_WITH ".mdx" "${MARKDOWN_PROGID}"
  !insertmacro ORCA_REGISTER_DOCUMENT_OPEN_WITH ".csv" "${TABULAR_PROGID}"
  !insertmacro ORCA_REGISTER_DOCUMENT_OPEN_WITH ".tsv" "${TABULAR_PROGID}"
  !insertmacro ORCA_REPAIR_MOVED_SHORTCUT "$newStartMenuLink"
  !insertmacro ORCA_REPAIR_MOVED_SHORTCUT "$newDesktopLink"
  !insertmacro ORCA_REPAIR_MOVED_SHORTCUT "$QUICKLAUNCH\User Pinned\TaskBar\${SHORTCUT_NAME}.lnk"
  ; Why: Explorer caches the association list until told otherwise.
  System::Call "shell32::SHChangeNotify(i,i,i,i) (0x08000000, 0x1000, 0, 0)"
!macroend

; Relocated hosts escape $INSTDIR’s process/file sweep, surviving updates but requiring real-uninstall cleanup.
; Keep ${isUpdated}: uninstallOldVersion runs this hook on every update and must preserve terminals.
; Sync LOCALAPPDATA root with LOCAL_HOST_ROOT_NAME in src/main/daemon/daemon-host-relocation.ts;
; see docs/reference/windows-daemon-host-relocation.md.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    Push $0
    Push $1
    Push $2
    ; Scope termination strictly to this $INSTDIR and DeepJointOrca's relocated daemon-host root so
    ; an installed official Orca.exe is never killed during DeepJoint Orca uninstall.
    !insertmacro ORCA_TERMINATE_PROCESS_PREFIX "$INSTDIR\"
    ${if} $installMode == "all"
      SetShellVarContext current
    ${endIf}
    !insertmacro ORCA_TERMINATE_PROCESS_PREFIX "$LOCALAPPDATA\DeepJointOrca\"
    StrCpy $1 ""
    StrCpy $2 ""
    ${if} ${FileExists} "$APPDATA\deepjoint-orca\wsl-distro-holders\*.json"
      StrCpy $1 "1"
    ${endIf}
    ${if} ${FileExists} "$APPDATA\deepjoint-orca\orca-wsl-host-deployments.json"
      StrCpy $2 "1"
    ${endIf}
    !ifdef APP_PRODUCT_FILENAME
      ${if} ${FileExists} "$APPDATA\${APP_PRODUCT_FILENAME}\wsl-distro-holders\*.json"
        StrCpy $1 "1"
      ${endIf}
      ${if} ${FileExists} "$APPDATA\${APP_PRODUCT_FILENAME}\orca-wsl-host-deployments.json"
        StrCpy $2 "1"
      ${endIf}
    !endif
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endIf}
    ${if} $2 == "1"
      !insertmacro ORCA_OTHER_INSTALL_STATE $2
    ${endIf}
    ${if} $2 == "none"
      nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --orca-uninstall-release-wsl-holders --orca-uninstall-stop-wsl-servers'
      Pop $0
    ${elseIf} $1 == "1"
      nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --orca-uninstall-release-wsl-holders'
      Pop $0
    ${endIf}
    ; Agent hook entries call the ~/.orca\agent-hooks scripts by bare path. Those scripts outlive the
    ; app, but once that folder is removed every agent fails a hook per event, so the last Orca for
    ; this user takes the entries out. Another install, or an unreadable registry, keeps them.
    ; Best effort: the exit code never blocks uninstall.
    ; Sync the flag with AGENT_HOOKS_UNINSTALL_FLAG in src/main/startup/uninstall/agent-hooks-uninstall-preflight.ts.
    !insertmacro ORCA_OTHER_INSTALL_STATE $1
    ${if} $1 == "none"
      nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --orca-uninstall-remove-agent-hooks'
      Pop $0
    ${endIf}
    ; The `orca` command's PATH entry (Settings → Command line) would otherwise outlive the app.
    !insertmacro ORCA_REMOVE_USER_PATH_ENTRY "$INSTDIR\resources\bin"
    ; Remove relocated daemon-host mirrors only when no other install remains for this user.
    ; Under per-machine ($installMode == "all"), switch to current so $LOCALAPPDATA resolves to
    ; AppData\Local instead of C:\ProgramData.
    ${if} $1 == "none"
      ; Give the OS a moment to release the image lock before removing the tree.
      Sleep 500
      ${if} $installMode == "all"
        SetShellVarContext current
      ${endIf}
      RMDir /r "$LOCALAPPDATA\DeepJointOrca\daemon-host"
      RMDir /r "$LOCALAPPDATA\DeepJointOrca\daemon-host-profiles"
      ${if} $installMode == "all"
        SetShellVarContext all
      ${endIf}
    ${endIf}
    Pop $2
    Pop $1
    Pop $0
  ${endIf}
  ; customInstall rewrites associations on every update, so remove them during uninstallOldVersion too.
  DeleteRegKey SHELL_CONTEXT "Software\Classes\${MARKDOWN_PROGID}"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\${TABULAR_PROGID}"
  !insertmacro ORCA_UNREGISTER_DOCUMENT_OPEN_WITH ".md" "${MARKDOWN_PROGID}"
  !insertmacro ORCA_UNREGISTER_DOCUMENT_OPEN_WITH ".markdown" "${MARKDOWN_PROGID}"
  !insertmacro ORCA_UNREGISTER_DOCUMENT_OPEN_WITH ".mdx" "${MARKDOWN_PROGID}"
  !insertmacro ORCA_UNREGISTER_DOCUMENT_OPEN_WITH ".csv" "${TABULAR_PROGID}"
  !insertmacro ORCA_UNREGISTER_DOCUMENT_OPEN_WITH ".tsv" "${TABULAR_PROGID}"
  System::Call "shell32::SHChangeNotify(i,i,i,i) (0x08000000, 0x1000, 0, 0)"
!macroend
