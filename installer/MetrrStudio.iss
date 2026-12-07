; Metrr Studio installer (Inno Setup 6 or 7)
; Normally compiled by build-installer.ps1, which passes AppVersion, AppBuild and SourceDir.

#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif
#ifndef AppBuild
  #define AppBuild "00000000"
#endif
#ifndef SourceDir
  #define SourceDir "..\dist\win-unpacked"
#endif

#define AppName "Metrr Studio"
#define AppExe "MetrrStudio.exe"
#define AppPublisher "resrge"
#define AppURL "https://metrrstudio.com"
#define AppUserModel "com.resrge.metrrstudio"

[Setup]
; Keep this AppId the same forever so upgrades replace the old install
AppId={{7A6A0714-C30F-4D08-9E4B-30FD4D26513F}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} v{#AppVersion} build {#AppBuild}
VersionInfoVersion={#AppVersion}.0
VersionInfoProductTextVersion=v{#AppVersion} build {#AppBuild}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppURL}
AppSupportURL={#AppURL}
AppUpdatesURL={#AppURL}
; Full install into C:\Program Files\Metrr Studio (asks for admin)
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
PrivilegesRequired=admin
; Show the full wizard: Welcome -> Install folder -> Start Menu folder -> Options -> Ready -> Finish
DisableWelcomePage=no
DisableDirPage=no
DisableProgramGroupPage=no
DisableReadyPage=no
AllowNoIcons=yes
UsePreviousAppDir=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
; Window and display capture need Windows 10 version 1903 or newer
MinVersion=10.0.18362
OutputDir=Output
OutputBaseFilename=MetrrStudio-Setup-{#AppVersion}-build{#AppBuild}
SetupIconFile=..\assets\icon.ico
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
; AppUserModelID matches the app so Windows groups its taskbar button and notifications
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExe}"; AppUserModelID: "{#AppUserModel}"
Name: "{group}\Uninstall {#AppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon; AppUserModelID: "{#AppUserModel}"

[Run]
; The virtual camera (Windows 11): register its DLL so Windows' camera service can load it
Filename: "{sys}\regsvr32.exe"; Parameters: "/s ""{app}\resources\app.asar.unpacked\engine\metrr_vcam.dll"""; Flags: runhidden; Check: VcamPresent; StatusMsg: "Setting up the virtual camera..."
; Normal install: optional "Launch Metrr Studio" checkbox on the last page
Filename: "{app}\{#AppExe}"; Description: "{cm:LaunchProgram,{#AppName}}"; Flags: nowait postinstall skipifsilent
; In-app update (silent install with /RELAUNCH): reopen Metrr Studio when done
Filename: "{app}\{#AppExe}"; Flags: nowait runasoriginaluser; Check: ShouldRelaunch

[UninstallRun]
Filename: "{sys}\taskkill.exe"; Parameters: "/IM {#AppExe} /F"; Flags: runhidden; RunOnceId: "StopMetrrStudio"
Filename: "{sys}\regsvr32.exe"; Parameters: "/u /s ""{app}\resources\app.asar.unpacked\engine\metrr_vcam.dll"""; Flags: runhidden; RunOnceId: "UnregisterVcam"

[UninstallDelete]
; Settings, scenes and the stream key live in %APPDATA%\Metrr Studio and recordings in your
; Videos folder; neither is touched. Only leftovers in the install folder are removed.
Type: filesandordirs; Name: "{app}"

[Code]
// The virtual camera DLL is in this build (it's skipped if it didn't compile).
function VcamPresent: Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\resources\app.asar.unpacked\engine\metrr_vcam.dll'));
end;

function ShouldRelaunch: Boolean;
begin
  Result := WizardSilent and (Pos('/RELAUNCH', Uppercase(GetCmdTail)) > 0);
end;

// True while MetrrStudio.exe is running (tasklist | find, exit code 0 = found).
function MetrrRunning: Boolean;
var
  ResultCode: Integer;
begin
  Result := Exec(ExpandConstant('{cmd}'), '/C tasklist /FI "IMAGENAME eq {#AppExe}" /NH | find /I "{#AppExe}" >nul', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
end;

// Make sure Metrr Studio is closed so its files (and the engine DLLs) can be replaced.
// The in-app updater starts this installer and then quits properly (saving scenes, finishing
// recordings, releasing cameras), so give that up to 30 seconds before closing it by force.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode, Waited: Integer;
begin
  Waited := 0;
  while MetrrRunning and (Waited < 30000) do
  begin
    Sleep(500);
    Waited := Waited + 500;
  end;
  if MetrrRunning then
  begin
    Log('Metrr Studio still running after 30 s: closing it.');
    Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM {#AppExe} /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Sleep(800);
  end;
  Result := '';
end;
