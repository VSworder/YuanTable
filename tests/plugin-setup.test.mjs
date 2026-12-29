import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {LocalAccess} from '../src/core/access.mjs';
import {pluginStatus,previewPlugin,applyPlugin} from '../src/core/plugin-setup.mjs';
import {bundles,plugin,market,setParticipant,participantPlan,armParticipant} from '../src/core/participant.mjs';
import {dispatchHook} from '../src/core/task-hook.mjs';
import {applyHooks,inspectHooks,codexMeetingTrust} from '../src/core/hook-setup.mjs';
import {findCodex} from '../src/core/codex-session.mjs';

const j=path.join,full={participant:true,execution:true,approval:true};
function setup(t) {
  const root=path.resolve(import.meta.dirname,'../artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const base=fs.mkdtempSync(j(root,'plugin proof-')),env={};
  t.after(async()=>{
    if(process.argv.includes('--native')) await new Promise(resolve=>setTimeout(resolve,650));
    await fs.promises.rm(base,{recursive:true,force:true,maxRetries:5,retryDelay:120});
  });
  for(const k of ['PATH','PATHEXT','SystemRoot','SystemDrive','ComSpec','WINDIR','ProgramFiles']) if(process.env[k]) env[k]=process.env[k];
  for(const k of ['HOME','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','CODEX_HOME','XDG_CACHE_HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME'])
    fs.mkdirSync(env[k]=j(base,k));
  const dir=j(base,'simulation-data'),a=new LocalAccess(dir,{base,env,home:env.HOME});
  fs.mkdirSync(dir);fs.mkdirSync(a.folder,{recursive:true});
  fs.cpSync(path.resolve(import.meta.dirname,'../src/core'),j(base,'core'),{recursive:true});
  const cli=(exe,...args)=>{
    const r=spawnSync(exe,args,{cwd:base,env,windowsHide:true,timeout:20000,encoding:'utf8'});
    assert.equal(r.status,0,r.stderr||r.error?.message);
  };
  const actions=async(id,op,opts=full)=>{
    const rounds={wire:{},busy:false},action='plugin.'+id+'.'+op;
    const p=a.command({op:'access.preview',action,features:opts},rounds);
    assert.match(p.detail,/备份/);
    return (await a.command({op:'access.apply',action,token:p.token,confirmed:true},rounds)).plugins.find(x=>x.id===id);
  };
  return {a,dir,base,env,cli,actions};
}
function legacy(a,id) {
  const file=j(id==='codex'?a.codexHome:a.folder,'hooks.json');
  const other=id==='codex'?{hooks:{Stop:[{hooks:[{type:'command',command:'unrelated'}]}]}}:{other:{Stop:[{command:'unrelated'}]}};
  fs.writeFileSync(file,JSON.stringify(other));
  applyHooks(id,a,inspectHooks(id,a).revision,true);
  setParticipant(j(a.dataDir,'participant'),id,true);
  return {file,other};
}
function pre(dir,id) {
  const key=randomUUID();
  return id==='agy'?{hookEventName:'PreToolUse',conversationId:key,rootConversationId:key,
    transcriptPath:j(dir,'transcript.jsonl'),lastUserInput:'private',workspacePaths:[dir],cwd:dir}:
    {hook_event_name:'PreToolUse',session_id:key,turn_id:randomUUID(),transcript_path:j(dir,'rollout.jsonl'),cwd:dir};
}
test('升级反重力保留独立入口，核实写前事件再交接，旧缓存不再处理任务',async t=>{
  const {a,dir,base,actions,cli}=setup(t);
  const old=bundles(j(base,'maintenance','participant-v1'),process.execPath,j(base,'core','participant.mjs'));
  const target=j(a.folder,'plugins',plugin);
  fs.cpSync(old.agy,target,{recursive:true});
  const {file,other}=legacy(a,'agy'),before=fs.readFileSync(file);
  assert.equal(pluginStatus('agy',a).generation,1);
  const p=await actions('agy','save');
  assert.ok(p.pending && p.legacy && !p.observed);
  assert.deepEqual(fs.readFileSync(file),before);
  assert.equal(a.hook('agy').installed,true);
  assert.equal(fs.existsSync(j(dir,'participant','agy.json')),false);
  if(process.argv.includes('--native')) cli('agy.exe','plugin','validate',target,'--strict','--json');
  await assert.rejects(actions('agy','activate'),/写前检查/);
  assert.deepEqual(await dispatchHook(dir,'agy',{hookEventName:'PreToolUse'},true),{});
  assert.equal(pluginStatus('agy',a).observed,false);
  assert.deepEqual(await dispatchHook(dir,'agy',pre(dir,'agy'),true),{});
  assert.equal(pluginStatus('agy',a).observed,true);
  const live=await actions('agy','activate');
  assert.ok(live.live && !live.pending && !live.legacy);
  assert.equal(a.hook('agy').approvalEnabled,true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),other);
  const item={harness:'agy',id:randomUUID(),cwd:dir,source:'desktop',file:j(dir,'transcript.jsonl')};
  const root=j(dir,'participant'),prompt='【圆桌 · 测试】\n示例';
  const participant=participantPlan(root,item,'peer','闲聊','固定顺序');
  const finish=armParticipant(root,{item,prompt,participant});
  const input={...pre(dir,'agy'),hookEventName:'PreInvocation',conversationId:item.id,rootConversationId:item.id,
    invocationNum:1,lastUserInput:prompt};
  assert.deepEqual(await dispatchHook(dir,'agy',input,false),{});
  assert.equal((await dispatchHook(dir,'agy',input,true)).injectSteps.length,1);
  finish(true);
  assert.equal((await actions('agy','save',{...full,approval:false})).approval,false);
  assert.equal(a.hook('agy').approvalEnabled,false);
  await actions('agy','save',{...full,approval:false,execution:false});
  assert.equal(a.hook('agy').installed,false);
  assert.equal((await actions('agy','remove')).generation,0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),other);
});
test('插件变更拒绝未确认、过期预览、未知文件、错误开关和忙碌状态',async t=>{
  const {a,actions}=setup(t);
  const action='plugin.agy.save',rounds={wire:{},busy:false};
  assert.throws(()=>a.command({op:'access.apply',action,confirmed:true},rounds),/预览/);
  const {token}=a.command({op:'access.preview',action,features:full},rounds);
  fs.writeFileSync(j(a.folder,'config.json'),'{}');
  await assert.rejects(a.command({op:'access.apply',action,token,confirmed:true},rounds),/变化/);
  await assert.rejects(actions('agy','save',{...full,execution:false}),/选择/);
  const p=previewPlugin('agy','save',full,a);
  await assert.rejects(applyPlugin('agy','save',full,a,p.revision,()=>false),/变化/);
  assert.equal((await actions('agy','save')).live,true);
  fs.writeFileSync(j(a.folder,'plugins',plugin,'custom'),'unrelated');
  assert.equal(a.hook('agy').installed,false);
  await assert.rejects(actions('agy','remove'),/接管/);
});
test('Codex 安装失败恢复现场，原始钩子与配置逐字节不变',async t=>{
  const {a,base,actions}=setup(t);
  const fake=j(base,'not-a-cli.exe');
  fs.writeFileSync(fake,'test');
  a.discover=()=>({prefs:{},codex:fake,agy:''});
  const {file}=legacy(a,'codex');
  const before=fs.readFileSync(file);
  await assert.rejects(actions('codex','save'),/已恢复/);
  assert.deepEqual(fs.readFileSync(file),before);
  assert.equal(pluginStatus('codex',a).generation,0);
});
test('本机 Codex 真实隔离升级，六事件均待信任时拒绝移除独立钩子',{skip:!process.argv.includes('--native')},async t=>{
  const {a,base,dir,env,cli,actions}=setup(t),exe=findCodex();
  assert.ok(exe);
  a.discover=()=>({prefs:{},codex:exe,agy:''});
  const old=bundles(j(base,'maintenance','participant-v1'),process.execPath,j(base,'core','participant.mjs'));
  cli(exe,'plugin','marketplace','add',old.marketplace);
  cli(exe,'plugin','add',plugin+'@'+market);
  const {file}=legacy(a,'codex'),before=fs.readFileSync(file);
  assert.equal(pluginStatus('codex',a).generation,1);
  const p=await actions('codex','save');
  assert.ok(p.pending && p.live);
  const command=JSON.parse(fs.readFileSync(p.path)).hooks.PreToolUse[0].hooks[0].command;
  const hook={configFile:p.path,pluginId:plugin+'@'+market,command};
  const trust=await codexMeetingTrust({exe,cwd:base,hook,env,participant:true,approval:true});
  assert.equal(trust.status,'blocked');
  assert.equal(trust.blocked.length,6);
  await dispatchHook(dir,'codex',pre(dir,'codex'),true);
  await assert.rejects(actions('codex','activate'),/信任/);
  assert.deepEqual(fs.readFileSync(file),before);
  assert.equal((await actions('codex','remove')).generation,0);
  assert.deepEqual(fs.readFileSync(file),before);
});
