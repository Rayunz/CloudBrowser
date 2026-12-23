param(
    [string]$Source = "$PSScriptRoot\src",
    [switch]$Check
)

# Run after gclient sync --nohooks and before gclient runhooks. Work only in
# the supplied checkout; neither its index nor its remotes need to be changed.
$ErrorActionPreference = 'Stop'
$Source = (Resolve-Path -LiteralPath $Source).ProviderPath
$base = 'd5259508ce2741a8a95a777bc5322901f84ffbf2'
$revision = git -C $Source rev-parse --verify HEAD
if ($LASTEXITCODE -or $revision -ne $base) {
    throw "Expected Chromium 159.0.8154.113 at $base in $Source"
}
$patch = Join-Path $PSScriptRoot 'chromium.patch'
$overlay = Join-Path $PSScriptRoot 'overlay'
$files = @(Get-ChildItem -LiteralPath $overlay -File -Recurse)
if (!$files.Count) { throw 'Missing overlay files' }
$copies = foreach ($file in $files) {
    $relative = $file.FullName.Substring($overlay.Length + 1)
    [pscustomobject]@{ From = $file.FullName; To = Join-Path $Source $relative }
}
$copies += [pscustomobject]@{ From = "$PSScriptRoot\args.gn"; To = "$Source\out\Release\args.gn" }
foreach ($item in $copies) {
    if (!(Test-Path -LiteralPath $item.From -PathType Leaf)) { throw "Missing file: $($item.From)" }
    if (Test-Path -LiteralPath $item.To) { throw "Would overwrite: $($item.To). Use a fresh checkout." }
}
git -C $Source apply --check --index $patch
if ($LASTEXITCODE) { throw 'The patch does not apply cleanly to the checkout and index.' }
if ($Check) { Write-Output 'Base revision, patch and overlay destinations OK'; return }

git -C $Source apply $patch
if ($LASTEXITCODE) { throw 'Chromium patch failed' }
foreach ($item in $copies) {
    $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($item.To))
    [IO.File]::Copy($item.From, $item.To, $false)
}
Write-Output "Applied CloudBrowser to $Source ($($files.Count) new source files and out\Release\args.gn)."
