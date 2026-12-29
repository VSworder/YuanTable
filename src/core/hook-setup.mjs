// Only access.preview / access.apply may offer these changes to the local user.
// The hook process cannot configure hooks or confer trust on itself.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CommandError, check } from './errors.mjs';

const group='yuantable-task-v1';
const conflict='圆桌钩子重复、不完整、已改动或绑定其他程序目录。请先回原目录核对，未接管。';
const invalid='hooks.json 格式异常、存在重复键或包含无法安全保留的值。请先核对原配置。';
const changed='钩子配置、路径、程序或操作已变化，请重新预览并确认。';
const io='无法核对或写入钩子配置。请检查路径、权限和备份。';
const limit=1024*1024;
const sha=data=>createHash('sha256').update(data).digest('hex');
const object=v=>!!v && typeof v==='object' && !Array.isArray(v);
const stat=p=>fs.lstatSync(p,{bigint:true,throwIfNoEntry:false});
const identity=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].map(String);

function local(s) {
  check(typeof s==='string' && path.isAbsolute(s) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s) &&
    !/^[\\/]{2}/.test(s) && !s.split(/[\\/]/).some(p=>/[. ]$/.test(p)) &&
    (process.platform!=='win32'||/^[a-z]:[\\/][^:]+$/i.test(s)),
    '请使用本机绝对路径。');
  return path.normalize(s);
}

function directory(dir) {
  const s=stat(dir);
  check(s?.isDirectory() && !s.isSymbolicLink(),'未找到本机目录，或目录是链接。请先核对路径。');
  return [local(fs.realpathSync.native(dir)),String(s.dev),String(s.ino)];
}

function regular(file) {
  const s=stat(file);
  check(!s || (s.isFile() && s.nlink===1n && !s.isSymbolicLink()),'钩子需要普通文件，不能使用链接。');
  return s;
}

function read(file) {
  const s=regular(file);
  if(!s) return null;
  check(s.size<=limit,invalid);
  return fs.readFileSync(file);
}

function parse(before) {
  if(before===null) return {};
  try {
    const raw=new TextDecoder('utf-8',{fatal:true}).decode(before);
    const config=JSON.parse(raw,(_,v,c)=>{
      if(typeof v==='number') check(Number.isFinite(v) && (!Number.isInteger(v)||Number.isSafeInteger(v)) &&
        JSON.stringify(v)===c.source,invalid);
      return v;
    });
    check(object(config),invalid);
    // JSON.parse accepts duplicate names and keeps the last one. Scan only keys
    // and object boundaries in the already syntax-checked text, including escapes.
    const levels=[];
    for(const [token] of raw.matchAll(/[{}]|"(?:\\.|[^"\\])*"\s*:?/g)) {
      if(token==='{') levels.push(new Set());
      else if(token==='}') levels.pop();
      else if(token.endsWith(':')) {
        const key=JSON.parse(token.slice(0,-1));
        check(!levels.at(-1).has(key),invalid);
        levels.at(-1).add(key);
      }
    }
    return config;
  } catch { throw new CommandError('INVALID',invalid); }
}

// The two reminder hooks and later three-hook write gate stay removable.
// Adding approval support always requires another explicit installation.
function edit(id,config,command) {
  const hook={type:'command',command,timeout:3};
  const pre={...hook,timeout:10};
  const reserved=value=>/task-hook\.mjs/i.test(JSON.stringify(value));
  if(id==='agy') {
    const legacy={PreInvocation:[hook],Stop:[hook]};
    // Tool events require matcher groups. The old flat entry looked installed
    // but did not run, so allow its removal without advertising a write gate.
    const flat={...legacy,PreToolUse:[pre]};
    const definition={...legacy,PreToolUse:[{matcher:'.*',hooks:[pre]}]};
    const installed=Object.hasOwn(config,group);
    const guarded=installed && isDeepStrictEqual(config[group],definition);
    if(installed) {
      check(guarded || isDeepStrictEqual(config[group],legacy) || isDeepStrictEqual(config[group],flat),conflict);
      delete config[group];
    }
    const handler=h=>object(h) && (!('type' in h)||h.type==='command') &&
      typeof h.command==='string' && h.command.trim();
    for(const [name,entry] of Object.entries(config)) {
      check(object(entry) && (!('enabled' in entry) || typeof entry.enabled==='boolean'),invalid);
      check(name.toLowerCase()!==group && !reserved(entry),conflict);
      for(const event of Object.keys(definition)) if(event in entry)
        check(Array.isArray(entry[event]) && entry[event].every(h=>handler(h) ||
          event==='PreToolUse' && object(h) && (!('matcher' in h)||typeof h.matcher==='string') &&
          Array.isArray(h.hooks) && h.hooks.every(handler)),invalid);
    }
    if(!installed) config[group]=definition;
    return {installed,guarded};
  }
  if(!Object.hasOwn(config,'hooks')) config.hooks={};
  const hooks=config.hooks,definition={hooks:[hook]};
  check(object(hooks),invalid);
  const events={PostToolUse:definition,Stop:definition,PreToolUse:{hooks:[pre]},
    PermissionRequest:{matcher:'^Bash$',hooks:[{...hook,timeout:140}]}};
  const found=new Set();
  for(const [name,groups] of Object.entries(hooks)) {
    check(Array.isArray(groups) && groups.every(g=>object(g) && Array.isArray(g.hooks) &&
      (!('matcher'in g)||typeof g.matcher==='string') && g.hooks.every(h=>object(h) && typeof h.type==='string' &&
      (h.type!=='command'||(typeof h.command==='string'&&h.command.trim())))),invalid);
    if(!Object.hasOwn(events,name)) continue;
    const index=groups.findIndex(g=>isDeepStrictEqual(g,events[name]));
    if(index!==-1) {
      groups.splice(index,1);
      if(!groups.length) delete hooks[name];
      found.add(name);
    }
  }
  check(!reserved(config) && (!found.size || found.has('PostToolUse') && found.has('Stop')) &&
    (!found.has('PermissionRequest') || found.has('PreToolUse')),conflict);
  if(!found.size) for(const [name,entry] of Object.entries(events)) (hooks[name]??=[]).push(entry);
  return {installed:!!found.size,guarded:found.has('PreToolUse'),approval:found.has('PermissionRequest')};
}

function hookCommand(id,config,node,script) {
  const quote=p=>"'"+p.replaceAll("'","''")+"'";
  // Antigravity wraps the command in cmd /c. Avoid a leading quote.
  const format=(exe,file)=>id==='codex'?"& "+quote(exe)+" "+quote(file)+" codex":
    '@"'+exe+'" "'+file+'" agy';
  const expected=format(node,script);
  if(process.platform!=='win32') return expected;
  // A Windows launcher may change path casing. Keep the exact installed
  // spelling only when both paths still name the very same files. All event
  // groups must then match this one command byte for byte in edit().
  const groups=id==='codex'?config.hooks?.Stop:config[group]?.Stop;
  if(!Array.isArray(groups)) return expected;
  for(const entry of groups) {
    const saved=(id==='codex'?entry?.hooks?.[0]:entry)?.command;
    if(typeof saved!=='string' || saved.toLowerCase()!==expected.toLowerCase()) continue;
    if(saved===expected) return expected;
    const match=id==='codex'?/^& '((?:[^']|'')+)' '((?:[^']|'')+)' codex$/.exec(saved):
      /^@"([^"]+)" "([^"]+)" agy$/.exec(saved);
    if(!match) continue;
    const [exe,file]=match.slice(1).map(p=>id==='codex'?p.replaceAll("''","'"):p);
    if(format(exe,file)===saved && fs.realpathSync.native(exe)===fs.realpathSync.native(node) &&
        fs.realpathSync.native(file)===fs.realpathSync.native(script)) return saved;
  }
  return expected;
}

function plan(id,options,info) {
  check(id==='codex'||id==='agy','此引擎尚未支持圆桌钩子。');
  info.name=id==='codex'?'Codex':'Antigravity App';
  const home=local(id==='codex'?options.codexHome:options.folder);
  const base=local(options.base);
  const folder=directory(home);
  const file=info.configFile=path.join(folder[0],'hooks.json');
  const backups=path.join(folder[0],'yuantable-backups');
  if(stat(backups)) directory(backups);
  const node=local(process.execPath),script=path.join(base,'core','task-hook.mjs');
  check(!/["%!&|^<>`$;\u2018-\u201f]/u.test(node+script),'钩子命令路径含有不安全的符号，请换用其他目录。');
  const before=read(file);
  const config=parse(before);
  const command=hookCommand(id,config,node,script);
  const {installed,guarded,approval}=edit(id,config,command);
  if(installed && id==='codex') Object.defineProperty(info,'command',{value:command});
  info.installed=installed;
  directory(base);
  directory(path.dirname(script));
  const code=read(script);
  const gate=path.join(base,'core','edit-hook.mjs'),gateCode=read(gate);
  const ready=!!(code?.length && gateCode?.length);
  check(installed || ready,'未找到完整的圆桌任务钩子，请使用完整程序目录。');
  info.guarded=guarded && ready;
  info.approval=!!approval && ready;
  const after=Buffer.from(JSON.stringify(config,null,2)+'\n');
  check(after.length<=limit,'钩子配置过大，未更改。');
  const action=installed?'卸载':'安装',legacy=installed && !guarded;
  const permissions=id==='codex' && (!installed || approval);
  info.detail=[info.name+' · '+action+(legacy?'旧版圆桌任务提醒':'圆桌任务提醒与编辑权检查')+(permissions?'及可选审批':''),
    (legacy?'':'PreToolUse · ')+(id==='codex'?'PostToolUse · Stop':'PreInvocation · Stop')+(permissions?' · PermissionRequest（Bash）':''),
    '用户级钩子会在所有会话触发，以当前用户权限运行本地 Node 脚本。引擎传入的数据可能含提示词、工具输入与结果。提醒只给匹配的圆桌任务发送固定短句，不自动续跑。提醒可能保留在原会话。',
    ...(permissions?['桌内审批默认关闭。仅在逐次勾选的任务中，核对原会话和轮次后，将待批命令、目录和理由送到本机圆桌，等待本人允许本次或拒绝。最多等待 120 秒，未决定时交由 Codex 正常处理。']:
      id==='codex' && !legacy?['此版本未登记桌内审批。需要此功能时，请卸载旧版后再预览并确认安装新版。']:[]),
    legacy?'旧版仅提供提醒。需要编辑权检查时，请卸载旧版后再预览并确认安装新版。':
      '受管任务的读写检查会把操作类型、工具目录、文件路径和会话核对凭据传给本机圆桌。读取无锁，依赖与施工提示每任务最多三次。可拒绝未获编辑权的写入。脚本间接写入、引擎未加载钩子或钩子超时可能漏检。',
    '本次仅'+action+'上述钩子，保留其他配置。不会自动信任钩子、重启应用或调用模型。',
    id==='codex'?'安装后请在 Codex 中核对钩子、信任与加载状态。':'请在反重力 App 核对钩子与信任设置。此配置也可能被反重力 CLI 或 IDE 加载。',
    '命令',command,'配置文件',file,
    before===null?'将新建配置文件，暂无旧文件需要备份。':'原文件将先备份到 '+backups+'，备份可能含敏感内容，请勿分享。'
  ].join('\n');
  info.confirmLabel='确认'+action+'钩子';
  info.revision=sha(JSON.stringify([id,home,folder,command,identity(regular(node)),code && [identity(regular(script)),sha(code)],
    gateCode && [identity(regular(gate)),sha(gateCode)],before && [identity(regular(file)),sha(before)],sha(after),installed]));
  return {file,before,after,backups};
}

export function inspectHooks(id,options) {
  const info={id,name:'',installed:false,guarded:false,approval:false,problem:'',configFile:'',revision:'',detail:'',confirmLabel:''};
  try { plan(id,options,info); }
  catch(e) { info.problem=e instanceof CommandError?e.message:io; }
  return info;
}

// Ask a fresh local Codex process about configuration, never start/resume a
// thread. No task, meeting, native session id or CLI credential goes over RPC.
function listHooks(exe,cwd,env,launch,timeout) {
  return new Promise(resolve=>{
    const child=launch(exe,['app-server','--stdio','-c','analytics.enabled=false'],
      {cwd,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
    const decoder=new StringDecoder('utf8');
    let buffer='',size=0,initialized=false,done=false;
    const timer=setTimeout(()=>finish(),timeout);
    function finish(result) {
      if(done) return;
      done=true;
      clearTimeout(timer);
      child.stdin.end();
      setTimeout(()=>{
        if(child.exitCode===null && child.signalCode===null) child.kill();
      },350).unref();
      resolve(result);
    }
    const send=msg=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
    child.once('error',()=>finish());
    child.once('close',()=>finish());
    child.stdin.on('error',()=>finish());
    child.stdout.on('error',()=>finish());
    child.stdout.on('data',chunk=>{
      if(done) return;
      size+=chunk.length;
      if(size>2*1024*1024) return finish();
      buffer+=decoder.write(chunk);
      let end;
      while(!done && (end=buffer.indexOf('\n'))>=0) {
        const line=buffer.slice(0,end).trim();
        buffer=buffer.slice(end+1);
        if(!line) continue;
        let msg;
        try { msg=JSON.parse(line); } catch { return finish(); }
        if(!msg || msg.method) continue;
        if(!initialized && msg.id==='init') {
          if(msg.error || !msg.result) return finish();
          initialized=true;
          send({method:'initialized'});
          send({id:'hooks',method:'hooks/list',params:{cwds:[cwd]}});
        } else if(initialized && msg.id==='hooks') return finish(msg.error?undefined:msg.result?.data);
      }
    });
    send({id:'init',method:'initialize',params:{
      clientInfo:{name:'yuantable_local_hook_check',title:'YuanTable',version:'0.1'},capabilities:{experimentalApi:true}}});
  });
}

export async function codexMeetingTrust({exe,cwd,env,hook,approval,participant=false},launch=spawn,timeout=4000) {
  const unknown={status:'unknown'};
  if(!exe || !path.isAbsolute(exe) || !cwd || !path.isAbsolute(cwd) || !hook?.command || !hook.configFile) return unknown;
  const same=(a,b)=>typeof a==='string' && path.isAbsolute(a) && path.relative(a,b)==='';
  let rows;
  try { rows=await listHooks(exe,cwd,env,launch,timeout); }
  catch { return unknown; }
  if(!Array.isArray(rows)) return unknown;
  const groups=rows.filter(r=>same(r?.cwd,cwd));
  if(groups.length!==1 || !Array.isArray(groups[0].hooks)) return unknown;
  const {hooks,errors,warnings}=groups[0];
  let uncertain=!Array.isArray(errors) || errors.length || !Array.isArray(warnings) || warnings.length;
  const required=['PreToolUse','PostToolUse','Stop'];
  if(approval) required.push('PermissionRequest');
  if(participant) required.push('UserPromptSubmit','PostCompact');
  const blocked=[];
  for(const name of required) {
    const event=name[0].toLowerCase()+name.slice(1);
    const matches=hooks.filter(h=>h?.handlerType==='command' && h.eventName===event &&
      h.command===hook.command && same(h.sourcePath,hook.configFile) &&
      (!hook.pluginId || h.pluginId===hook.pluginId));
    if(matches.some(h=>h.enabled===false || h.trustStatus==='modified' || h.trustStatus==='untrusted')) {
      blocked.push(name);
      continue;
    }
    const [h]=matches;
    if(matches.length!==1 || h.enabled!==true || h.async!==false ||
      h.matcher!==(name==='PermissionRequest'?'^Bash$':null) ||
      !['trusted','managed'].includes(h.trustStatus)) uncertain=true;
  }
  if(blocked.length) return {status:'blocked',blocked};
  return uncertain?unknown:{status:'trusted'};
}

// The plugin installer uses the same local path and lossless JSON checks as
// legacy migration. Never treat a junction below the resolved host as ours.
export const setupFiles={local,directory,regular,read,parse,sha,identity};

export function applyHooks(id,options,expectedRevision,enable) {
  try {
    const verify=()=>{
      const info={};
      const result=plan(id,options,info);
      check(expectedRevision===info.revision && enable===!info.installed,changed);
      return result;
    };
    const {file,before,after,backups}=verify();
    let backup='';
    if(before!==null) {
      if(!stat(backups)) fs.mkdirSync(backups,{mode:0o700});
      directory(backups);
      backup=path.join(backups,'hooks-'+randomUUID()+'.json');
      fs.writeFileSync(backup,before,{flag:'wx',mode:0o600,flush:true});
      check(before.equals(read(backup)),'备份校验失败，未修改钩子。');
    }
    const tmp=file+'.'+randomUUID()+'.tmp';
    try {
      fs.writeFileSync(tmp,after,{flag:'wx',mode:0o600,flush:true});
      verify();
      fs.renameSync(tmp,file);
    } finally {if(stat(tmp)) fs.unlinkSync(tmp);}
    check(after.equals(read(file)),'写入后核对失败，请检查钩子配置和备份。');
    return {backup};
  } catch(e) {
    if(e instanceof CommandError) throw e;
    throw new CommandError('INVALID',io);
  }
}
