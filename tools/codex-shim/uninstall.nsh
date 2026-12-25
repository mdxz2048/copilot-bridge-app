!macro customUnInstall
  ${ifNot} ${isUpdated}
    ReadRegStr $0 HKCU "Environment" "CODEX_CLI_PATH"
    ${if} $0 == "$INSTDIR\resources\codex-shim.exe"
      ReadRegStr $0 HKCU "Software\CopilotBridge\Remote" "PreviousCodexCliPath"
      ${if} $0 == ""
        DeleteRegValue HKCU "Environment" "CODEX_CLI_PATH"
      ${else}
        WriteRegStr HKCU "Environment" "CODEX_CLI_PATH" "$0"
      ${endIf}
      DeleteRegValue HKCU "Software\CopilotBridge\Remote" "PreviousCodexCliPath"
      System::Call 'USER32::SendMessageTimeoutW(p 0xffff, i 0x001a, p 0, w "Environment", i 2, i 150, p 0)'
    ${endIf}
  ${endIf}
!macroend
