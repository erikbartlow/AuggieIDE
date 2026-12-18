; CodedThought Auggie IDE — Windows x64 installer.
; Compile with Build-Installer.ps1 (Inno Setup 6.7 or newer).
#ifndef AppVersion
  #error AppVersion must be supplied by Build-Installer.ps1.
#endif
#ifndef PayloadDir
  #error PayloadDir must be supplied by Build-Installer.ps1.
#endif
#ifndef WebView2Bootstrapper
  #error WebView2Bootstrapper must be supplied by Build-Installer.ps1.
#endif
#ifndef InstallerOutputDir
  #error InstallerOutputDir must be supplied by Build-Installer.ps1.
#endif

[Setup]
AppId={{4CB24309-8ADE-4FBE-819D-B0A11AF74FE7}
AppName=Auggie IDE
AppVersion={#AppVersion}
AppPublisher=CodedThought
AppPublisherURL=https://github.com/erikbartlow/AuggieIDE
AppSupportURL=https://github.com/erikbartlow/AuggieIDE/issues
AppUpdatesURL=https://github.com/erikbartlow/AuggieIDE/releases
VersionInfoVersion={#AppVersion}
VersionInfoCompany=CodedThought
VersionInfoDescription=Auggie IDE Setup
DefaultDirName={localappdata}\Programs\CodedThought\AuggieIDE
DefaultGroupName=CodedThought\Auggie IDE
DisableProgramGroupPage=yes
DisableWelcomePage=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19045
OutputDir={#InstallerOutputDir}
OutputBaseFilename=AuggieIDE-Setup-{#AppVersion}-x64
SetupIconFile=..\desktop\AuggieIDE.ico
UninstallDisplayIcon={app}\AuggieIDE.WinForms.exe
UninstallDisplayName=Auggie IDE
LicenseFile=..\LICENSE.md
InfoBeforeFile=setup-info.txt
Compression=lzma2/normal
SolidCompression=yes
CloseApplications=yes
RestartApplications=no
WizardStyle=modern dark includetitlebar
WizardBackColor=#101719
WizardImageBackColor=#172124
WizardSmallImageBackColor=#101719
WizardImageFile=branding\wizard.png
WizardSmallImageFile=branding\header.png

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional shortcuts"; Flags: unchecked

[Files]
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\LICENSE.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#WebView2Bootstrapper}"; DestDir: "{tmp}"; DestName: "MicrosoftEdgeWebview2Setup.exe"; Flags: dontcopy

[Icons]
Name: "{group}\Auggie IDE"; Filename: "{app}\AuggieIDE.WinForms.exe"; WorkingDir: "{app}"
Name: "{group}\Uninstall Auggie IDE"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Auggie IDE"; Filename: "{app}\AuggieIDE.WinForms.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\AuggieIDE.WinForms.exe"; Description: "Launch Auggie IDE"; Flags: nowait postinstall skipifsilent

[Code]
const
  WebView2Client = 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function WebView2VersionExists(RootKey: Integer): Boolean;
var
  Version: String;
begin
  Result := RegQueryStringValue(RootKey, WebView2Client, 'pv', Version)
    and (Version <> '') and (Version <> '0.0.0.0');
end;

function WebView2Installed: Boolean;
begin
  Result := WebView2VersionExists(HKLM32) or WebView2VersionExists(HKLM64)
    or WebView2VersionExists(HKCU32) or WebView2VersionExists(HKCU64);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ExitCode: Integer;
begin
  Result := '';
  if WebView2Installed then
  begin
    Log('Microsoft Edge WebView2 Runtime is already installed.');
    Exit;
  end;

  WizardForm.PreparingLabel.Caption := 'Installing Microsoft Edge WebView2 Runtime...';
  ExtractTemporaryFile('MicrosoftEdgeWebview2Setup.exe');
  if not Exec(ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe'),
    '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) then
  begin
    Result := 'Could not start the Microsoft Edge WebView2 Runtime installer. Install WebView2 and try again.';
    Exit;
  end;

  if not WebView2Installed then
  begin
    Result := 'Microsoft Edge WebView2 Runtime is required. Check your internet connection or install WebView2 manually, then retry. Setup exit code: '
      + IntToStr(ExitCode);
    if ExitCode = 3010 then
      NeedsRestart := True;
  end;
end;
