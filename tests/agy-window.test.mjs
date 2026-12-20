import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// Parse the worker as data. Never load UI Automation, run the worker, or
// inspect an actual desktop. The fake App flow lives in agy-card.test.mjs.
const file=path.resolve(import.meta.dirname,'../src/core/relay/agy-card.ps1');
const parse=String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$tokens = $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($env:YT_WINDOW_SCRIPT,[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw $errors[0] }
$functions = @{}
foreach ($statement in $ast.EndBlock.Statements) {
    if ($statement -is [Management.Automation.Language.FunctionDefinitionAst]) {
        $functions[$statement.Name] = $statement.Body.Extent.Text
    }
}
$writes = foreach ($node in $ast.FindAll({
    param($n)
    $n -is [Management.Automation.Language.InvokeMemberExpressionAst] -and
        $n.Member.Value -in 'SetWindowVisualState','SetFocus','Invoke','Select','SetValue'
},$true)) {
    $p = $node.Parent
    while ($p -and $p -isnot [Management.Automation.Language.FunctionDefinitionAst]) { $p = $p.Parent }
    "$($p.Name):$($node.Member.Value)"
}
@{functions=$functions; writes=@($writes); main=$ast.EndBlock.Statements[-1].Extent.Text} | ConvertTo-Json -Compress
`;
const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',parse],
  {encoding:'utf8',windowsHide:true,timeout:12000,env:{...process.env,YT_WINDOW_SCRIPT:file}});
assert.ifError(result.error);
assert.equal(result.status,0,result.stderr);
const {functions:fn,writes,main}=JSON.parse(result.stdout.trim());

test('反重力仅显式定位可还原窗口或导航，定位不能夹带命令或操作审批控件',()=>{
  const source=fs.readFileSync(file,'utf8');
  assert.ok(source.startsWith('\ufeff'));
  assert.deepEqual(writes,['Focus-TargetWindow:SetFocus','Invoke-Locate:SetWindowVisualState','Invoke-Locate:Invoke']);
  assert.doesNotMatch(source,/SetForegroundWindow|ShowWindow|SendKeys|Restore-Page|Hide-Page|\.navigate\b/i);
  assert.equal(source.match(/\bInvoke-Locate\b/gi).length,2);
  assert.equal(source.match(/\bFocus-TargetWindow\b/gi).length,3);
  assert.equal(fn['Invoke-Locate'].match(/\bFocus-TargetWindow\b/gi).length,2);
  const focus=fn['Focus-TargetWindow'];
  assert.match(focus,/action -cne 'locate'[\s\S]*?Get-Page[\s\S]*?route -cne \$nav\.target/);
  assert.match(focus,/if \(\$nav\.win\.Current\.IsKeyboardFocusable\) \{ \$nav\.win \}\s+elseif \(\$page\.doc\.Current\.IsKeyboardFocusable\) \{ \$page\.doc \}\s+else \{ throw 'disabled' \}\s+\$target\.SetFocus\(\)/);
  assert.match(focus,/SetFocus\(\)[\s\S]*?\$current\.url -cne \$page\.url[\s\S]*?FocusedElement[\s\S]*?Get-Identity \$focus\) -ceq \$nav\.identity/);
  assert.match(main,/keys\.Count -ne 2.*'action'.*'id'.*throw 'input'/);
  assert.match(main,/'locate','probe'[\s\S]*?WaitOne\(0\)[\s\S]*?ReleaseMutex\(\)/);
  assert.match(main,/if \(\$req\.action -ceq 'locate'\) \{\s+Invoke-Locate\s+\[Console\]::WriteLine\('located'\)\s+return\s+\}/);
  assert.match(fn['Invoke-Locate'],/action -cne 'locate'[\s\S]*?::Normal/);
  assert.match(fn['Invoke-Locate'],/Escape\(\$page\.origin \+ \$nav\.target\)[\s\S]*?links\.Count -ne 1[\s\S]*?Assert-CanLeave[\s\S]*?\$link\.GetCurrentPattern.*\.Invoke\(\)/);
  assert.match(fn['Assert-CanLeave'],/RadioButton[\s\S]*?Submit[\s\S]*?throw 'busy'/);
  assert.doesNotMatch(fn['Invoke-Locate'],/Submit-Card|Get-Card|\.command\b/);
});

test('反重力探测与决策都只接受可见目标页，准备和提交前重新核对窗口、卡片及选择',()=>{
  assert.match(main,/if \(\$nav\.min\) \{ throw 'hidden' \}[\s\S]*?Wait-Page[\s\S]*?Wait-Card[\s\S]*?Submit-Card/);
  assert.match(fn['Assert-VisibleWindow'],/ProcessId.*Get-Identity[\s\S]*?::Minimized[\s\S]*?IsOffscreen/);
  assert.match(fn['Get-Page'],/Assert-VisibleWindow[\s\S]*?IsOffscreen[\s\S]*?pages\.Count -eq 1/);
  assert.match(fn['Get-Card'],/Get-Page[\s\S]*?route -cne \$nav\.target.*url -cne \$nav\.url/);
  assert.match(fn['Assert-Card'],/key -cne \$req\.key.*Get-Selection[\s\S]*?Value -cne \$reason[\s\S]*?IsEnabled[\s\S]*?Assert-VisibleWindow/);
  const submit=fn['Submit-Card'];
  assert.match(submit,/'prepare'.*\s+\$card = Get-Card\s+Assert-Card \$card \$expected ''/);
  assert.match(submit,/if \(\$req\.action -ceq 'deny'\)[\s\S]*?Invoke-ReviewControl \$nav\.win \$card\.radios\[3\] 'select'[\s\S]*?Get-Card\s+Assert-Card \$card \$expected ''\s+Invoke-ReviewControl \$nav\.win \$card\.reasonEdit 'value' \$req\.reason/);
  assert.match(submit,/\$current = Get-Card\s+Assert-Card \$current \$expected \$req\.reason\s+Invoke-ReviewControl \$nav\.win \$current\.submit 'invoke' \$null \{[\s\S]*?WriteLine\('prepared'\)\s+if \(\[Console\]::ReadLine\(\) -cne 'commit'\) \{ throw 'cancelled' \}\s+Assert-Card \(Get-Card\) \$expected \$req\.reason\s+\}/);
});

test('反重力审批写操作绑定同一无自动聚焦客户端，每次都重新核对控件及原卡片',()=>{
  const init=fn['Initialize-ReviewClient'],control=fn['Invoke-ReviewControl'];
  assert.match(init,/CUIAutomation8Class[\s\S]*?Client\("set_AutoSetFocus", 0\);\s+CheckFocus\(\);/);
  assert.match(init,/Client\("get_AutoSetFocus"\) != 0\) throw/);
  assert.match(init,/ElementFromHandle[\s\S]*?Same\(root, windowId, windowPid\)[\s\S]*?get_Length"\) != 1[\s\S]*?Same\(item, id, pid\)/);
  assert.match(init,/void Apply\([\s\S]*?CheckFocus\(\);\s+switch \(action\)/);
  const native=fn['Invoke-NativeReview'];
  assert.match(native,/reviewClient\.Resolve\([\s\S]*?WriteLine\('bound'\)[\s\S]*?ReadLine\(\) -cne 'apply'[\s\S]*?reviewClient\.Apply\(/);
  assert.match(control,/-NativeReview[\s\S]*?ReadLine\(\) -cne 'bound'[\s\S]*?& \$verify\s+\$inputPipe\.WriteLine\('apply'\)/);
  const source=fs.readFileSync(file,'utf8');
  assert.ok(source.indexOf('if ($NativeReview) { Invoke-NativeReview; return }')>0);
  assert.ok(source.indexOf('if ($NativeReview)')<source.indexOf('Add-Type -AssemblyName UIAutomationClient'));
  assert.doesNotMatch(native+init,/Windows\.Automation\.|Add-Type -AssemblyName/);
  assert.doesNotMatch(fn['Invoke-Locate'],/ReviewControl|ReviewClient/);
  assert.equal(fn['Submit-Card'].match(/Invoke-ReviewControl .*\{/g).length,3);
  assert.equal(fn['Submit-Card'].match(/Invoke-ReviewControl .*\{ Assert-Card \(Get-Card\)/g).length,2);
});
