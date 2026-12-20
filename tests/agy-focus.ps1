# Windows PowerShell 5.1 only. Two off-screen WPF windows, no native app or approvals.
param([switch]$Worker)
$ErrorActionPreference = 'Stop'
if (!$Worker) {
    # Bound even a stalled cross-apartment COM call. The worker owns both mock windows.
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Join-Path $PSHOME 'powershell.exe'
    $start.Arguments = '-NoProfile -NonInteractive -STA -File "' + $PSCommandPath + '" -Worker'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    try {
        $out = $process.StandardOutput.ReadToEndAsync()
        $err = $process.StandardError.ReadToEndAsync()
        if (!$process.WaitForExit(45000)) {
            $process.Kill()
            throw 'Mock UI Automation test timed out.'
        }
        if ($out.Result) { Write-Output $out.Result.Trim() }
        if ($process.ExitCode -ne 0) { throw $err.Result }
    } finally { $process.Dispose() }
    return
}

# Import only the parent helper. It starts the same isolated action process as the product.
$env:TEMP = $env:TMP = [IO.Directory]::CreateDirectory((Join-Path $PSScriptRoot '..\artifacts\tmp')).FullName
$source = Join-Path $PSScriptRoot '..\src\core\relay\agy-card.ps1'
$tokens = $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($source,[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw $errors[0] }
foreach ($name in 'Invoke-ReviewControl') {
    $defs = @($ast.EndBlock.Statements | Where-Object {
        $_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $name
    })
    if ($defs.Count -ne 1) { throw "Expected one function named $name" }
    . ([scriptblock]::Create($defs[0].Extent.Text))
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$A = [Windows.Automation.AutomationElement]
$S = [Windows.Automation.TreeScope]
$T = [Windows.Automation.ControlType]
$script:reviewSource = [IO.Path]::GetFullPath($source)

# Keep the UIA client and provider on different threads. Identical element names
# ensure an incorrect window binding is observable even if a lookup succeeds.
$state = [hashtable]::Synchronized(@{
    Ready=[Threading.ManualResetEventSlim]::new($false)
    Activations=0; FocusChanges=0; Target=0; Other=0
    Phase='startup'; Trace=[Collections.Concurrent.ConcurrentQueue[string]]::new()
})
$ui = [runspacefactory]::CreateRunspace()
$ui.ApartmentState = 'STA'
$ui.ThreadOptions = 'ReuseThread'
$ui.Open()
$hostUI = [powershell]::Create()
$hostUI.Runspace = $ui
$null = $hostUI.AddScript({
    param($state)
    $ErrorActionPreference = 'Stop'
    try {
        Add-Type -AssemblyName PresentationCore,PresentationFramework,WindowsBase
        $state.Dispatcher = [Windows.Threading.Dispatcher]::CurrentDispatcher
        function Record-MockFocus($eventName,$owner,$control) {
            $origin = foreach ($frame in [Diagnostics.StackTrace]::new().GetFrames()) {
                $method = $frame.GetMethod()
                if ($method.DeclaringType.FullName -like 'System.Windows.*' -and
                    $method.Name -match 'Focus|Activate|Select|SetValue|InvokeProvider') {
                    $method.DeclaringType.Name + '.' + $method.Name
                }
            }
            $state.Trace.Enqueue("$($state.Phase) $eventName $owner/$control " + ($origin -join ' <- '))
        }
        foreach ($key in 'Target','Other') {
            $w = [Windows.Window]::new()
            $w.Tag = $key
            $w.Title = 'YuanTable UIA test'
            $w.ShowActivated = $false
            $w.ShowInTaskbar = $false
            $w.WindowStartupLocation = 'Manual'
            $w.Left = [Windows.SystemParameters]::VirtualScreenLeft - 640
            $w.Top = [Windows.SystemParameters]::VirtualScreenTop - 480
            $w.Width = 260
            $w.Height = 160
            $w.Add_Activated({
                param($sender,$args)
                $state.Activations++
                Record-MockFocus 'activation' $sender.Tag 'Window'
            })
            $w.Add_GotKeyboardFocus({
                param($sender,$eventArgs)
                $state.FocusChanges++
                Record-MockFocus 'keyboard' $sender.Tag $eventArgs.NewFocus.GetType().Name
            })
            $panel = [Windows.Controls.StackPanel]::new()
            $w.Content = $panel
            $button = [Windows.Controls.Button]::new()
            $button.Content = 'Run sample'
            $button.Tag = $key
            $button.Add_Click({ param($sender,$eventArgs) $state[$sender.Tag]++ })
            $radio = [Windows.Controls.RadioButton]::new()
            $radio.Content = 'Sample choice'
            $edit = [Windows.Controls.TextBox]::new()
            foreach ($control in $button,$radio,$edit) {
                $id = $control.GetType().Name
                [Windows.Automation.AutomationProperties]::SetAutomationId($control,$id)
                [Windows.Automation.AutomationProperties]::SetName($control,$id)
                $null = $panel.Children.Add($control)
            }
            $helper = [Windows.Interop.WindowInteropHelper]::new($w)
            # Do not use WS_EX_NOACTIVATE. It would mask the very bug we test.
            $w.Show()
            $state[$key+'Handle'] = $helper.Handle
        }
        $state.Ready.Set()
        [Windows.Threading.Dispatcher]::Run()
    } catch { $state.Error = $_.Exception.Message; $state.Ready.Set() }
}.ToString()).AddArgument($state)
function Measure-MockAction([string]$label,[scriptblock]$operation) {
    $state.Phase = $label
    $a = $state.Activations
    $f = $state.FocusChanges
    & $operation
    # The WPF ButtonAutomationPeer dispatches an Invoke asynchronously.
    Start-Sleep -Milliseconds 250
    Write-Output "$label activations=$a->$($state.Activations) focus=$f->$($state.FocusChanges)"
}
$running = $hostUI.BeginInvoke()
try {
    if (!$state.Ready.Wait(10000)) { throw 'Mock window startup timed out.' }
    if ($state.Error) { throw $state.Error }
    Write-Output "startup activations=$($state.Activations) focus=$($state.FocusChanges)"
    $state.Phase = 'lookup'
    $window = $A::FromHandle($state.TargetHandle)
    $other = $A::FromHandle($state.OtherHandle)
    if ($window.Current.ProcessId -ne $PID -or $other.Current.ProcessId -ne $PID -or
        $state.TargetHandle -eq $state.OtherHandle) { throw 'Unexpected mock window identity.' }
    $button,$radio,$edit = foreach ($id in 'Button','RadioButton','TextBox') {
        $cond = [Windows.Automation.PropertyCondition]::new($A::AutomationIdProperty,$id)
        $element = $window.FindFirst($S::Descendants,$cond)
        if (!$element) { throw "Missing mock control $id" }
        $element
    }
    $rejected = $false
    try { Invoke-ReviewControl $other $button 'invoke' $null { $state.WrongWindow = $true } }
    catch { $rejected = $true }
    if (!$rejected -or $state.WrongWindow) { throw 'Mismatched window was not rejected.' }
    $rejected = $false
    try { Invoke-ReviewControl $window $button 'invoke' $null { throw 'Mock card changed.' } }
    catch {
        if ($_.Exception.Message -cne 'Mock card changed.') { throw }
        $rejected = $true
    }
    if (!$rejected) { throw 'Final verification was skipped.' }
    Write-Output "lookup and rejection activations=$($state.Activations) focus=$($state.FocusChanges)"
    Measure-MockAction 'Invoke' { Invoke-ReviewControl $window $button 'invoke' $null { $state.Verified = $true } }
    Measure-MockAction 'Select' { Invoke-ReviewControl $window $radio 'select' $null { $state.Selected = $true } }
    Measure-MockAction 'SetValue' { Invoke-ReviewControl $window $edit 'value' '取消' { $state.Edited = $true } }
    $state.Phase = 'readback'
    $selection = $radio.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern)
    $value = $edit.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    for ($i=0; $i -lt 60; $i++) {
        if ($state.Target -ge 1 -and $selection.Current.IsSelected -and $value.Current.Value -ceq '取消') { break }
        Start-Sleep -Milliseconds 50
    }
    Start-Sleep -Milliseconds 250
    if ($state.Error) { throw $state.Error }
    if (!$state.Verified -or !$state.Selected -or !$state.Edited) { throw 'Missing pre-action verification.' }
    if ($state.Other -ne 0 -or $state.Target -ne 1) { throw 'Expected exactly one target click.' }
    if (!$selection.Current.IsSelected -or $value.Current.Value -cne '取消') { throw 'Select or SetValue failed.' }
    if ($state.Activations -or $state.FocusChanges) {
        throw "Unexpected activations=$($state.Activations) keyboard focus changes=$($state.FocusChanges)"
    }
    Write-Output 'WPF mock passed: mismatched window rejected, one Invoke, Select and SetValue, no activation or keyboard focus.'
} finally {
    foreach ($entry in $state.Trace.ToArray()) { Write-Output $entry }
    if ($state.Dispatcher) { $state.Dispatcher.BeginInvokeShutdown([Windows.Threading.DispatcherPriority]::Send) }
    if (!$running.AsyncWaitHandle.WaitOne(4000)) { throw 'Mock UI did not shut down.' }
    $null = $hostUI.EndInvoke($running)
    $hostUI.Dispose()
    $ui.Dispose()
    $state.Ready.Dispose()
}
