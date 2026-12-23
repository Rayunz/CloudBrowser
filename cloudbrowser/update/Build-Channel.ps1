param(
    [ValidateRange(1,999999999)][int]$Build = 1,
    [string]$Release = "$PSScriptRoot\..\..\src\out\Release",
    [string]$Output = "$PSScriptRoot\..\..\updates",
    [string]$Channel,
    [switch]$Publish
)

$ErrorActionPreference = 'Stop'
$Release = (Resolve-Path -LiteralPath $Release).Path
$Output = [IO.Path]::GetFullPath($Output)
$version = (Get-Item -LiteralPath "$Release\chrome.exe").VersionInfo.FileVersion
if ($version -notmatch '^\d+\.\d+\.\d+\.\d+$') { throw 'Missing browser version' }
if (!$Channel) { $Channel = [Uri]::new("$Output\").AbsoluteUri }
$uri = [Uri]::new($Channel, [UriKind]::Absolute)
if (($uri.Scheme -ne 'https' -and !$uri.IsFile) -or $uri.IsUnc -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or !$uri.AbsolutePath.EndsWith('/')) {
    throw 'Specify a local folder or HTTPS base URL ending in /'
}
if ($Publish) {
    $null = [IO.Directory]::CreateDirectory($Output)
    $archive = "$Output\CloudBrowser-$version-$Build.zip"
    if (Test-Path -LiteralPath $archive) { throw 'Build already exists. Increment -Build.' }
}

# A dedicated non-exportable signing key stays in this Windows user's CSP.
# Only the public verification parameters are embedded in the portable app.
$config = [Security.Cryptography.CspParameters]::new(24)
$config.KeyContainerName = 'CloudBrowser.Release.win-x64.v1'
$config.Flags = [Security.Cryptography.CspProviderFlags]::UseNonExportableKey
$signer = [Security.Cryptography.RSACryptoServiceProvider]::new(3072, $config)
$signer.PersistKeyInCsp = $true
$temp = Join-Path ([IO.Path]::GetTempPath()) ('opencode\cloud-publish-' + [guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($temp)
try {
    [IO.File]::WriteAllText("$temp\channel", $uri.AbsoluteUri)
    [IO.File]::WriteAllText("$temp\verification-key", $signer.ToXmlString($false))
    $icon = [IO.Path]::GetFullPath("$PSScriptRoot\..\..\src\chrome\app\theme\chromium\win\chromium.ico")
    & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /optimize+ /platform:x64 /codepage:65001 `
      /reference:System.Windows.Forms.dll /reference:System.IO.Compression.dll `
      "/win32icon:$icon" "/resource:$temp\channel,channel" "/resource:$temp\verification-key,verification-key" `
      "/out:$Release\CloudUpdate.exe" "$PSScriptRoot\CloudUpdate.cs"
    if ($LASTEXITCODE) { throw 'CloudUpdate compilation failed' }
    foreach ($helper in 'Google-API.cmd','Google-API.ps1','Gemini-API.cmd','Gemini-API.ps1') {
        Copy-Item -LiteralPath "$PSScriptRoot\..\$helper" -Destination $Release
    }
    Copy-Item -LiteralPath "$PSScriptRoot\..\..\src\LICENSE" -Destination "$Release\LICENSE.chromium.txt"
    Copy-Item -LiteralPath "$PSScriptRoot\..\README.md" -Destination "$Release\CloudBrowser.md"
    Write-Output "Updater: $Release\CloudUpdate.exe ($Channel)"
    if (!$Publish) { return }

    Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
    # Windows resolves chrome_elf.dll through the versioned side-by-side assembly.
    $files = @('chrome.exe',"${version}.manifest",'chrome.dll','chrome_elf.dll','chrome_wer.dll','chrome_100_percent.pak',
        'chrome_200_percent.pak','resources.pak','icudtl.dat','v8_context_snapshot.bin','snapshot_blob.bin',
        'vulkan-1.dll','vk_swiftshader.dll','vk_swiftshader_icd.json','libEGL.dll','libGLESv2.dll',
        'd3dcompiler_47.dll','dxcompiler.dll','msvcp140.dll','msvcp140_atomic_wait.dll','vcruntime140.dll',
        'vcruntime140_1.dll','vccorlib140.dll','eventlog_provider.dll','headless_command_resources.pak',
        'chrome_proxy.exe','chrome_pwa_launcher.exe','notification_helper.exe','LICENSE.chromium.txt',
        'chrome.VisualElementsManifest.xml','Logo.png','SmallLogo.png',
        'CloudBrowser.md','CloudUpdate.exe','Google-API.cmd','Google-API.ps1','Gemini-API.cmd','Gemini-API.ps1')
    foreach ($tree in 'locales','hyphen-data','resources','IwaKeyDistribution','MEIPreload') {
        $files += Get-ChildItem -LiteralPath "$Release\$tree" -File -Recurse |
            Where-Object { $_.Extension -in '.pak','.js','.json','.pb','.hyb' } |
            ForEach-Object { $_.FullName.Substring($Release.Length + 1) }
    }
    [IO.File]::WriteAllText("$temp\CloudBuild.txt", "$Build")
    $zip = [IO.Compression.ZipFile]::Open("$temp\package.zip", [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($file in $files) {
            $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, "$Release\$file", $file.Replace('\','/'), [IO.Compression.CompressionLevel]::Fastest)
        }
        $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, "$temp\CloudBuild.txt", 'CloudBuild.txt')
    } finally { $zip.Dispose() }
    $stream = [IO.File]::OpenRead("$temp\package.zip")
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $digest = [Convert]::ToBase64String($sha.ComputeHash($stream))
        $size = $stream.Length
    } finally { $stream.Dispose(); $sha.Dispose() }
    $line = "CloudBrowser-win-x64|$version|$Build|$size|$digest"
    $signature = [Convert]::ToBase64String($signer.SignData([Text.Encoding]::ASCII.GetBytes($line), 'SHA256'))
    Move-Item -LiteralPath "$temp\package.zip" -Destination $archive
    $manifest = "$Output\stable.txt"
    [IO.File]::WriteAllText("$manifest.new", "$line`n$signature`n", [Text.Encoding]::ASCII)
    if (Test-Path -LiteralPath $manifest) { [IO.File]::Replace("$manifest.new", $manifest, "$manifest.previous") }
    else { [IO.File]::Move("$manifest.new", $manifest) }
    Copy-Item -LiteralPath "$temp\CloudBuild.txt" -Destination $Release
    Write-Output "Published: $archive ($size bytes)"
} finally {
    $signer.Dispose()
    Remove-Item -LiteralPath $temp -Recurse -Force
}
