param([string]$Exe = "$PSScriptRoot\..\..\src\out\Release\chrome.exe")
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class TestWindow {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr win, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr win);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern void mouse_event(int flags,int dx,int dy,int data,int extra);
  public static int CurrentPid() { uint pid; GetWindowThreadProcessId(GetForegroundWindow(),out pid);return (int)pid; }
  public static void Keys(byte[] keys) {
    foreach(var key in keys) keybd_event(key,0,0,UIntPtr.Zero);
    for(int i=keys.Length-1; i>=0; --i) keybd_event(keys[i],0,2,UIntPtr.Zero);
  }
  public static void ShiftClick() {
    keybd_event(0x10,0,0,UIntPtr.Zero);
    mouse_event(2,0,0,0,0); mouse_event(4,0,0,0,0);
    keybd_event(0x10,0,2,UIntPtr.Zero);
  }
}
'@
$profile = Join-Path $env:TEMP ('opencode\tab-check-' + [guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($profile)
$fixture = "$profile\test.html"
[IO.File]::WriteAllText($fixture, '<!doctype html><title>Close fixture</title><input autofocus oninput="document.title=`Edited`"><script>onbeforeunload=e=>{e.preventDefault();e.returnValue=true}</script>')
$params = @("--user-data-dir=$profile",'--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-sync','--disable-component-update','--force-renderer-accessibility','--lang=ru','--window-size=1080,760','--host-resolver-rules="MAP * ~NOTFOUND"','--enable-logging',"--log-file=$profile\test.log",'about:blank')
$root = [Windows.Automation.AutomationElement]::RootElement
$desc = [Windows.Automation.TreeScope]::Descendants
$kids = [Windows.Automation.TreeScope]::Children
function By-Type($type) { [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::$type) }
$tab = By-Type 'TabItem'
$button = By-Type 'Button'
$document = By-Type 'Document'
function Wait-For($name, [scriptblock]$test) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($p.HasExited) { throw "Unexpected exit $($p.ExitCode): $name" }
        try { if (& $test) { return } } catch [Windows.Automation.ElementNotAvailableException] {}
        Start-Sleep -Milliseconds 100
    } while ($timer.Elapsed.TotalSeconds -lt 9)
    throw "Timeout: $name"
}
function Focus-Test {
    if ([TestWindow]::CurrentPid() -ne $p.Id) {
        $win.FindFirst($desc, (By-Type 'Edit')).SetFocus()
    }
    Wait-For 'test browser focus' {
        if ([TestWindow]::CurrentPid() -ne $p.Id) { $null=[TestWindow]::SetForegroundWindow($p.MainWindowHandle) }
        [TestWindow]::CurrentPid() -eq $p.Id
    }
}
function Send-Keys([byte[]]$keys) { Focus-Test
    [TestWindow]::Keys($keys) }
# UI Automation can briefly return zero tabs while navigation replaces a
# document. Preserve the empty array so Wait-For can retry instead of indexing null.
function Tabs { ,@($win.FindAll($desc, $tab)) }
function Wait-Home {
    Wait-For 'one Cloud Home tab' { (Tabs).Count -eq 1 -and ($win.FindAll($desc,$button) | Where-Object { $_.Current.Name -eq 'Импорт из Chrome' }) }
}
function Open-Blank {
    Send-Keys @(17,76)
    [Windows.Forms.SendKeys]::SendWait('about:blank{ENTER}')
    Wait-For 'blank' { (Tabs)[0].Current.Name -match 'about:blank' }
}
function Has-Dialog {
    foreach ($w in $root.FindAll($kids,$owner)) {
        foreach ($b in $w.FindAll($desc,$button)) {
            if ($b.Current.Name -match '^(Отмена|Cancel)$' -and !$b.Current.IsOffscreen) { return $true }
        }
    }
    return $false
}
$p = Start-Process -FilePath $Exe -ArgumentList $params -PassThru
$null=$p.Handle
try {
    Wait-For 'main window' { $p.Refresh(); $p.MainWindowHandle.ToInt64() -ne 0 }
    $win = [Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
    $owner = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty,[int]$p.Id)
    Wait-For 'initial tab' { (Tabs).Count -eq 1 -and (Tabs)[0].Current.Name -match 'about:blank' }
    Write-Host 'Foreground:' ([TestWindow]::CurrentPid()) ([TestWindow]::GetForegroundWindow()) 'Test:' $p.Id $p.MainWindowHandle
    Send-Keys @(17,87)
    Wait-Home
    Write-Host 'Ctrl+W -> Cloud Home OK'
    Open-Blank
    $close = (Tabs)[0].FindAll($desc,$button) | Where-Object { $_.Current.Name -match 'Закрыть|Close' } | Select-Object -First 1
    if (!$close) { throw 'No tab close button' }
    $close.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    Wait-Home
    Write-Host 'Tab close button -> Cloud Home OK'
    Send-Keys @(18,16,78)
    Wait-For 'two visible split documents' { @($win.FindAll($desc,$document) | Where-Object { !$_.Current.IsOffscreen -and $_.Current.BoundingRectangle.Width -gt 200 }).Count -eq 2 }
    Send-Keys @(18,16,78)
    Wait-For 'separate tabs' { (Tabs).Count -eq 2 -and @($win.FindAll($desc,$document) | Where-Object { !$_.Current.IsOffscreen -and $_.Current.BoundingRectangle.Width -gt 200 }).Count -eq 1 }
    Write-Host 'Alt+Shift+N split and separate OK'
    $r = (Tabs)[0].Current.BoundingRectangle
    $previous = [Windows.Forms.Cursor]::Position
    try {
        Focus-Test
        [Windows.Forms.Cursor]::Position = [Drawing.Point]::new([int]($r.X+$r.Width/2),[int]($r.Y+$r.Height/2))
        [TestWindow]::ShiftClick()
    } finally { [Windows.Forms.Cursor]::Position=$previous }
    Wait-For 'two selected tabs' { @((Tabs) | Where-Object { $_.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected }).Count -eq 2 }
    Send-Keys @(17,87)
    Wait-Home
    Write-Host 'Multi-selection close OK'
    Send-Keys @(17,76)
    [Windows.Forms.SendKeys]::SendWait(([Uri]::new($fixture).AbsoluteUri + '{ENTER}'))
    Wait-For 'beforeunload fixture' { (Tabs)[0].Current.Name -match 'Close fixture' }
    Send-Keys @(88)
    Wait-For 'user interaction' { (Tabs)[0].Current.Name -match 'Edited' }
    Send-Keys @(17,87)
    Wait-For 'beforeunload prompt' { Has-Dialog }
    Send-Keys @(27)
    Wait-For 'cancelled' { !(Has-Dialog) -and (Tabs).Count -eq 1 -and (Tabs)[0].Current.Name -match 'Edited' }
    Send-Keys @(17,87)
    Wait-For 'beforeunload retry' { Has-Dialog }
    Send-Keys @(13)
    Wait-Home
    Write-Host 'beforeunload cancel and accept OK'
    Send-Keys @(17,78)
    Wait-For 'second browser window' {
        $script:second = $root.FindAll($kids,$owner) | Where-Object {
            $_.Current.NativeWindowHandle -ne $win.Current.NativeWindowHandle -and
            $_.Current.ClassName -eq 'Chrome_WidgetWin_1' -and $_.FindFirst($desc,$tab)
        } | Select-Object -First 1
        $null -ne $script:second
    }
    $corner = $second.Current.BoundingRectangle
    $cross = $second.FindAll($desc,$button) | Where-Object {
        $_.Current.Name -match '^(Закрыть|Close)$' -and
        $_.Current.BoundingRectangle.Right -gt $corner.Right - 32 -and
        $_.Current.BoundingRectangle.Top -lt $corner.Top + 32
    } | Select-Object -First 1
    if (!$cross) { throw 'No window close button' }
    $handle = $second.Current.NativeWindowHandle
    $cross.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    Wait-For 'window close button' { !($root.FindAll($kids,$owner) | Where-Object { $_.Current.NativeWindowHandle -eq $handle }) }
    Wait-Home
    Write-Host 'Window close button closed just the second window'
    Send-Keys @(18,115)
    if (!$p.WaitForExit(12000) -or $p.ExitCode -ne 0) { throw 'Alt+F4 failed' }
    Write-Host 'Alt+F4 closed window cleanly'
    # Crashpad can release the inherited log handle after the browser exits.
    for ($attempt = 0; Test-Path -LiteralPath $profile; $attempt++) {
        try { Remove-Item -LiteralPath $profile -Recurse -Force }
        catch [IO.IOException] {
            if ($attempt -ge 20) { throw }
            Start-Sleep -Milliseconds 250
        }
    }
} catch {
    Write-Host "Profile: $profile"
    if (!$p.HasExited -and $win) {
        $win.FindAll($desc,[Windows.Automation.Condition]::TrueCondition) | Where-Object { !$_.Current.IsOffscreen -and $_.Current.Name } | Select-Object -First 55 | ForEach-Object { Write-Host $_.Current.ControlType.ProgrammaticName $_.Current.Name }
    }
    throw
} finally {
    if (!$p.HasExited) { $null=$p.CloseMainWindow(); if (!$p.WaitForExit(5000)) { $p.Kill() } }
}
