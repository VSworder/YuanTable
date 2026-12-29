// Test an actual archive in a new profile. Never start a user's App or use a real session.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn,execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';

const {join}=path;
const args=process.argv.slice(2);
const portable=args[0]==='--portable';
if(portable) args.shift();
const label=args.length===2 && args[0]==='--label'?args[1]:'';
assert(!args.length || /^[a-z0-9][a-z0-9-]{0,30}$/i.test(label),'Usage: node tests/trial-package.mjs [--portable] [--label NAME]');
const edition=portable?'Portable':'Trial';
const root=join(import.meta.dirname,'../artifacts/tests');
const zip=join(import.meta.dirname,'../artifacts/YuanTable'+(label?'-'+label:'')+'-Windows-x64-'+edition+'.zip');
fs.mkdirSync(root,{recursive:true});
const temp=fs.mkdtempSync(join(root,'试用 校验-'));
const base=join(temp,'全新 解压目录'),data=join(base,'simulation-data'),home=join(temp,'临时用户');
const node=portable?join(base,'runtime','node','node.exe'):process.execPath;
const file=(name,value='fixture')=>{
  fs.mkdirSync(path.dirname(name),{recursive:true});
  fs.writeFileSync(name,value);
};
const env={};
for(const k of ['SystemRoot','WINDIR','SystemDrive','COMSPEC','PATHEXT']) if(process.env[k]) env[k]=process.env[k];
Object.assign(env,{TEMP:temp,TMP:temp,USERPROFILE:home,HOME:home,LOCALAPPDATA:join(home,'AppData','Local'),
  ProgramFiles:join(home,'Programs'),'ProgramFiles(x86)':join(home,'Programs32'),
  APPDATA:join(home,'AppData','Roaming'),CODEX_HOME:join(home,'codex'),PATH:join(home,'bin')});
const config=join(home,'.gemini','config','config.json');
const original={sidecars:{untouched:{enabled:true}},unrelated:randomUUID()};

function verifyContents() {
  const entries=fs.readdirSync(base,{recursive:true,withFileTypes:true});
  assert(entries.every(f=>f.isDirectory() || f.isFile()),'Only ordinary files and directories allowed');
  const names=entries.filter(f=>f.isFile()).map(f=>path.relative(base,join(f.parentPath,f.name)).split(path.sep).join('/'));
  const core=fs.readdirSync(join(import.meta.dirname,'../src/core'),{recursive:true})
    .filter(f=>f.endsWith('.mjs') || f===path.join('relay','agy-card.ps1') || f===path.join('participant','SKILL.md'))
    .map(f=>'core/'+f.split(path.sep).join('/'));
  const expected=['YuanTable.exe','YuanTable.dll','YuanTable.deps.json','YuanTable.runtimeconfig.json',
    'tools/yt.mjs',portable?'便携版说明.txt':'试用说明.txt',...core];
  assert.equal(expected.length,60);
  assert.ok(core.includes('core/plugin-setup.mjs'));
  assert.ok(core.includes('core/round-cooperation.mjs'));
  assert.ok(core.includes('core/round-coordination.mjs') && core.includes('core/round-outcomes.mjs'));
  assert.ok(core.includes('core/round-meeting.mjs') && core.includes('core/round-consult.mjs'));
  assert.ok(core.includes('core/round-choice.mjs') && core.includes('core/round-observer.mjs'));
  assert.ok(core.includes('core/round-advisor.mjs'));
  for (const name of ['cards','chat','members','queue','sidechat','directives']) assert.ok(core.includes(`core/round-${name}.mjs`));
  for(const name of ['batch-evidence','batch-git','round-batches'])
    assert.ok(core.includes('core/'+name+'.mjs'),'Missing Git batch module '+name);
  assert.deepEqual(names.filter(n=>!n.startsWith('runtime/')).sort(),expected.sort());
  for(const name of core)
    assert.deepEqual(fs.readFileSync(join(base,name)),fs.readFileSync(join(import.meta.dirname,'../src',name)));
  // Neither application manifest should depend on a build machine's absolute paths.
  for(const name of ['YuanTable.deps.json','YuanTable.runtimeconfig.json']) {
    JSON.parse(fs.readFileSync(join(base,name),'utf8').replace(/^\uFEFF/,''),(key,value)=>{
      assert(!path.win32.isAbsolute(key) && (typeof value!=='string' || !path.win32.isAbsolute(value)),name);
      return value;
    });
  }
  const runtime=names.filter(n=>n.startsWith('runtime/'));
  if(!portable) assert.deepEqual(runtime,[]);
  else {
    const fixed=['runtime/node/node.exe','runtime/node/LICENSE',
      'runtime/dotnet/LICENSE.txt','runtime/dotnet/ThirdPartyNotices.txt'];
    for(const name of fixed) assert(fs.statSync(join(base,name)).size>0,name);
    const versions=new Map();
    for(const name of runtime) {
      if(fixed.includes(name)) continue;
      const match=/^runtime\/dotnet\/(host\/fxr|shared\/Microsoft\.(?:NETCore|WindowsDesktop)\.App)\/(10\.\d+\.\d+)\/(.+)$/.exec(name);
      assert(match,'Unexpected runtime file '+name);
      const [,kind,version,leaf]=match;
      if(kind==='host/fxr') assert.equal(leaf,'hostfxr.dll');
      if(!versions.has(kind)) versions.set(kind,version);
      assert.equal(versions.get(kind),version,'Mixed frameworks in '+kind);
    }
    for(const [kind,files] of [
      ['host/fxr',['hostfxr.dll']],
      ['shared/Microsoft.NETCore.App',['coreclr.dll','hostpolicy.dll','System.Private.CoreLib.dll']],
      ['shared/Microsoft.WindowsDesktop.App',['PresentationCore.dll','PresentationFramework.dll','WindowsBase.dll']]
    ]) for(const name of files) {
      assert(versions.has(kind),kind);
      assert(fs.statSync(join(base,'runtime','dotnet',kind,versions.get(kind),name)).size>0,name);
    }
    assert.notEqual(node,process.execPath);
  }
  return names;
}

let core,sidecar,closeCore,closeSide;
try {
  fs.mkdirSync(env.PATH,{recursive:true});
  // No user-controlled arguments are interpolated in the extraction command.
  execFileSync(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:YT_ARCHIVE,$env:YT_EXTRACT)"],
    {cwd:temp,windowsHide:true,env:{...env,YT_ARCHIVE:zip,YT_EXTRACT:base}});
  assert(!fs.existsSync(data));
  const files=verifyContents();
  file(config,JSON.stringify(original));
  file(join(env.PATH,'codex.exe'));
  const agy=join(env.LOCALAPPDATA,'Programs','antigravity','resources','bin','language_server.exe');
  file(agy);
  fs.mkdirSync(join(env.CODEX_HOME,'sessions'),{recursive:true});
  assert.deepEqual(fs.readdirSync(env.PATH),['codex.exe']);
  const cli=(...args)=>JSON.parse(execFileSync(node,[join(base,'tools','yt.mjs'),...args],
    {cwd:temp,env,encoding:'utf8',windowsHide:true}));
  core=spawn(node,[join(base,'core','main.mjs'),data],{cwd:base,env,windowsHide:true});
  closeCore=once(core,'close');
  const messages=createInterface({input:core.stdout})[Symbol.asyncIterator]();
  const send=async(op,payload={})=>{
    const id=randomUUID();
    core.stdin.write(JSON.stringify({v:1,op,id,...payload})+'\n');
    while(true) {
      const {value,done}=await Promise.race([messages.next(),pause(9000,undefined,{ref:false}).then(()=>{throw Error('timeout '+op);})]);
      assert(!done,'core unexpectedly closed');
      const response=JSON.parse(value);
      if(response.type==='event') continue;
      assert.equal(response.id,id);
      assert(response.ok,response.error);
      return response.data;
    }
  };
  assert.equal((await send('hello')).version,1);
  const first=await send('access.status');
  assert.equal(first.base,base);
  assert.equal(first.node,node);
  assert.equal(first.codexHome,env.CODEX_HOME);
  assert.equal(first.agyHome,join(home,'.gemini','antigravity'));
  assert.equal(first.configFile,config);
  assert.equal(first.componentDir,join(home,'.gemini','config','sidecars','yuantable-desktop'));
  assert.equal(first.backupDir,join(home,'.gemini','config','yuantable-backups'));
  assert(first.canEnable && !first.installed && !first.enabled && !first.connected);
  assert.equal(first.codex,join(env.PATH,'codex.exe'));
  assert.equal(first.agy,agy);
  assert(!fs.existsSync(first.settingsFile));
  await send('round.list');
  assert(!fs.existsSync(first.componentDir));
  assert.deepEqual(first.hooks.map(h=>h.id),['codex','agy']);
  for(const h of first.hooks) {
    assert(!h.installed && !h.problem && !fs.existsSync(h.configFile));
    const script=join(base,'core','task-hook.mjs');
    for(const enable of [true,false]) {
      const action='hook.'+h.id+(enable?'.enable':'.remove');
      const p=await send('access.preview',{action});
      assert(p.detail.includes(h.configFile) && p.detail.includes(script) && p.detail.includes(node));
      if(enable) assert(!fs.existsSync(h.configFile));
      const result=await send('access.apply',{action,token:p.token,confirmed:true});
      assert.equal(result.hooks.find(x=>x.id===h.id).installed,enable);
      assert.equal(result.hooks.find(x=>x.id===h.id).guarded,enable);
      assert.equal(result.hooks.find(x=>x.id===h.id).approval,enable && h.id==='codex');
      assert.equal(fs.readFileSync(h.configFile,'utf8').includes('PermissionRequest'),enable && h.id==='codex');
      assert.equal(fs.readFileSync(h.configFile,'utf8').includes('PreToolUse'),enable);
      assert.equal(fs.readFileSync(h.configFile,'utf8').includes('task-hook.mjs'),enable);
      assert.equal(fs.readFileSync(config,'utf8'),JSON.stringify(original));
      assert(!fs.existsSync(first.componentDir));
      if(enable) {
        const output=execFileSync(node,[join(import.meta.dirname,'trial-meeting.mjs'),h.id],
          {cwd:base,env,windowsHide:true,encoding:'utf8',timeout:45000});
        assert(output.includes('one-shot notice and reply OK'));
        console.log(output.trim());
      }
    }
    const empty=execFileSync(node,[script,h.id],{cwd:temp,env,windowsHide:true,input:'{}',encoding:'utf8'});
    assert.deepEqual(JSON.parse(empty),{});
  }
  const change=async action=>{
    const p=await send('access.preview',{action});
    assert(p.detail.includes(config) && p.detail.includes(first.componentDir));
    if(action==='enable') {
      assert(p.detail.includes(node));
      assert(!fs.existsSync(first.componentDir));
      assert.equal(fs.readFileSync(config,'utf8'),JSON.stringify(original));
    }
    return send('access.apply',{action,token:p.token,confirmed:true});
  };
  const enabled=await change('enable');
  assert(enabled.installed && enabled.matched && enabled.enabled && !enabled.connected);
  const manifest=JSON.parse(fs.readFileSync(join(enabled.componentDir,'sidecar.json'),'utf8'));
  assert.equal(manifest.command,node);
  assert.deepEqual(manifest.args,[join(first.componentDir,'agy-sidecar.mjs'),join(data,'table-sidecar.json'),agy]);
  await send('round.list');
  const descriptor=join(data,'table-sidecar.json');
  // Simulate the App's launch with only the isolated home, no real executable
  // and no delivery jobs. This checks the deployed three-file closure.
  sidecar=spawn(manifest.command,manifest.args,{cwd:temp,windowsHide:true,
    env:{...env,ANTIGRAVITY_EXECUTABLE_DATA_DIR:temp}});
  closeSide=once(sidecar,'close');
  const deadline=Date.now()+7000;
  while(!(await send('access.status')).connected) {
    assert(sidecar.exitCode==null && Date.now()<deadline,'No signed heartbeat in the extracted package');
    await pause(100);
  }
  assert.equal(JSON.parse(fs.readFileSync(descriptor,'utf8')).grant,null);
  const disabled=await change('disable');
  assert(!disabled.enabled && !disabled.connected && disabled.canUninstall);
  assert(!fs.existsSync(descriptor));
  const stopped=await Promise.race([closeSide,pause(6000,null,{ref:false})]);
  assert.equal(stopped?.[0],0,'Sidecar failed to stop on disable');
  const removed=await change('uninstall');
  assert(!removed.installed && !fs.existsSync(first.componentDir));
  assert.deepEqual(JSON.parse(fs.readFileSync(config,'utf8')),original);
  const {helpId}=cli('ask','--to','模拟目标','--text','试用草案');
  assert.equal(cli('status',helpId).status,'pending');
  assert.deepEqual(fs.readdirSync(join(data,'help-inbox')),[helpId+'.ask.json']);
  const proposal=cli('meet','--to','咨询两席','--text','只提议不开会');
  assert.equal(cli('status',proposal.helpId).status,'pending');
  const draft=JSON.parse(fs.readFileSync(join(data,'help-inbox',proposal.helpId+'.ask.json'),'utf8'));
  assert.equal(draft.meeting,true);
  assert.equal(draft.text,'只提议不开会');
  assert.equal((await send('round.recent')).length,0);
  // Exercise the desktop's real framing, including plans larger than a
  // normal chat command. Only local, synthetic Codex index entries exist.
  const planMembers=new Set();
  for(const label of ['左','右']) {
    const id=randomUUID();
    planMembers.add(id);
    file(join(env.CODEX_HOME,'sessions','rollout-fixture-'+id+'.jsonl'),
      JSON.stringify({type:'session_meta',payload:{id,cwd:home,source:'cli',label}})+'\n'+
      JSON.stringify({type:'event_msg',payload:{type:'task_complete'}})+'\n');
  }
  const seats=(await send('round.list')).items.filter(x=>x.harness==='codex' && planMembers.has(x.id)).map(x=>x.key);
  assert.equal(seats.length,2);
  const {peer}=await send('round.create',{title:'模拟协作',seats});
  await send('round.mode',{mode:'execute',peer});
  const {stamp}=await send('round.coop.view',{peer});
  const spec={goal:'模拟目标',scope:'仅展示',leader:seats[0],total:40,minutes:0,
    members:seats.map(key=>({key,cap:20,bias:'正常'})),
    steps:Array.from({length:40},(_,i)=>({no:i+1,to:seats[i%2],goal:'模拟任务'.repeat(90),scope:'文字',
      acceptance:'回报',locked:true,gate:i===0,review:false,after:i?[i]:[],edit:'',repo:''}))};
  const planDraft=await send('round.coop.save',{peer,stamp,spec});
  assert.equal(planDraft.spec.steps.length,40);
  const review=await send('round.coop.preview',{peer,stamp:planDraft.stamp,spec});
  const plan=await send('round.coop.approve',{peer,stamp:planDraft.stamp,token:review.token,confirmed:true});
  assert.equal(plan.info.used,0);
  assert.equal(plan.rows.filter(r=>r.ready).length,1);
  const run=await send('round.coop.runPreview',{peer,stamp:plan.stamp,organize:false,parallel:true});
  assert.match(run.detail,/剩余总次数　40/);
  assert.match(run.detail,/人工验收/);
  assert.match(run.detail,/预算可能不足/);
  assert.equal((await send('round.coop.view',{peer})).info.live,false);
  const overview=await send('round.recent',{forInbox:true});
  assert.equal(overview.length,1);
  assert.equal(overview[0].peer,peer);
  assert.ok(!overview[0].coordinating && !overview[0].running);
  assert.doesNotMatch(JSON.stringify(overview),/模拟任务|模拟目标/);
  assert.equal((await send('round.status',{peer})).posts.length,0);
  console.log('40-step plan approved, coordination preview and workbench verified, no dispatch');
  core.stdin.end();
  assert.equal((await closeCore)[0],0);
  console.log(edition+' '+files.length+' files verified. Isolated PATH and home, read-only discovery, hooks, preview, explicit install, signed heartbeat, disable, uninstall, CLI: OK');
  const hash=createHash('sha256');
  for await(const chunk of fs.createReadStream(zip)) hash.update(chunk);
  console.log('SHA-256 '+hash.digest('hex'));
} finally {
  for(const [child,closed] of [[sidecar,closeSide],[core,closeCore]]) {
    if(child && child.exitCode==null) {child.kill();await closed;}
  }
  fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
