; 密诀 MantraKey - Windows 桌面助手与浏览器原生更新通道安装器 (Inno Setup 6)
; 无需管理员权限，自动安装至当前用户目录并静默注册 Chrome/Edge Native Messaging Host

#ifndef AppVersion
  #define AppVersion "0.1.7"
#endif
#ifndef SourceDir
  #define SourceDir "..\dist-desktop\staging"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist-desktop"
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename "desktop-setup-windows-x64"
#endif

[Setup]
AppId={{8F6C8A20-3F3E-4C1A-9E67-2A1B5C0E9D41}
AppName=密诀 MantraKey 桌面助手
AppVersion={#AppVersion}
AppPublisher=MantraKey
AppPublisherURL=https://github.com/lylyuanliang/mantra-key
DefaultDirName={localappdata}\Programs\MantraKey
DefaultGroupName=密诀 MantraKey
DisableDirPage=no
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=密诀 MantraKey 桌面助手

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "{#SourceDir}\mantra-desktop.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\mantra-native-proxy.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\org.mantrakey.native_proxy.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\install_host.bat"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\uninstall_host.bat"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\README.txt"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\密诀 MantraKey 桌面助手"; Filename: "{app}\mantra-desktop.exe"

[Run]
Filename: "{app}\mantra-native-proxy.exe"; Parameters: "--register"; Flags: runhidden waituntilterminated; StatusMsg: "正在注册 Chrome / Edge 原生自动更新通道..."

[UninstallRun]
Filename: "{app}\mantra-native-proxy.exe"; Parameters: "--unregister"; Flags: runhidden waituntilterminated; RunOnceId: "UnregisterMantraNativeHost"
