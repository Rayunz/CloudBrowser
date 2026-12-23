param(
    [string]$Release = "$PSScriptRoot\..\..\src\out\Release",
    [string]$LocalChannel
)

# For an HTTPS build, pass the directory published by Build-Channel.ps1 -Output
# as -LocalChannel. Only the disposable installation is updated.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$Release = (Resolve-Path -LiteralPath $Release).ProviderPath
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class UpdateDialog {
    [DllImport("user32.dll", EntryPoint="PostMessageW")]
    static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
    public static bool Click(int button) {
        return PostMessage(new IntPtr(button), 0x00F5 /* BM_CLICK */, IntPtr.Zero, IntPtr.Zero);
    }
}
'@
$root = [Windows.Automation.AutomationElement]::RootElement
$kids = [Windows.Automation.TreeScope]::Children
$desc = [Windows.Automation.TreeScope]::Descendants
$temp = Join-Path $env:TEMP ('opencode\update-check-' + [guid]::NewGuid().ToString('N'))
$work = Join-Path $temp 'install'
$null = [IO.Directory]::CreateDirectory($work)
$updater = "$work\CloudUpdate.exe"

function Read-UpdaterResource($assembly, [string]$name) {
    $stream = $assembly.GetManifestResourceStream($name)
    if (!$stream) { throw "Missing updater resource: $name" }
    $reader = [IO.StreamReader]::new($stream)
    try { return $reader.ReadToEnd().Trim() } finally { $reader.Dispose() }
}

function Initialize-Updater([string]$version, [string]$build) {
    $bytes = [IO.File]::ReadAllBytes("$Release\CloudUpdate.exe")
    $assembly = [Reflection.Assembly]::Load($bytes)
    if (!$LocalChannel) {
        $uri = [Uri]::new((Read-UpdaterResource $assembly 'channel'), [UriKind]::Absolute)
        if (!$uri.IsFile -or $uri.IsUnc) { throw 'Pass -LocalChannel <published directory> for an HTTPS build' }
        [IO.File]::WriteAllBytes($updater, $bytes)
        return
    }

    # Snapshot just the expected signed release, apart from the installation.
    $source = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($LocalChannel)
    $uri = [Uri]::new($source, [UriKind]::Absolute)
    if (!$uri.IsFile -or $uri.IsUnc) { throw 'LocalChannel must be a local directory' }
    $snapshot = "$temp\updates"
    $null = [IO.Directory]::CreateDirectory($snapshot)
    Copy-Item -LiteralPath "$source\stable.txt","$source\CloudBrowser-$version-$build.zip" -Destination $snapshot

    # Reuse the shipped public key and the production source, changing only the embedded channel.
    [IO.File]::WriteAllText("$temp\channel", [Uri]::new("$snapshot\").AbsoluteUri)
    [IO.File]::WriteAllText("$temp\verification-key", (Read-UpdaterResource $assembly 'verification-key'))
    & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /optimize+ /platform:x64 /codepage:65001 `
      /reference:System.Windows.Forms.dll /reference:System.IO.Compression.dll `
      "/resource:$temp\channel,channel" "/resource:$temp\verification-key,verification-key" `
      "/out:$updater" "$PSScriptRoot\..\update\CloudUpdate.cs"
    if ($LASTEXITCODE) { throw 'Local updater compilation failed' }
}

function Respond($process, $message, [string]$buttonId) {
    $owner = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$process.Id)
    # Standard Win32 MessageBox children can all be reported as ControlType.Pane.
    $text = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ClassNameProperty, 'Static')
    $id = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty, $buttonId)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($process.HasExited) { throw "Exited $($process.ExitCode) while waiting for $message" }
        try {
            foreach ($window in $root.FindAll($kids, $owner)) {
                $shown = ($window.FindAll($desc, $text) | ForEach-Object { $_.Current.Name }) -join ' '
                if (!$shown.Contains($message)) { continue }
                $button = $window.FindFirst($desc, $id)
                # A message box with only OK can use IDCANCEL instead of IDOK.
                if (!$button -and $buttonId -eq '1') {
                    $buttons = $window.FindAll($desc, [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ClassNameProperty, 'Button'))
                    if ($buttons.Count -eq 1) { $button = $buttons[0] }
                }
                if ($button -and $button.Current.ClassName -eq 'Button') {
                    if (![UpdateDialog]::Click($button.Current.NativeWindowHandle)) { throw 'MessageBox click failed' }
                    return
                }
            }
        } catch [Windows.Automation.ElementNotAvailableException] {}
        Start-Sleep -Milliseconds 120
    } while ($timer.Elapsed.TotalSeconds -lt 45)
    throw "Timeout: $message / $buttonId. Last dialog: $shown"
}

function Check-Update($expected, [int]$code, [switch]$Current) {
    $p = Start-Process -FilePath $updater -ArgumentList '--check' -PassThru
    $null = $p.Handle
    try {
        if (!$Current) { Respond $p 'Загрузить CloudBrowser' 6 }
        Respond $p $expected 1
        if (!$p.WaitForExit(10000) -or $p.ExitCode -ne $code) { throw "Unexpected exit: $($p.ExitCode)" }
    } finally {
        if (!$p.HasExited) { $p.Kill(); $p.WaitForExit() }
    }
    if (Get-ChildItem -LiteralPath $work -Directory -Force | Where-Object { $_.Name -match '^\.(backup|update)-' }) {
        throw 'Unfinished installation'
    }
}

try {
    $version = (Get-Item -LiteralPath "$Release\chrome.exe").VersionInfo.FileVersion
    $build = [IO.File]::ReadAllText("$Release\CloudBuild.txt").Trim()
    if ($version -notmatch '^\d+\.\d+\.\d+\.\d+$' -or $build -notmatch '^[1-9][0-9]{0,8}$') { throw 'Invalid release version or build' }
    Initialize-Updater $version $build
    $updaterHash = (Get-FileHash -LiteralPath $updater).Hash
    Copy-Item -LiteralPath "$Release\chrome.exe" -Destination $work
    [IO.File]::WriteAllText("$work\CloudBuild.txt", ([int]$build - 1).ToString())
    $check = Start-Process -FilePath $updater -ArgumentList '--verify' -PassThru -Wait
    if ($check.ExitCode -ne 0) { throw "Package validation failed: $($check.ExitCode)" }
    Write-Host 'Signed manifest, package hash, browser versions and resources OK'

    [IO.File]::WriteAllText("$work\chrome.dll", 'previous DLL')
    [IO.File]::WriteAllText("$work\resources.pak", 'previous resources')
    [IO.File]::WriteAllText("$work\unrelated.txt", 'keep')
    $originalAcl = (Get-Acl -LiteralPath "$work\unrelated.txt").Sddl
    $null = [IO.Directory]::CreateDirectory("$work\locales")
    [IO.File]::WriteAllText("$work\locales\unrelated.pak", 'keep')
    $originalPakAcl = (Get-Acl -LiteralPath "$work\locales\unrelated.pak").Sddl
    $lock = [IO.File]::Open("$work\resources.pak", 'Open', 'Read', 'None')
    try { Check-Update 'Не удалось обновить' 1 } finally { $lock.Dispose() }
    if ([IO.File]::ReadAllText("$work\chrome.dll") -ne 'previous DLL' -or
        [IO.File]::ReadAllText("$work\resources.pak") -ne 'previous resources' -or
        !(Test-Path -LiteralPath "$work\chrome.exe") -or (Test-Path -LiteralPath "$work\chrome_elf.dll")) {
        throw 'Rollback failed'
    }
    Write-Host 'Mid-install file lock: old files restored, new files rolled back'
    Check-Update 'Обновление установлено' 0
    if ((Get-FileHash -LiteralPath $updater).Hash -ne $updaterHash) { throw 'Updater was replaced during installation' }
    Check-Update 'Установлена актуальная версия' 0 -Current
    foreach ($file in 'chrome.exe',"${version}.manifest",'chrome.dll','resources.pak','locales\ru.pak','CloudBuild.txt') {
        if ((Get-FileHash -LiteralPath "$work\$file").Hash -ne (Get-FileHash -LiteralPath "$Release\$file").Hash) {
            throw "Installed file mismatch: $file"
        }
    }
    if ([IO.File]::ReadAllText("$work\unrelated.txt") -ne 'keep') { throw 'Unrelated file modified' }
    Write-Host 'Update installed, version check and file comparison OK'
    & "$PSScriptRoot\..\..\src\third_party\node\win\node.exe" "$PSScriptRoot\home.mjs" "$work\chrome.exe"
    if ($LASTEXITCODE) { throw 'Portable browser did not pass integration checks' }
    if ((Get-Acl -LiteralPath "$work\unrelated.txt").Sddl -ne $originalAcl) { throw 'Unrelated file permissions changed' }
    if ((Get-Acl -LiteralPath "$work\locales\unrelated.pak").Sddl -ne $originalPakAcl) { throw 'Unrelated locale permissions changed' }
    foreach ($folder in $work,"$work\locales") {
        $acl = (Get-Acl -LiteralPath $folder).GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])
        $allowed = [Security.AccessControl.FileSystemRights]'Traverse, ReadAttributes, Synchronize'
        foreach ($rule in $acl | Where-Object { $_.IdentityReference.Value -like 'S-1-15-3-*' }) {
            if ($rule.InheritanceFlags -ne 'None' -or ($rule.FileSystemRights -band $allowed) -ne $rule.FileSystemRights) {
                throw "Excess directory permissions: $folder"
            }
        }
    }
    Write-Host 'Network sandbox active, no inherited grants or unrelated file permission changes'
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force
}
