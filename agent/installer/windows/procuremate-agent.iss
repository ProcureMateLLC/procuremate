; Inno Setup script for the ProcureMate Camera Helper.
;
; Per-user install: the helper starts at sign-in so its status window always
; belongs to the signed-in desktop session.
;
; Autostart is a per-user Scheduled Task, not a Startup-folder shortcut. A shortcut
; starts the helper exactly once and never notices it die; the task restarts it on
; failure, which is the difference between a crash costing minutes and costing a day
; of unmonitored shelves. It stays LeastPrivilege so this remains a no-admin install.
;
; Compile with:  ISCC.exe installer\windows\procuremate-agent.iss
; build.ps1 does this automatically when ISCC is on PATH.

#define AppName        "ProcureMate Camera Helper"
#ifndef AppVersion
  #define AppVersion   "0.0.0"
#endif
#define AppPublisher   "ProcureMate"
#define AppExe         "ProcureMateCameraHelper.exe"

[Setup]
AppId={{8F3B6A21-4C7D-4E52-9B0A-6D2C1E4F7A93}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL=https://www.procuremateai.com
DefaultDirName={localappdata}\Programs\ProcureMate\CameraHelper
DefaultGroupName=ProcureMate
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\..\dist
OutputBaseFilename=ProcureMateCameraHelper-Setup
SetupIconFile=procuremate.ico
UninstallDisplayIcon={app}\{#AppExe}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
; The Helper owns no unsaved document state. During an in-app update the old
; process may still be finishing its graceful shutdown when Setup reaches the
; file-copy phase, so Restart Manager must be allowed to finish closing it.
CloseApplications=force
RestartApplications=no
; The agent is 64-bit only (PyInstaller builds for the host arch).
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "startupicon"; Description: "Start the Camera Helper automatically when I sign in"; GroupDescription: "Startup"
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Shortcuts"; Flags: unchecked

[Files]
; PyInstaller's onedir payload is installed as a normal application directory.
; The installer remains the single file users download, while the Helper no
; longer has to unpack python312.dll into %TEMP% on every launch.
Source: "..\..\dist\ProcureMateCameraHelper\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "register-startup-task.ps1"; Flags: dontcopy

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon

[Run]
; Launch after an interactive install and after a silent in-place update. A
; clean silent install (CI/admin deployment) stays quiet.
Filename: "{app}\{#AppExe}"; Description: "Start {#AppName} now"; Flags: nowait postinstall; Check: ShouldLaunchHelper

[Code]

var
  ExistingInstallDetected: Boolean;

function InitializeSetup(): Boolean;
begin
  ExistingInstallDetected := FileExists(
    ExpandConstant('{localappdata}\Programs\ProcureMate\CameraHelper\{#AppExe}')
  );
  Result := True;
end;

function ShouldLaunchHelper(): Boolean;
begin
  Result := (not WizardSilent) or ExistingInstallDetected;
end;

{ Run the autostart registration script. PowerShell owns this rather than schtasks
  because Register-ScheduledTask sets restart-on-failure directly, with no XML file
  and no UTF-16 encoding trap. -ExecutionPolicy Bypass applies to this process only
  and needs no admin. }
function RunStartupTaskScript(const ExtraArgs: String): Boolean;
var
  ResultCode: Integer;
  ScriptPath: String;
begin
  ExtractTemporaryFile('register-startup-task.ps1');
  ScriptPath := ExpandConstant('{tmp}\register-startup-task.ps1');
  Result := Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ScriptPath + '"'
      + ' -ExePath "' + ExpandConstant('{app}\{#AppExe}') + '"' + ExtraArgs,
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep = ssPostInstall) and IsTaskSelected('startupicon') then
  begin
    if not RunStartupTaskScript('') then
      { Never fail the install over autostart — the helper still runs, it just will
        not come back by itself. Say so plainly rather than failing silently. }
      MsgBox('ProcureMate installed, but automatic startup could not be enabled.' #13#10
        + 'Open the Camera Helper yourself after signing in, or re-run this installer.',
        mbInformation, MB_OK);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  ResultCode: Integer;
begin
  if CurUninstallStep = usUninstall then
    { The uninstaller cannot use ExtractTemporaryFile, so remove the task directly. }
    Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
      '-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command '
        + '"Unregister-ScheduledTask -TaskName ''ProcureMate Camera Helper'' '
        + '-Confirm:$false -ErrorAction SilentlyContinue"',
      '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;
