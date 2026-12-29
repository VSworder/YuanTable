// One native package per host. The legacy task registration stays live until
// the user confirms a separate handover after native loading has been proved.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {check,CommandError} from './errors.mjs';
import {setupFiles,inspectHooks,applyHooks,codexMeetingTrust} from './hook-setup.mjs';
import {integrationState} from './task-hook.mjs';
import {plugin,market,setParticipant} from './participant.mjs';

const {directory,read,parse,local,identity,regular,sha}=setupFiles;
const join=path.join,version='2.0.0',selector=plugin+'@'+market;
const changed='接入文件、原生程序或设置已有变化，请重新检测并预览。';
const conflict='发现其他来源、版本或改动过的同名插件。请先核对原安装，圆桌没有接管。';
const unusable='无法核对插件文件或目录权限。请重新检测。';
const warn='插件加载与信任需在原程序确认，不会自动批准权限或重启。';
const safeArg=s=>check(!/["'%!&|^<>$;\u0060\u2018-\u201f]/u.test(s),'插件路径含不支持的命令字符，请换用普通本机路径。');
const encode=o=>Buffer.from(JSON.stringify(o));
const content=b=>b===null?null:sha(b);
const same=(a,b)=>typeof a==='string' && path.isAbsolute(a) && path.relative(a,b)==='';
const exists=f=>fs.lstatSync(f,{throwIfNoEntry:false});
const label=id=>id==='agy'?'Antigravity App':'Codex';

function specs(id,base,old=false) {
  const codex=id==='codex',node=local(fs.realpathSync.native(process.execPath));
  const entry=join(base,'core',old?'participant.mjs':'task-hook.mjs');
  safeArg(node+entry);
  const command=(codex?"& '"+node+"' '"+entry+"' codex":'@"'+node+'" "'+entry+'" agy')+(old?'':' plugin');
  const cmd=timeout=>({type:'command',timeout,command});
  const manifest={name:plugin,version:old?'1.0.0':version,description:old?
    'YuanTable · 仅为核实过的本次投递加载参会规则':'YuanTable · 参会、协作执行与按任务审批'};
  if(!codex) return {command,manifest:{...manifest,displayName:old?'YuanTable 参会':'YuanTable'},
    hooks:{[plugin]:{PreInvocation:[cmd(5)],...(!old?{PreToolUse:[{matcher:'.*',hooks:[cmd(10)]}],Stop:[cmd(3)]}:{})}}};
  const group=timeout=>[{hooks:[cmd(timeout)]}];
  const hooks={UserPromptSubmit:group(5),PostCompact:group(5)};
  if(!old) Object.assign(hooks,{PreToolUse:group(10),PostToolUse:group(3),Stop:group(3),
    PermissionRequest:[{matcher:'^Bash$',hooks:[cmd(140)]}]});
  return {command,manifest,hooks:{hooks}};
}
const catalog={name:market,interface:{displayName:'YuanTable'},plugins:[{name:plugin,
  source:{source:'local',path:'./plugins/'+plugin},category:'Developer Tools',
  policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'}}]};

// Resolve host junctions once. No following links inside an owned tree.
function checked(root,...parts) {
  let p=root;
  for(const part of parts) {
    p=join(p,part);
    const st=exists(p);
    if(st) check(st.isDirectory() && !st.isSymbolicLink(),conflict);
  }
  return p;
}
function only(dir,names) {
  if(exists(dir)) check(fs.readdirSync(dir).every(n=>names.includes(n)),conflict);
}
function filesAt(root,codex) {
  only(root,codex?['.codex-plugin','hooks']:['plugin.json','hooks.json']);
  if(!codex) return [join(root,'plugin.json'),join(root,'hooks.json')];
  const p=checked(root,'.codex-plugin'),h=checked(root,'hooks');
  only(p,['plugin.json']);only(h,['hooks.json']);
  return [join(p,'plugin.json'),join(h,'hooks.json')];
}

// Read only the two dedicated sections written by the native CLI. Never
// rewrite TOML from parsed fields or adopt a remote marketplace of this name.
function registration(raw,source) {
  const text=raw?.toString('utf8')??'';
  const section=key=>{
    const blocks=text.split(/(?=^\s*\[)/m).filter(x=>x.trimStart().startsWith('['+key+']'));
    check(blocks.length<=1,conflict);return blocks[0];
  };
  const origin=section('marketplaces.'+market);
  const active=section('plugins."'+selector+'"');
  if(origin) {
    const line=origin.match(/^\s*source\s*=\s*(.+?)\s*$/m)?.[1];
    const dir=line?.startsWith("'") && line.endsWith("'")?line.slice(1,-1):line && JSON.parse(line);
    check(/^\s*source_type\s*=\s*["']local["']\s*$/m.test(origin) && same(dir?.replace(/^\\\\\?\\/,''),source),conflict);
  } else check(!/^\s*\[.*marketplaces.*yuantable-local.*\]/m.test(text),conflict);
  if(active) check(origin && /^\s*enabled\s*=\s*true\s*$/m.test(active),'请先在 Codex 中启用已登记的 YuanTable 插件。');
  else check(!/^\s*\[.*plugins.*yuantable-participant@yuantable-local.*\]/m.test(text),conflict);
  return {market:!!origin,plugin:!!active};
}

function snapshot(id,access) {
  check(['codex','agy'].includes(id),'引擎不支持插件。');
  const codex=id==='codex',base=directory(local(access.base))[0],dataDir=access.dataDir;
  const home=directory(local(codex?access.codexHome:access.folder))[0];
  directory(base);directory(dataDir);
  const participant=checked(dataDir,'participant');
  const file=join(participant,id+'.plugin.json'), reg=join(participant,id+'.json');
  const state=integrationState(dataDir,id);
  const seen=state?join(participant,id+'-'+state.install+'.seen'):null;
  const observed=!!seen && read(seen)?.toString()===state.install;
  const old=inspectHooks(id,access);
  check(!old.problem,old.problem);
  const expected=specs(id,base), prior=specs(id,base,true);
  const backups=checked(home,'yuantable-backups');
  const installation=codex?checked(base,'maintenance','participant-v1','marketplace'):null;
  const config=join(home,codex?'config.toml':'config.json');
  const before=read(config);
  const native=codex?registration(before,installation):null;
  const registry=codex?join(checked(installation,'.agents','plugins'),'marketplace.json'):null;
  const cache=codex?checked(home,'plugins','cache',market,plugin):checked(home,'plugins',plugin);
  const source=codex?checked(installation,'plugins',plugin):cache;
  const src=filesAt(source,codex);
  let generation=0;
  if(exists(source)) {
    const [m,h]=src.map(f=>parse(read(f)));
    if(equal(m,prior.manifest) && equal(h,prior.hooks)) generation=1;
    else if(equal(m,expected.manifest) && equal(h,expected.hooks)) generation=2;
    else check(false,conflict);
  }
  let paths=src;
  if(codex) {
    only(installation,['plugins','.agents']);only(checked(installation,'plugins'),[plugin]);
    only(checked(installation,'.agents'),['plugins']);only(checked(installation,'.agents','plugins'),['marketplace.json']);
    check(!exists(registry) || equal(parse(read(registry)),catalog),conflict);
    check(!native.market || exists(registry),conflict);
    only(path.dirname(cache),[plugin]);
    if(native.plugin) {
      check(generation>0,conflict);
      const v=generation===1?'1.0.0':version;
      only(cache,[v]);paths=filesAt(checked(cache,v),true);
      check(paths.every((f,i)=>read(f)?.equals(read(src[i]))),conflict);
    } else {
      only(cache,[]);
      check(!generation || generation===2,conflict);
      generation=0;
    }
  } else if(before) {
    const entry=parse(before).plugins?.[plugin];
    check(entry!==false && entry?.enabled!==false,'反重力已停用此插件，请先在原程序核对。');
  }
  const exe=codex?access.discover().codex:'';
  const code=['task-hook.mjs','edit-hook.mjs','participant.mjs','participant/SKILL.md'].map(f=>join(base,'core',f));
  const ready=code.every(f=>read(f)?.length);
  const live=generation===2 && !!state;
  const pending=live && state.driver==='legacy';
  check(!state || generation===2,conflict);
  check(!live || pending || !old.installed,'发现重复的旧版任务钩子，请先核对接入。');
  const prefs=state?{participant:state.participant,execution:state.execution,approval:state.approval}:
    {participant:true,execution:!!old.installed,approval:!!old.installed && (!codex || !!old.approval)};
  const tracked=[...new Set([file,reg,config,...src,...paths,...(codex?[registry]:[])])];
  const rev=sha(JSON.stringify([id,base,home,old.revision,observed,exe,exe && identity(regular(exe)),
    ...[...tracked,...code].map(f=>[f,content(read(f))])]));
  const hook={name:label(id),id,command:expected.command,pluginId:selector,configFile:paths[1],
    revision:rev,installed:live && !pending && state.execution,guarded:live && !pending && state.execution,
    approval:live && !pending && state.approval,problem:''};
  const updatedCache=codex?filesAt(checked(cache,version),true):[];
  return {id,home,base,cache,config,backups,installation,registry,src,source,updatedCache,paths,exe,expected,old,native,
    tracked,reg,file,seen,observed,ready,rev,live,pending,prefs,state,generation,hook,codex};
}

export function effectiveHook(id,access) {
  const old=inspectHooks(id,access);
  if(!exists(join(access.dataDir,'participant',id+'.plugin.json'))) return old;
  try {
    const s=snapshot(id,access);
    if(s.pending) return {...old,command:old.command,revision:s.rev,approvalEnabled:!!old.installed && (id==='agy'||old.approval)};
    if(!s.ready) throw Error();
    return {...s.hook,approvalEnabled:s.hook.approval};
  } catch(e) {
    return {id,name:label(id),installed:false,guarded:false,approvalEnabled:false,approval:false,problem:e instanceof CommandError?e.message:unusable};
  }
}

export function pluginStatus(id,access) {
  try {
    const s=snapshot(id,access);
    return {id,name:label(id),live:s.live,pending:s.pending,legacy:!!s.old.installed,observed:s.observed,
      generation:s.generation,...s.prefs,path:s.paths[1],problem:s.ready?'':'本程序缺少插件文件。'};
  } catch(e) {return {id,name:label(id),problem:e instanceof CommandError?e.message:unusable};}
}

function plan(id,op,features,access) {
  const s=snapshot(id,access);
  check(s.ready && ['save','activate','remove'].includes(op),unusable);
  const remove=op==='remove',activate=op==='activate';
  if(remove) check(s.live,'请先核对当前安装。');
  if(activate) {
    check(s.pending && s.observed,'请重新加载宿主并在原窗口正常使用一次工具，检测到新版写前检查后再交接。');
  }
  if(s.codex && (!s.live || activate || remove)) check(s.exe,'请先选择可用的本机 Codex。');
  const opts=op==='save' || (activate && features)?features:s.prefs;
  check(opts && ['participant','execution','approval'].every(k=>typeof opts[k]==='boolean') &&
    (!opts.approval || opts.execution),'请核对参会、协作执行和审批选择。');
  const prefs={participant:opts.participant,execution:opts.execution,approval:opts.approval};
  const pending=!activate && !remove && !!s.old.installed;
  const confirmLabel=remove?'确认移除插件':activate?'交接并移除旧钩子':s.live?'保存功能':s.generation?'升级插件':'安装插件';
  const detail=[label(id)+' · '+confirmLabel+' · '+plugin,'',
    remove?'移除本机插件和功能登记。保留历史、备份与 Sidecar。'+(s.pending?'仍保留独立执行钩子。':''):
    ['参会规则 '+(prefs.participant?'开':'关')+'　协作执行 '+(prefs.execution?'开':'关')+'　按任务审批 '+(prefs.approval?'可选':'关'),
     '原程序在所有会话调用本机脚本。输入可能含提示词、路径、工具参数和结果。参会只为核实的投递补规则，关闭时随消息附带规则。',
     '执行提供提醒、短讯与协作检查，可拒绝未取得编辑权的写入。宿主未加载、超时或间接写入可能漏检。关闭时这些检查不可用。',
     '圆桌审批仍需逐任务开启。核实后的命令、目录与理由可显示在本机，等待你单次决定。不会代批。',
     s.codex?'事件　UserPromptSubmit、PostCompact、PreToolUse、PostToolUse、Stop、PermissionRequest（Bash）':
       '事件　PreInvocation、PreToolUse、Stop。反重力审批仍核对原窗口，消息接续仍需 Sidecar。',
     pending?'迁移期间保留旧执行钩子，规则暂随消息发送。待宿主加载后再完成迁移，所选功能届时生效。':
       activate?'确认后交给插件处理，只移除下列配置中核对一致的圆桌旧钩子。不会删除其他钩子。\n'+s.old.configFile:warn,
     '命令',s.expected.command].join('\n'),
    '插件文件',...s.src,...(s.codex?['本地市场与 Codex 配置（安装和移除通过本机 Codex 执行）',s.registry,s.config,s.exe]:[]),
    '本机功能登记',s.file,'备份位置（可能含敏感配置，请勿转发）',s.backups].join('\n');
  return {s,prefs,pending,detail,confirmLabel};
}

export function previewPlugin(id,op,features,access) {
  const {s,prefs,detail,confirmLabel}=plan(id,op,features,access);
  return {revision:s.rev,features:prefs,detail,confirmLabel};
}

function replace(file,bytes) {
  regular(file);
  if(bytes===null) {
    if(exists(file)) fs.unlinkSync(file);
    return;
  }
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const tmp=file+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(tmp,bytes,{flag:'wx',mode:0o600,flush:true});
    fs.renameSync(tmp,file);
    check(read(file)?.equals(bytes),unusable);
  } finally {if(exists(tmp)) fs.unlinkSync(tmp);}
}

function archive(s) {
  const backup=join(s.backups,'plugin-'+s.id+'-'+randomUUID());
  fs.mkdirSync(backup,{recursive:true,mode:0o700});
  directory(backup);
  const files=new Map();
  const list=[];
  for(const f of new Set([...s.tracked,s.old.configFile,...s.updatedCache,...(s.seen?[s.seen]:[])])) {
    const bytes=read(f);
    files.set(f,bytes);
    const name=list.length+'.bak';
    if(bytes!==null) replace(join(backup,name),bytes);
    list.push({file:f,copy:bytes===null?null:name,sha256:content(bytes)});
  }
  replace(join(backup,'files.json'),encode(list));
  return {backup,files};
}

function native(s,access,...args) {
  const r=spawnSync(s.exe,['plugin',...args],{cwd:s.base,windowsHide:true,timeout:20000,
    env:{...access.env,CODEX_HOME:access.codexHome}});
  check(r.status===0 && !r.error,'本机 Codex 未完成插件登记。请检查 CLI 版本和备份。');
}
function install(s,access) {
  replace(s.src[0],encode(s.expected.manifest));
  replace(s.src[1],encode(s.expected.hooks));
  if(s.codex) {
    if(!exists(s.registry)) replace(s.registry,encode(catalog));
    if(!s.native.market) native(s,access,'marketplace','add',s.installation);
    native(s,access,'add',selector);
  }
  check(snapshot(s.id,access).generation===2,'原生插件安装核对失败。');
}

function removePlugin(s,access) {
  if(s.codex) {
    native(s,access,'remove',selector);
    native(s,access,'marketplace','remove',market);
    replace(s.registry,null);
  }
  for(const file of s.src) replace(file,null);
  if(s.codex) for(const f of s.src) fs.rmdirSync(path.dirname(f));
  fs.rmdirSync(s.source);
  if(s.seen) replace(s.seen,null);
  replace(s.file,null);
}

// The native CLI manages its own cache and TOML. Keep a byte-exact before
// image and only touch the two specific versions owned by this installation.
function restore(s,files) {
  for(const [file,bytes] of files) {
    if(content(read(file))===content(bytes)) continue;
    replace(file,bytes);
  }
  if(s.codex && !s.live) {
    for(const dir of [...s.updatedCache.map(f=>path.dirname(f)),join(s.cache,version)])
      if(exists(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
  }
  if(!s.generation && files.get(s.src[0])===null) {
    for(const dir of [path.dirname(s.src[0]),path.dirname(s.src[1]),s.source])
      if(exists(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
  }
}

export async function applyPlugin(id,op,features,access,revision,idle) {
  const {s,prefs,pending}=plan(id,op,features,access);
  check(s.rev===revision,changed);
  const activate=op==='activate',remove=op==='remove';
  if(activate && s.codex) {
    const status=await codexMeetingTrust({exe:s.exe,cwd:s.base,hook:s.hook,participant:true,approval:true,
      env:{...access.env,CODEX_HOME:access.codexHome}});
    check(status.status==='trusted',status.status==='blocked'?
      '请先在 Codex 核对并信任插件事件　'+status.blocked.join('、'):'无法核实 Codex 插件信任，已保留旧钩子。');
  }
  check(idle() && snapshot(id,access).rev===revision,changed);
  const {backup,files}=archive(s);
  check(snapshot(id,access).rev===revision,changed);
  try {
    if(!s.live) install(s,access);
    setParticipant(path.dirname(s.file),id,!remove && !pending && prefs.participant);
    if(remove) removePlugin(s,access);
    else {
      replace(s.file,encode({v:2,id,install:s.state?.install??randomBytes(16).toString('hex'),
        driver:pending?'legacy':'plugin',...prefs}));
      if(activate) applyHooks(id,access,s.old.revision,false);
    }
    const after=snapshot(id,access);
    check(remove?!after.generation:after.live && after.pending===pending && equal(after.prefs,prefs),changed);
    const notice=remove?'插件已移除。请重新加载原程序。':pending?
      '新版已登记，执行仍由旧钩子处理。请核对信任，重新加载原程序并使用一次工具，再完成迁移。':
      activate?'插件已接管，旧钩子已移除。':s.live?'功能已保存。':'插件已登记。'+warn;
    return label(id)+' · '+notice+'\n备份　'+backup;
  } catch(e) {
    let restored=false;
    try { restore(s,files);restored=snapshot(id,access).rev===revision; } catch {}
    throw new CommandError('ACCESS',(e instanceof CommandError?e.message:unusable)+
      (restored?' 已恢复变更前的文件。':' 恢复未能完全核对，请暂停使用并检查备份。')+'\n备份　'+backup);
  }
}
