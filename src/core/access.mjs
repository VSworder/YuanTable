import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { check, CommandError } from './errors.mjs';
import { findCodex } from './codex-session.mjs';
import { inspectSidecar, applySidecar } from './sidecar-setup.mjs';
import { applyHooks, codexMeetingTrust } from './hook-setup.mjs';
import { effectiveHook, pluginStatus, previewPlugin, applyPlugin } from './plugin-setup.mjs';
import { hookAdapters } from './task-hook.mjs';

const local=p=>typeof p==='string' && path.isAbsolute(p) && !/^[\\/]{2}|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(p) &&
  (process.platform!=='win32' || /^[a-z]:[\\/][^:]+$/i.test(p));
const same=(a,b)=>!!(a && b) && path.relative(a,b)==='';
function file(p) {
  if(!local(p)) return false;
  try {return !!fs.statSync(p,{throwIfNoEntry:false})?.isFile();}
  catch(e) {if(!['EPERM','EACCES','ENOTDIR'].includes(e.code)) throw e; return false;}
}

// Inspect only known installation layouts. Don't run a candidate to discover it.
export function findAntigravity(env=process.env) {
  const roots=[];
  if(env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA,'Programs','antigravity'));
  for(const p of [env.ProgramFiles,env['ProgramFiles(x86)']]) if(p) roots.push(path.join(p,'Antigravity'));
  for(const part of (env.PATH || '').split(path.delimiter)) {
    const dir=part.trim().replaceAll('"','');
    if(!local(dir)) continue;
    if(file(path.join(dir,'Antigravity.exe'))) roots.push(dir);
    if(file(path.join(dir,'antigravity.cmd')) || file(path.join(dir,'antigravity'))) {
      for(const up of ['.','..','../..','../../..']) roots.push(path.resolve(dir,up));
    }
  }
  for(const dir of new Set(roots)) {
    const server=path.join(dir,'resources','bin','language_server.exe');
    if(file(server)) return server;
  }
  return '';
}

function normalize(p,agy) {
  if(p==='') return '';
  check(local(p),'请选择本机的完整程序路径。');
  if(agy && path.basename(p).toLowerCase()==='antigravity.exe') {
    check(file(p),'未找到选择的 Antigravity.exe。');
    p=path.join(path.dirname(p),'resources','bin','language_server.exe');
  }
  const required=agy?'language_server.exe':'codex.exe';
  check(path.basename(p).toLowerCase()===required && file(p),'未找到 '+required+'，请重新选择。');
  return path.normalize(p);
}
function readSettings(file) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat) return {raw:null,codex:'',agy:''};
  check(stat.isFile() && stat.size<=32768 && stat.nlink===1,'圆桌路径设置异常，请核对文件。');
  const raw=fs.readFileSync(file,'utf8');
  let o;
  try {o=JSON.parse(raw);} catch {throw new CommandError('INVALID','圆桌路径设置损坏，请核对文件。');}
  check(o?.version===1 && [['codex','codex.exe'],['agy','language_server.exe']].every(([k,name])=>
    o[k]==='' || local(o[k]) && path.basename(o[k]).toLowerCase()===name),'圆桌路径设置格式异常，请核对文件。');
  return {raw,codex:o.codex,agy:o.agy};
}

const failure={
  'missing-config':'请先在反重力 App 完成初始设置。','missing-app':'请检查反重力和圆桌的程序路径。',
  'invalid-config':'反重力配置无法解析，未覆盖。','invalid-sidecars':'反重力组件列表异常，未覆盖。',
  conflict:'发现同名组件或本地改动，未接管。',changed:'预览后配置或文件已变化，请重新核对。',
  rollback:'回滚未完成，请检查备份与配置。',backup:'配置备份核对失败，请检查备份与实际状态。',
  verify:'组件写入后核对未通过，请刷新并检查备份。'
};

// Only the local desktop's stdio commands enter this object. Never expose
// installation to the Sidecar polling port, an agent message or a help file.
export class LocalAccess {
  constructor(dir,{base=path.resolve(import.meta.dirname,'..'),home=os.homedir(),env=process.env}={}) {
    this.settingsFile=path.join(dir,'local-access.json');
    this.dataDir=dir;
    this.base=base;
    this.env=env;
    this.home=home;
    this.folder=path.join(home,'.gemini','config');
    this.codexHome=env.CODEX_HOME || path.join(home,'.codex');
    this.agyHome=path.join(home,'.gemini','antigravity');
  }
  discover() {
    const prefs=readSettings(this.settingsFile);
    const codex=prefs.codex?(file(prefs.codex)?prefs.codex:''):findCodex(this.env,this.home) || '';
    const agy=prefs.agy?(file(prefs.agy)?prefs.agy:''):findAntigravity(this.env);
    return {prefs,codex,agy};
  }
  hook(id) {
    return hookAdapters.has(id)?effectiveHook(id,this):null;
  }
  meetingTrust(exe,cwd,hook,approval) {
    return codexMeetingTrust({exe,cwd,hook,approval,env:{...this.env,CODEX_HOME:this.codexHome}});
  }
  inspect() {
    const {prefs,codex,agy}=this.discover();
    const options={folder:this.folder,base:this.base,app:agy};
    const info=inspectSidecar(options);
    const problem=info.problem || '';
    const owned=!!info.installed && !problem && !!info.revision;
    const bound=owned && same(info.installedBase,this.base) && same(info.installedApp,agy);
    const canEnable=!!(info.available && agy && !problem && info.revision &&
      (!bound || !info.enabled || !info.matched));
    const result={
      codex,agy,codexHome:this.codexHome,agyHome:this.agyHome,settingsFile:this.settingsFile,
      codexOverride:prefs.codex,agyOverride:prefs.agy,
      codexIndex:fs.existsSync(path.join(this.codexHome,'sessions')),
      agyIndex:file(path.join(this.agyHome,'conversation_summaries.db')),
      base:this.base,node:process.execPath,installedBase:info.installedBase || '',
      installed:!!info.installed,enabled:!!info.enabled,available:!!info.available,matched:!!info.matched,
      configFile:info.configFile,componentDir:info.componentDir,backupDir:info.backupDir,
      problem,canEnable,canDisable:owned && !!info.enabled,canUninstall:owned && !info.enabled
    };
    return {result,options,prefs,revision:info.revision,bound,binding:info.legacy?'':info.binding};
  }
  configureWire(wire) {
    const {result,bound,binding}=this.inspect();
    wire.exe=result.codex || undefined;
    // An existing verified install remains usable without any silent update.
    const permitted=bound && result.enabled && !!result.agy;
    if(wire.server && (!permitted || binding!==wire.binding)) wire.close();
    wire.sidecarAllowed=permitted;
    wire.binding=permitted?binding:null;
    wire.error=permitted?null:'反重力 Sidecar 未就绪。请打开「本机接入」核对安装位置与启用状态。';
  }
  savePaths(c,previous) {
    const codex=normalize(c.codex,false),agy=normalize(c.agy,true);
    const text=JSON.stringify({version:1,codex,agy},null,2)+'\n';
    check(Buffer.byteLength(text)<=32768,'路径过长。');
    if(previous.raw===text || (!codex && !agy && previous.raw===null)) return;
    const target=this.settingsFile;
    const temp=target+'.'+randomUUID()+'.tmp';
    try {
      fs.writeFileSync(temp,text,{flag:'wx',flush:true});
      check(readSettings(target).raw===previous.raw,'路径设置已有变化，请刷新后重试。');
      fs.renameSync(temp,target);
    } finally {if(fs.existsSync(temp)) fs.unlinkSync(temp);}
  }
  command(c,rounds) {
    try { return this.handle(c,rounds); }
    catch(e) {
      this.review=null;
      if(e instanceof CommandError) throw e;
      throw new CommandError('ACCESS',failure[e.setup] || (e.setup?e.message:'无法核对接入状态，请检查文件权限和备份，再刷新。'));
    }
  }
  handle(c,rounds) {
    const {wire}=rounds;
    const previous=this.review;
    this.review=null;
    const {result:s,revision,options,prefs}=this.inspect();
    const show=(data,notice='')=>{
      const notes=[notice];
      if(data.codexOverride && !data.codex) notes.push('手选 Codex 路径已失效，请重新选择或恢复自动查找。');
      if(data.agyOverride && !data.agy) notes.push('手选反重力路径已失效，请重新选择或恢复自动查找。');
      if(data.installed && !same(data.installedBase,this.base)) notes.push('组件绑定在另一份圆桌。迁移后旧版将不能使用该组件。');
      if(data.installed && data.enabled && !data.matched) notes.push('已有组件与当前版本或路径不一致，未自动替换。');
      if(data.enabled && !wire.server) notes.push('打开原会话圆桌后检查实时连接。');
      const hooks=Array.from(hookAdapters.keys(),id=>{
        const {name,installed,guarded,approval,problem,configFile}=this.hook(id);
        return {id,name,installed,guarded:!!guarded,approval:!!approval,problem,configFile};
      });
      const plugins=Array.from(hookAdapters.keys(),id=>pluginStatus(id,this));
      return {...data,hooks,plugins,connected:!!wire.connected,notice:notes.filter(Boolean).join('\n')};
    };
    if(c.op==='access.status') return show(s);
    check(!rounds.busy,'发言或核对进行中，请结束后再更改本机接入。');
    const refresh=()=>{
      rounds.review=null;
      const listening=!!wire.server;
      wire.close();
      this.configureWire(wire);
      if(listening && wire.sidecarAllowed) wire.start();
    };
    if(c.op==='access.paths') {
      this.savePaths(c,prefs);
      refresh();
      return show(this.inspect().result,'仅保存了圆桌的程序路径。没有安装、启用或更新任何组件。');
    }
    const action=c.action;
    const pluginChange=typeof action==='string' && /^plugin\.(codex|agy)\.(save|activate|remove)$/.exec(action);
    if(pluginChange) {
      const [,id,op]=pluginChange;
      if(c.op==='access.preview') {
        const token=randomUUID();
        const {features,revision,detail,confirmLabel}=previewPlugin(id,op,c.features,this);
        this.review={token,action,revision,features,expires:Date.now()+120000};
        return {token,detail,confirmLabel};
      }
      check(c.op==='access.apply' && c.confirmed===true && previous && previous.token===c.token &&
        previous.action===action && Date.now()<previous.expires,'请重新预览插件变更。');
      return applyPlugin(id,op,previous.features,this,previous.revision,()=>!rounds.busy)
        .then(notice=>{rounds.review=null;return show(this.inspect().result,notice);})
        .catch(e=>{
          if(e instanceof CommandError) throw e;
          throw new CommandError('ACCESS','无法完成插件变更，请核对本机目录与备份。');
        });
    }
    const change=typeof action==='string' && /^hook\.([a-z]+)\.(enable|remove)$/.exec(action);
    if(change) {
      const id=change[1], enable=change[2]==='enable', info=this.hook(id);
      check(!hookAdapters.has(id) || !pluginStatus(id,this).live,'请在插件中调整执行功能。');
      check(info && !info.problem && info.revision && info.installed!==enable,
        info?.problem || '执行钩子状态已变化或不可用，请重新检测。');
      if(c.op==='access.preview') {
        const token=randomUUID();
        this.review={token,action,revision:info.revision,expires:Date.now()+120000};
        return {token,detail:info.detail,confirmLabel:info.confirmLabel};
      }
      check(c.op==='access.apply' && c.confirmed===true && previous && previous.token===c.token &&
        previous.action===action && previous.revision===info.revision && Date.now()<previous.expires,
        '钩子授权已失效或配置已变化，请重新预览。');
      const {backup}=applyHooks(id,this,info.revision,enable);
      rounds.review=null;
      return show(s,info.name+(enable?' 执行钩子已登记。请在原程序核对信任并重新加载，实际触发以执行记录为准。':
        ' 执行钩子已移除，请重新加载原程序。')+(backup?'\n备份　'+backup:''));
    }
    const allowed=action==='enable'?s.canEnable:action==='disable'?s.canDisable:
      action==='uninstall'?s.canUninstall:false;
    check(allowed,s.problem || '当前状态不允许该操作，请刷新。卸载前须先停用。');
    if(c.op==='access.preview') {
      const migrate=s.installed && !same(s.installedBase,s.base);
      const confirmLabel=action==='enable'?(!s.installed?'安装并启用':migrate?'迁移并启用':s.matched?'启用组件':'更新并启用'):
        action==='disable'?'停用组件':'卸载组件';
      const lines=['反重力 App · YuanTable 专属组件 yuantable-desktop',''];
      if(action==='enable') {
        lines.push('由反重力 App 在沙箱外启动 Node 后台进程，随 App 运行，轮询本机圆桌。使用 App 的原权限把你确认的材料作为用户消息送入选择的原会话。原窗口会留下记录，调用可能消耗额度。',
          '本次只设置组件，不发消息，不会自动重启 App。','',
          '将写入桌面接入脚本、启动清单和归属记录',s.componentDir,
          '启动程序',s.node,'调用的反重力程序',s.agy,'绑定圆桌目录',s.base);
        if(migrate) lines.push('将替换这份圆桌的绑定，旧版会失去连接',s.installedBase);
      } else {
        lines.push(action==='disable'?'关闭本组件的启用开关，保留已装文件。':
          '移除已核实的圆桌组件文件和对应登记。备份、其他集成及本地会话数据会保留。',
          '不能撤回已投递的消息。请自行重启反重力 App 以结束已加载的旧进程。','',
          '组件目录',s.componentDir,'原绑定目录',s.installedBase);
      }
      lines.push('涉及的反重力全局配置（只改本项，保留其他集成）',s.configFile,
        '已有文件发生改动前先备份到',s.backupDir,'备份可能含其他应用配置，请勿转发。');
      const token=randomUUID();
      this.review={token,action,revision,settings:prefs.raw,expires:Date.now()+120000};
      return {token,detail:lines.join('\n'),confirmLabel};
    }
    check(c.op==='access.apply' && c.confirmed===true && previous && previous.token===c.token &&
      previous.action===action && previous.revision===revision && previous.settings===prefs.raw &&
      Date.now()<previous.expires,'授权未确认、已过期或配置发生变化，请重新查看变更。');
    const applied=applySidecar(action,options,revision);
    refresh();
    const label=action==='enable'?'组件已安装并启用，反重力 App 重新加载后生效。':
      action==='disable'?'组件已停用。请重启反重力 App 结束旧进程。':'组件已卸载。请重启反重力 App 结束旧进程。';
    return show(this.inspect().result,label+(applied.backup?'\n备份　'+applied.backup:''));
  }
}
