!include "getProcessInfo.nsh"
Var /GLOBAL pid

!macro customInit
  ; Older desktop updaters pass --updated without /S. They have already asked
  ; the user to restart, so reuse the detected installation without setup pages.
  ${if} ${isUpdated}
    SetSilent silent
  ${endIf}
!macroend

!macro procuremateStopEmbeddedHelper
  DetailPrint "Stopping the embedded ProcureMate camera runtime..."
  ; Keep the runtime path out of PowerShell source. A valid Windows install path can
  ; contain an apostrophe, which would terminate a single-quoted -Command literal.
  ; A process-scoped environment variable preserves the path as opaque data.
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PROCUREMATE_NSIS_EMBEDDED_HELPER_PATH", "$INSTDIR\resources\camera-helper\ProcureMateCameraHelper.exe").R9'
  ${if} $R9 == 0
    DetailPrint "Could not prepare the exact embedded helper path."
    StrCpy $R9 1
  ${else}
    nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$ErrorActionPreference = 'Stop'; $$targetPath = [Environment]::GetEnvironmentVariable('PROCUREMATE_NSIS_EMBEDDED_HELPER_PATH', 'Process'); if ([string]::IsNullOrEmpty($$targetPath)) { throw 'Embedded helper path was not provided.' }; Get-Process -Name 'ProcureMateCameraHelper' -ErrorAction SilentlyContinue | Where-Object { try { $$_.Path -and [string]::Equals($$_.Path, $$targetPath, [StringComparison]::OrdinalIgnoreCase) } catch { $$false } } | ForEach-Object { Stop-Process -Id $$_.Id -Force }; exit 0"`
    Pop $R9
  ${endIf}
  System::Call 'Kernel32::SetEnvironmentVariable(t, p)i ("PROCUREMATE_NSIS_EMBEDDED_HELPER_PATH", 0).R6'
  ${if} $R9 == 0
    DetailPrint "Stopped only the embedded camera helper path."
  ${else}
    DetailPrint "The exact embedded helper-path stop could not be confirmed."
  ${endIf}

  ; Always retire the standalone Helper boundary too. Its executable lives at
  ; a different path, so a successful embedded-path query says nothing about
  ; whether a crop-era standalone process or scheduled task exists.
  nsExec::ExecToLog `"$SYSDIR\schtasks.exe" /End /TN "ProcureMate Camera Helper"`
  Pop $R9
  nsExec::ExecToLog `"$SYSDIR\schtasks.exe" /Change /TN "ProcureMate Camera Helper" /Disable`
  Pop $R9

  ; A preserved task must not restart the old image-egress runtime between
  ; installation and the desktop's health-gated retirement. COM verification is
  ; locale-independent: a missing task is a safe fresh install; an existing task
  ; must be disabled, while access/probe failures abort the replacement.
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$ErrorActionPreference = 'Stop'; try { $$service = New-Object -ComObject 'Schedule.Service'; $$service.Connect(); $$folder = $$service.GetFolder('\'); try { $$task = $$folder.GetTask('ProcureMate Camera Helper'); if ($$task.Enabled) { exit 1 } else { exit 0 } } catch { $$win32Error = $$_.Exception.HResult -band 0xffff; if ($$win32Error -eq 2) { exit 0 } else { exit 2 } } } catch { exit 2 }"`
  Pop $R9
  ${if} $R9 != 0
    MessageBox MB_ICONSTOP "ProcureMate could not disable the older Camera Helper startup task. Open Task Scheduler, disable ProcureMate Camera Helper, then run this installer again."
    Abort
  ${endIf}

  ReadEnvStr $R8 "USERNAME"
  ${if} $R8 == ""
    MessageBox MB_ICONSTOP "ProcureMate could not identify the current Windows user, so it cannot safely retire the older Camera Helper. Restart Windows and run this installer again."
    Abort
  ${else}
    ; The Windows username-filtered query can stall even when no Helper exists.
    ; Bound a silent taskkill; the independent owner check below still refuses
    ; replacement if any of this user's Helper processes survived.
    nsExec::ExecToLog /TIMEOUT=10000 `"$SYSDIR\taskkill.exe" /F /T /IM "ProcureMateCameraHelper.exe" /FI "USERNAME eq $R8"`
    Pop $R9
  ${endIf}
  ; Do not replace/uninstall while a retired process from this user survives.
  ; Verification is independent of taskkill's localized/non-zero "not found"
  ; result and scopes by the process owner rather than killing a different
  ; signed-in user's ProcureMate session.
  ; A failed owner lookup cannot prove that a surviving Helper belongs to someone else.
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$ErrorActionPreference = 'Stop'; $$identity = [Security.Principal.WindowsIdentity]::GetCurrent(); $$remaining = @(Get-CimInstance -ClassName Win32_Process -Filter \"Name = 'ProcureMateCameraHelper.exe'\" | Where-Object { $$owner = Invoke-CimMethod -InputObject $$_ -MethodName GetOwner; if ($$owner.ReturnValue -ne 0) { exit 2 }; [string]::Equals(\"$$( $$owner.Domain)\$$( $$owner.User)\", $$identity.Name, [StringComparison]::OrdinalIgnoreCase) }); if ($$remaining.Count -ne 0) { exit 1 }"`
  Pop $R9
  ${if} $R9 != 0
    MessageBox MB_ICONSTOP "ProcureMate could not stop the older Camera Helper. Close it in Task Manager or restart Windows, then run this installer again."
    Abort
  ${endIf}
  Sleep 500
!macroend

; Installation and update may stop a legacy Helper, but its registration remains
; until the desktop runtime proves the embedded replacement healthy. A real user
; uninstall has no replacement boundary, so it retires both exact legacy entries.
!macro procuremateRetireLegacyHelperRegistrations
  nsExec::ExecToLog `"$SYSDIR\schtasks.exe" /Delete /TN "ProcureMate Camera Helper" /F`
  Pop $R9

  ; schtasks output and errors are localized. Reopen Task Scheduler through its
  ; COM API and accept only the locale-independent FILE_NOT_FOUND result.
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$ErrorActionPreference = 'Stop'; try { $$service = New-Object -ComObject 'Schedule.Service'; $$service.Connect(); $$folder = $$service.GetFolder('\'); try { $$null = $$folder.GetTask('ProcureMate Camera Helper'); exit 1 } catch { $$win32Error = $$_.Exception.HResult -band 0xffff; if ($$win32Error -eq 2) { exit 0 } else { exit 2 } } } catch { exit 2 }"`
  Pop $R9
  ${if} $R9 != 0
    MessageBox MB_ICONSTOP "ProcureMate could not remove the older Camera Helper startup task. Open Task Scheduler, remove ProcureMate Camera Helper, then run this uninstaller again."
    Abort
  ${endIf}

  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\{8F3B6A21-4C7D-4E52-9B0A-6D2C1E4F7A93}_is1"
!macroend

; Electron owns these exact shell entries. User data and helper state live elsewhere.
!macro procuremateRemoveDesktopShellRegistrations
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.ProcureMate"
  DeleteRegKey HKCU "Software\Classes\procuremate"
!macroend

; electron-builder calls this for a fresh install and before replacing an existing app.
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  !insertmacro procuremateStopEmbeddedHelper
!macroend

; electron-builder calls this from the generated uninstaller, including update uninstalls.
!macro customUnInstall
  !insertmacro procuremateStopEmbeddedHelper
  ; An update invokes the old uninstaller before the replacement starts. Keep
  ; start-at-login and the protocol registration across that handoff; a real
  ; user uninstall still removes both exact desktop-owned entries.
  ${ifNot} ${isUpdated}
    !insertmacro procuremateRetireLegacyHelperRegistrations
    !insertmacro procuremateRemoveDesktopShellRegistrations
  ${endIf}
!macroend
