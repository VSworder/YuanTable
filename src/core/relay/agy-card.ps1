# Adapted from YuanRelay (ProjectYuan).
<#
MIT License

Copyright (c) 2026 ProjectYuan contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
#>
param([switch]$NativeReview)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
function Find-Controls($root,$kind) {
    $root.FindAll($S::Descendants,[Windows.Automation.PropertyCondition]::new($A::ControlTypeProperty,$kind))
}
function Get-Identity($e) { $e.GetRuntimeId() -join '.' }
function Get-Selection($radios) {
    ($radios | ForEach-Object { $_.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected }) -join ','
}
# A probe holds the mutex until YuanTable releases the card or closes stdin.
# A separate, explicit locate request is the only way to change the page.
function Get-Window {
    $windows = @(Get-Process -Name Antigravity | Where-Object { $_.MainWindowHandle -ne 0 })
    if ($windows.Count -ne 1) { throw 'window' }
    return $A::FromHandle($windows[0].MainWindowHandle)
}
function Assert-VisibleWindow {
    $win = Get-Window
    if ($win.Current.ProcessId -ne $nav.process -or (Get-Identity $win) -cne $nav.identity) { throw 'changed' }
    # A minimized Chromium window can keep exposing a cached accessibility tree.
    if ($nav.window.Current.WindowVisualState -eq [Windows.Automation.WindowVisualState]::Minimized -or
        $win.Current.IsOffscreen) { throw 'hidden' }
}
function Get-Page {
    Assert-VisibleWindow
    $pages = @(foreach ($doc in (Find-Controls $nav.win $T::Document)) {
        $p = $null
        if (!$doc.Current.IsOffscreen -and $doc.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$p) -and
            $p.Current.Value -cmatch '\A(http://127\.0\.0\.1:([0-9]+))(/(?:c/[0-9a-f-]{36})?)(?:\?[^#\r\n]*)?\z') {
            @{ origin=$Matches[1]; port=$Matches[2]; route=$Matches[3]; url=$Matches[0]; doc=$doc }
        }
    })
    if ($pages.Count -eq 1) { return $pages[0] }
}
function Wait-Page {
    foreach ($i in 1..8) {
        $page = Get-Page
        if ($page) { return $page }
        Start-Sleep -Milliseconds 200
    }
    throw 'route'
}
function Assert-CanLeave($page) {
    $current = Get-Page
    if (!$current -or $current.url -cne $page.url -or (Get-Identity $current.doc) -cne (Get-Identity $page.doc)) {
        throw 'interrupted'
    }
    if (@(Find-Controls $current.doc $T::RadioButton).Count -or
        @(Find-Controls $current.doc $T::Button | Where-Object { $_.Current.Name -cmatch '^(Submit|提交)(?:\s+↵)?$' }).Count) {
        throw 'busy'
    }
    $focus = $A::FocusedElement
    if (!$nav.min -and $focus -and $focus.Current.ProcessId -eq $current.doc.Current.ProcessId) { throw 'active' }
}
function Focus-TargetWindow {
    if ($req.action -cne 'locate') { throw 'input' }
    $page = Get-Page
    if (!$page -or $page.route -cne $nav.target) { throw 'interrupted' }
    # Chromium can expose a non-focusable top-level window. Only the
    # verified conversation document is an alternative, never a card control.
    $target = if ($nav.win.Current.IsKeyboardFocusable) { $nav.win }
              elseif ($page.doc.Current.IsKeyboardFocusable) { $page.doc }
              else { throw 'disabled' }
    $target.SetFocus()
    $current = Get-Page
    if (!$current -or $current.url -cne $page.url) { throw 'interrupted' }
    $focus = $A::FocusedElement
    $walker = [Windows.Automation.TreeWalker]::RawViewWalker
    for ($i=0; $focus -and $i -lt 64; $i++) {
        if ((Get-Identity $focus) -ceq $nav.identity) { return }
        $focus = $walker.GetParent($focus)
    }
    throw 'interrupted'
}
function Invoke-Locate {
    if ($req.action -cne 'locate') { throw 'input' }
    if ($nav.min) {
        $nav.window.SetWindowVisualState([Windows.Automation.WindowVisualState]::Normal)
        Start-Sleep -Milliseconds 900
    }
    $page = Wait-Page
    if ($page.route -ceq $nav.target) { Focus-TargetWindow; return }
    Assert-CanLeave $page
    $pattern = '\A' + [regex]::Escape($page.origin + $nav.target) + '(?:\?[^#\r\n]*)?\z'
    foreach ($i in 1..6) {
        $links = @(Find-Controls $page.doc $T::Hyperlink | Where-Object {
            $p = $null
            $_.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$p) -and $p.Current.Value -cmatch $pattern
        })
        if ($links.Count -or (Get-Page).url -cne $page.url) { break }
        Start-Sleep -Milliseconds 250
    }
    if ($links.Count -ne 1) { throw 'link' }
    Assert-CanLeave $page
    $link = $links[0]
    if (!$link.Current.IsEnabled -or
        $link.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value -cnotmatch $pattern) { throw 'link' }
    $link.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    foreach ($i in 1..20) {
        Start-Sleep -Milliseconds 180
        $current = Get-Page
        if (!$current -or $current.url -ceq $page.url) { continue }
        if ($current.origin -cne $page.origin -or $current.route -cne $nav.target) { throw 'interrupted' }
        Focus-TargetWindow
        return
    }
    throw 'timeout'
}
function Get-Card {
    $page = Get-Page
    if (!$page -or $page.route -cne $nav.target -or $page.url -cne $nav.url) { throw 'route' }
    $doc = $page.doc
    $r = @(Find-Controls $doc $T::RadioButton)
    $b = @(Find-Controls $doc $T::Button | Where-Object { $_.Current.Name -cmatch '^(Submit|提交)(?:\s+↵)?$' })
    if ($r.Count -ne 4 -or $b.Count -ne 1 -or
        $r[0].Current.Name -cnotin @('1 Yes, allow this time','1 是，仅本次允许') -or
        ![string]::Equals($r[1].Current.Name, ("2 Yes, and always allow '" + $req.command + "' in this conversation"), [StringComparison]::Ordinal) -or
        ![string]::Equals($r[2].Current.Name, ("3 Yes, and always allow '" + $req.command + "'"), [StringComparison]::Ordinal) -or
        $r[3].Current.Name -cnotmatch '^4 (No|否) ') { throw 'options' }
    # The reason field and No are siblings. Pin both to the same option
    # and verify the four option groups share the Submit button's parent.
    $walker = [Windows.Automation.TreeWalker]::RawViewWalker
    $panel = $walker.GetParent($b[0])
    $row = $walker.GetParent($r[3])
    foreach ($option in $r) {
        $group = $walker.GetParent($option)
        if ((Get-Identity ($walker.GetParent($group))) -cne (Get-Identity $panel)) { throw 'panel' }
    }
    $edit = @(Find-Controls $row $T::Edit)
    if ($edit.Count -ne 1) { throw 'edit' }
    $nodes = @($doc,$panel) + $r + $edit + $b
    foreach ($e in $nodes) { if ($e.Current.IsOffscreen) { throw 'hidden' } }
    # Preserve the nine-part opaque key format. Bind both workers to the
    # same top-level window and loopback origin as well as the same controls.
    $windowKey = "$($nav.process).$($nav.identity).$($page.port)"
    $key = (@($windowKey) + @($nodes | ForEach-Object { Get-Identity $_ })) -join '/'
    return @{ key=$key; radios=$r; submit=$b[0]; reasonEdit=$edit[0]; value=$edit[0].GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern) }
}
function Wait-Card {
    $previous = $null
    foreach ($i in 1..14) {
        try {
            $candidate = Get-Card
            if ($candidate.key -ceq $previous) { return $candidate }
            $previous = $candidate.key
        } catch {
            if ($_.Exception.Message -in @('window','route','hidden','changed')) { throw }
            $previous = $null
            if ($i -eq 14) { throw }
        }
        Start-Sleep -Milliseconds 300
    }
    throw 'unstable'
}
function Assert-Card($card,$selection,$reason) {
    if ($card.key -cne $req.key -or (Get-Selection $card.radios) -cne $selection -or
        $card.value.Current.Value -cne $reason -or !$card.submit.Current.IsEnabled) { throw 'changed' }
    Assert-VisibleWindow
}
# The managed UIA client's action methods can implicitly activate a background
# window. Use IUIAutomation2 for all decision writes, including No and its
# reason. Load the installed Windows type library in memory, without registration.
function Initialize-ReviewClient {
    if (!$script:reviewClient) {
        if (!('TableReviewClient' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public sealed class TableReviewClient : ITypeLibImporterNotifySink {
    [DllImport("oleaut32.dll", CharSet=CharSet.Unicode, PreserveSig=false)]
    private static extern void LoadTypeLibEx(string file, int mode, out ITypeLib lib);
    public void ReportEvent(ImporterEventKind kind, int code, string message) {
        if (kind == ImporterEventKind.ERROR_REFTOINVALIDTYPELIB) throw new TypeLoadException();
    }
    public Assembly ResolveRef(object lib) { throw new NotSupportedException(); }
    private readonly Assembly types;
    private readonly object client;

    public TableReviewClient() {
        ITypeLib lib;
        LoadTypeLibEx(System.IO.Path.Combine(Environment.SystemDirectory, "UIAutomationCore.dll"),
            2 /* REGKIND_NONE */, out lib);
        types = new TypeLibConverter().ConvertTypeLibToAssembly(lib, "TableUIA.dll",
            TypeLibImporterFlags.None, this, null, null, "TableUIA", null);
        client = Activator.CreateInstance(types.GetType("TableUIA.CUIAutomation8Class", true));
        Client("set_AutoSetFocus", 0);
        CheckFocus();
    }
    private object Call(string api, object instance, string name, params object[] args) {
        return types.GetType("TableUIA.IUIAutomation" + api, true).GetMethod(name).Invoke(instance, args);
    }
    private object Client(string name, params object[] args) {
        return Call("2", client, name, args);
    }
    private void CheckFocus() {
        if ((int)Client("get_AutoSetFocus") != 0) throw new InvalidOperationException();
    }
    private bool Same(object element, int[] id, int process) {
        if (id == null || id.Length == 0 ||
            (int)Call("Element", element, "get_CurrentProcessId") != process) return false;
        int[] found = (int[])Call("Element", element, "GetRuntimeId");
        return found != null && System.Linq.Enumerable.SequenceEqual(id, found);
    }
    public object Resolve(IntPtr hwnd, int[] windowId, int windowPid, int[] id, int pid,
                          int controlType, string name, bool offscreen, int pattern) {
        CheckFocus();
        if (hwnd == IntPtr.Zero) throw new InvalidOperationException();
        object root = Client("ElementFromHandle", hwnd);
        if (!Same(root, windowId, windowPid)) throw new InvalidOperationException();
        object descendants = Enum.Parse(types.GetType("TableUIA.TreeScope", true), "TreeScope_Descendants");
        object condition = Client("CreatePropertyCondition", 30000 /* UIA_RuntimeIdPropertyId */, id);
        object matches = Call("Element", root, "FindAll", descendants, condition);
        if ((int)Call("ElementArray", matches, "get_Length") != 1) throw new InvalidOperationException();
        object item = Call("ElementArray", matches, "GetElement", 0);
        if (!Same(item, id, pid) || (int)Call("Element", item, "get_CurrentControlType") != controlType ||
            !String.Equals((string)Call("Element", item, "get_CurrentName"), name, StringComparison.Ordinal) ||
            ((int)Call("Element", item, "get_CurrentIsOffscreen") != 0) != offscreen ||
            (int)Call("Element", item, "get_CurrentIsEnabled") == 0) throw new InvalidOperationException();
        return Call("Element", item, "GetCurrentPattern", pattern);
    }
    public void Apply(object pattern, string action, string value) {
        CheckFocus();
        switch (action) {
            case "invoke": Call("InvokePattern", pattern, "Invoke"); break;
            case "select": Call("SelectionItemPattern", pattern, "Select"); break;
            case "value": Call("ValuePattern", pattern, "SetValue", value); break;
            default: throw new InvalidOperationException();
        }
    }
}
'@
        }
        $script:reviewClient = [TableReviewClient]::new()
    }
}
# Keep the COM action in a fresh process. Loading the managed UIA client
# in that process can make Windows set focus even with AutoSetFocus off.
function Invoke-NativeReview {
    try {
        $line = [Console]::ReadLine()
        if (!$line -or $line.Length -gt 8192) { throw 'input' }
        $r = ConvertFrom-Json -InputObject $line
        # UIA control and pattern IDs are part of the Windows API.
        $pair = switch -CaseSensitive ($r.action) {
            'invoke' { 50000; 10000 }
            'select' { 50013; 10010 }
            'value'  { 50004; 10002 }
            default  { throw 'input' }
        }
        Initialize-ReviewClient
        $native = $script:reviewClient.Resolve([IntPtr][long]$r.hwnd,
            [int[]]$r.windowId, $r.windowPid, [int[]]$r.id, $r.pid, $pair[0],
            $r.name, $r.offscreen, $pair[1])
        if (!$native) { throw 'missing' }
        [Console]::WriteLine('bound')
        if ([Console]::ReadLine() -cne 'apply') { throw 'cancelled' }
        $script:reviewClient.Apply($native, $r.action, '取消')
        [Console]::WriteLine('applied')
    } catch { exit 1 }
}
function Invoke-ReviewControl($window, $element, $action, $value, [scriptblock]$verify) {
    $kind = $element.Current.ControlType
    switch -CaseSensitive ($action) {
        'invoke' { if ($kind -ne [Windows.Automation.ControlType]::Button) { throw 'input' } }
        'select' { if ($kind -ne [Windows.Automation.ControlType]::RadioButton) { throw 'input' } }
        'value'  { if ($kind -ne [Windows.Automation.ControlType]::Edit -or $value -cne '取消') { throw 'input' } }
        default { throw 'input' }
    }
    if (!$verify) { throw 'input' }
    $bind = @{
        hwnd=$window.Current.NativeWindowHandle; windowId=$window.GetRuntimeId(); windowPid=$window.Current.ProcessId
        id=$element.GetRuntimeId(); pid=$element.Current.ProcessId; name=$element.Current.Name
        offscreen=$element.Current.IsOffscreen; action=$action
    }
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Join-Path $PSHOME 'powershell.exe'
    $start.Arguments = '-NoProfile -NonInteractive -Mta -File "' + $script:reviewSource + '" -NativeReview'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $start.RedirectStandardOutput = $true
    $child = [Diagnostics.Process]::Start($start)
    try {
        $inputPipe = [IO.StreamWriter]::new($child.StandardInput.BaseStream,[Text.UTF8Encoding]::new($false))
        $inputPipe.AutoFlush = $true
        $inputPipe.WriteLine((ConvertTo-Json -InputObject $bind -Compress))
        if ($child.StandardOutput.ReadLine() -cne 'bound') { throw 'identity' }
        & $verify
        $inputPipe.WriteLine('apply')
        if ($child.StandardOutput.ReadLine() -cne 'applied') { throw 'uia' }
    } finally {
        # Closing the only writer before 'apply' cancels without a decision.
        $child.StandardInput.Close()
        if (!$child.WaitForExit(1200)) { $child.Kill() }
        $child.Dispose()
    }
}
function Submit-Card {
    if ($req.action -cnotin @('allow','deny')) { throw 'input' }
    $expected = 'True,False,False,False'
    $card = Get-Card
    Assert-Card $card $expected ''
    [Console]::WriteLine('ready')
    if ([Console]::ReadLine() -cne 'prepare') { throw 'cancelled' }
    $card = Get-Card
    Assert-Card $card $expected ''
    if ($req.action -ceq 'deny') {
        $expected = 'False,False,False,True'
        Invoke-ReviewControl $nav.win $card.radios[3] 'select' $null { Assert-Card (Get-Card) 'True,False,False,False' '' }
        Start-Sleep -Milliseconds 350
        $card = Get-Card
        Assert-Card $card $expected ''
        Invoke-ReviewControl $nav.win $card.reasonEdit 'value' $req.reason { Assert-Card (Get-Card) $expected '' }
        Start-Sleep -Milliseconds 500
        Assert-Card (Get-Card) $expected $req.reason
    }
    $current = Get-Card
    Assert-Card $current $expected $req.reason
    Invoke-ReviewControl $nav.win $current.submit 'invoke' $null {
        # The child is bound but cannot invoke yet. Recheck the live task
        # after startup, then the entire native card just before submission.
        [Console]::WriteLine('prepared')
        if ([Console]::ReadLine() -cne 'commit') { throw 'cancelled' }
        Assert-Card (Get-Card) $expected $req.reason
    }
    [Console]::WriteLine('submitted')
}
if ($NativeReview) { Invoke-NativeReview; return }
$script:reviewSource = $PSCommandPath
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$A = [Windows.Automation.AutomationElement]
$S = [Windows.Automation.TreeScope]
$T = [Windows.Automation.ControlType]
$nav = @{}
try {
    $raw = [Console]::ReadLine()
    if ($raw -notmatch '^\s*\{') { throw 'input' }
    $req = ConvertFrom-Json -InputObject $raw
    if ($req.action -isnot [string] -or $req.action -cnotin @('locate','probe','allow','deny') -or
        $req.id -isnot [string] -or $req.id -cnotmatch '\A[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\z') { throw 'input' }
    if ($req.action -ceq 'locate') {
        $keys = @($req.PSObject.Properties.Name)
        if ($keys.Count -ne 2 -or $keys -cnotcontains 'action' -or $keys -cnotcontains 'id') { throw 'input' }
    } else {
        if ($req.command -isnot [string] -or !$req.command -or $req.command.Length -gt 600 -or
            $req.command -match '[\p{C}\p{Zl}\p{Zp}]') { throw 'input' }
        if ($req.action -cne 'probe' -and ($req.key -isnot [string] -or $req.reason -isnot [string] -or
            ($req.action -ceq 'allow' -and $req.reason -cne '') -or
            ($req.action -ceq 'deny' -and $req.reason -cne '取消'))) { throw 'input' }
    }
    if ($req.action -cin @('locate','probe')) {
        # A separate decision worker shares the probe's still-held lease.
        $owner = [Threading.Mutex]::new($false,'Local\YuanTable.Antigravity.Review')
        if (!$owner.WaitOne(0)) { throw 'busy' }
        $ownsPage = $true
    }
    $nav.win = Get-Window
    $nav.identity = Get-Identity $nav.win
    $nav.process = $nav.win.Current.ProcessId
    $nav.window = $nav.win.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
    $nav.min = $nav.window.Current.WindowVisualState -eq [Windows.Automation.WindowVisualState]::Minimized
    $nav.target = '/c/' + $req.id
    if ($req.action -ceq 'locate') {
        Invoke-Locate
        [Console]::WriteLine('located')
        return
    }
    if ($nav.min) { throw 'hidden' }
    $page = Wait-Page
    if ($page.route -cne $nav.target) { throw 'route' }
    $nav.url = $page.url
    if ($req.action -ceq 'probe') {
        $card = Wait-Card
        if ((Get-Selection $card.radios) -cne 'True,False,False,False' -or
            $card.value.Current.Value -cne '' -or !$card.submit.Current.IsEnabled) { throw 'edited' }
        [Console]::WriteLine($card.key)
        $null = [Console]::ReadLine()
        return
    }
    Submit-Card
} catch {
    # Export only fixed diagnostic labels, never exception text or window data.
    $label = $_.Exception.Message
    if ($label -cnotmatch '^(window|route|busy|active|link|disabled|interrupted|timeout|document|options|panel|edit|hidden|edited|identity|unstable|changed|cancelled|selection|missing|input)$') {
        $label = 'uia'
    }
    [Console]::Error.WriteLine('review-' + $label)
    exit 1
}
finally {
    if ($ownsPage) { $owner.ReleaseMutex() }
    if ($owner) { $owner.Dispose() }
}
