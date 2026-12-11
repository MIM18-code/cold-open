; Offer Cold Open in Explorer without changing a writer's default app for exchange formats.
!macro registerDocument EXT
  WriteRegStr HKCU "Software\Classes\.${EXT}\OpenWithProgids" "ColdOpen.Document" ""
!macroend
!macro unregisterDocument EXT
  DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithProgids" "ColdOpen.Document"
  DeleteRegKey /ifempty HKCU "Software\Classes\.${EXT}\OpenWithProgids"
  DeleteRegKey /ifempty HKCU "Software\Classes\.${EXT}"
!macroend
!macro customInstall
  WriteRegStr HKCU "Software\Classes\ColdOpen.Document" "" "Cold Open document"
  WriteRegStr HKCU "Software\Classes\ColdOpen.Document\DefaultIcon" "" '"$appExe",0'
  WriteRegStr HKCU "Software\Classes\ColdOpen.Document\shell\open\command" "" '"$appExe" -- "%1"'
  ReadRegStr $0 HKCU "Software\Classes\.screenplay" ""
  StrCmp $0 "" 0 +2
  WriteRegStr HKCU "Software\Classes\.screenplay" "" "ColdOpen.Document"
  ReadRegStr $0 HKCU "Software\Classes\screenplay\shell\open\command" ""
  ${If} $0 == ""
    WriteRegStr HKCU "Software\Classes\screenplay" "" "URL:Cold Open co-writing invite"
    WriteRegStr HKCU "Software\Classes\screenplay" "URL Protocol" ""
    WriteRegStr HKCU "Software\Classes\screenplay\shell\open\command" "" '"$appExe" -- "%1"'
  ${EndIf}
  !insertmacro registerDocument screenplay
  !insertmacro registerDocument fdx
  !insertmacro registerDocument fountain
  !insertmacro registerDocument coldopentakes
  !insertmacro registerDocument inklottakes
!macroend
!macro customUnInstall
  ReadRegStr $0 HKCU "Software\Classes\.screenplay" ""
  StrCmp $0 "ColdOpen.Document" 0 +2
  DeleteRegValue HKCU "Software\Classes\.screenplay" ""
  ReadRegStr $0 HKCU "Software\Classes\screenplay\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" -- "%1"'
    DeleteRegKey HKCU "Software\Classes\screenplay"
  ${EndIf}
  !insertmacro unregisterDocument screenplay
  !insertmacro unregisterDocument fdx
  !insertmacro unregisterDocument fountain
  !insertmacro unregisterDocument coldopentakes
  !insertmacro unregisterDocument inklottakes
  DeleteRegKey HKCU "Software\Classes\ColdOpen.Document"
!macroend
