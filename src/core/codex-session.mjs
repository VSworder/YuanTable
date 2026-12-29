import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { uuid } from './relay/index.mjs';
import { check,quotaCode } from './errors.mjs';

function npmExecutables(root) {
  const modules=path.join(root,'node_modules','@openai');
  const vendor=['vendor','x86_64-pc-windows-msvc'];
  const files=[];
  for(const folder of [path.join(modules,'codex-win32-x64'),
    path.join(modules,'codex','node_modules','@openai','codex-win32-x64'),path.join(modules,'codex')])
    for(const sub of ['bin','codex']) files.push(path.join(folder,...vendor,sub,'codex.exe'));
  return files;
}
function localFile(file) {
  try { return fs.statSync(file,{throwIfNoEntry:false})?.isFile()===true; }
  catch(e) { if(!['EPERM','EACCES','ENOTDIR'].includes(e.code)) throw e; return false; }
}

export function findCodex(env=process.env,home=os.homedir()) {
  const dirs=(env.PATH || '').split(path.delimiter).map(x=>x.replaceAll('"','').trim());
  dirs.push(path.join(home,'.local','bin'),path.join(env.CODEX_HOME || path.join(home,'.codex'),'bin'));
  if(env.APPDATA) dirs.push(path.join(env.APPDATA,'npm'));
  if(env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA,'Programs','Codex','resources'));
  for (const dir of new Set(dirs)) {
    if (!path.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) continue;
    const candidates = [path.join(dir,'codex.exe')];
    if (fs.existsSync(path.join(dir,'codex.cmd')) || fs.existsSync(path.join(dir,'codex.ps1'))) {
      for (const root of [dir,path.dirname(dir)]) candidates.push(...npmExecutables(root));
    }
    const found=candidates.find(localFile);
    if (found) return found;
  }
  // Explorer may have inherited CODEX_HOME but an older PATH. Only accept the
  // adjacent npm distribution with both launchers, never an arbitrary sibling exe.
  if (env.CODEX_HOME && path.isAbsolute(env.CODEX_HOME) && !/^[\\/]{2}/.test(env.CODEX_HOME)) {
    const root=path.dirname(path.resolve(env.CODEX_HOME));
    if (root!==path.parse(root).root && localFile(path.join(root,'bin','codex.cmd')) &&
        localFile(path.join(root,'node_modules','.bin','codex.cmd')) &&
        localFile(path.join(root,'node_modules','@openai','codex','package.json')))
      return npmExecutables(root).find(localFile);
  }
}

// Read bounded slices locally. Only the title, workspace and status leave this module.
function slice(file, start, count) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(count);
    check(fs.readSync(fd,buf,0,count,start) === count, 'Codex 记录正在更新。');
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}
function head(file, size) {
  let raw;
  for (const limit of [4096, 1024*1024]) {
    raw = slice(file,0,Math.min(size,limit));
    if (raw.includes('\n')) break;
  }
  const row = JSON.parse(raw.split('\n',1)[0]);
  check(row.type==='session_meta' && uuid.test(row.payload.id),'无法核对 Codex 会话头。');
  return row.payload;
}
// SQLite immutable readers ignore committed WAL frames. Use the live read-only
// view when both sidecars exist. A normal open of a closed WAL database can
// create -wal/-shm, so reserve immutable for a stable, idle index.
function indexView(file) {
  const stat=suffix=>fs.statSync(file+suffix,{bigint:true,throwIfNoEntry:false});
  const main=stat(''),wal=stat('-wal'),shm=stat('-shm'),journal=stat('-journal');
  check(main?.isFile() && (!wal || wal.isFile()) && (!shm || shm.isFile()) &&
    !(wal?.size && !shm) && (!journal || (journal.isFile() && !wal && !shm)),
    'Codex 分段索引正在更新或日志不完整，请稍后刷新。');
  // In rollback mode SQLite itself must arbitrate locks and hot journals.
  // PERSIST may leave a nonempty journal even after a clean shutdown.
  if(journal) return {live:true,stamp:[main.dev,main.ino,journal.ino]};
  const live=!!(wal && shm);
  return {live,stamp:live ? [main.dev,main.ino,wal.ino,shm.ino] :
    [main.dev,main.ino,main.size,main.mtimeNs,main.ctimeNs,wal?.ino,shm?.ino]};
}

// A resumed desktop thread may have many files named <thread>_<segment>.jsonl.
// The second UUID names a file, never a separate conversation. Only Codex's index
// can identify the active segment. A newer modification date isn't sufficient.
function currentFile(state, id) {
  const file=fs.realpathSync.native(state);
  const before=indexView(file);
  const uri=pathToFileURL(file).href+'?mode=ro'+(before.live?'':'&immutable=1');
  const db=new DatabaseSync(uri,{readOnly:true});
  try {
    const row=db.prepare('SELECT rollout_path FROM threads WHERE id=? AND archived=0').get(id);
    check(isDeepStrictEqual(before,indexView(file)),'Codex 分段索引已变化，请刷新会话。');
    check(row?.rollout_path && path.isAbsolute(row.rollout_path),'Codex 未登记当前分段。');
    return fs.realpathSync.native(row.rollout_path);
  } finally { db.close(); }
}
function verifySegment(item) {
  if (!item.state) return;
  check(path.relative(currentFile(item.state,item.id),fs.realpathSync.native(item.file))==='',
    'Codex 当前分段发生变化，请刷新会话再核对。');
}

// Codex may archive the original rollout in place, days before the current
// segment. Its original name anchors the seat; it is never a delivery target.
function segmentOrigin(base,archives=[]) {
  check(base.length<=1 && archives.length<=1,'Codex 首段记录不唯一。');
  if(!archives.length) return base[0]?.file;
  const original=archives[0].slice(0,-'.zst'.length);
  if(base.length) {
    check(base[0].file===original,'Codex 首段与归档不匹配。');
    return original;
  }
  const fd=fs.openSync(archives[0],'r');
  try {
    const magic=Buffer.alloc(4);
    check(fs.readSync(fd,magic,0,4,0)===4 && magic.readUInt32LE()===0xfd2fb528,
      '无法核对 Codex 首段归档格式。');
  } finally {fs.closeSync(fd);}
  return original;
}

// Older releases used the active segment as the identity anchor when the
// first rollout was compressed. Keep the evidence ephemeral and separate
// from the current delivery target. Only inspect a path with a saved key.
const indexedSegments=new WeakMap();
export function legacyCodexSeats(item,known) {
  if(item.problem || !item.originFile || !item.state) return [];
  const seats=[];
  for(const name of indexedSegments.get(item)?.values()??[]) {
    const originFile=name.endsWith('.zst')?name.slice(0,-4):name;
    const candidate={...item,originFile};
    if(!known(candidate)) continue;
    try {
      if(originFile!==name) segmentOrigin([],[name]);
      else if(name!==item.file) {
        const meta=head(name,fs.statSync(name).size);
        if(meta.id!==item.id || (meta.session_id && meta.session_id!==item.id) ||
          meta.cwd!==item.cwd || meta.source?.subagent || meta.source==='subagent') continue;
      }
      seats.push(candidate);
    } catch { /* No verified match. The saved seat remains unavailable. */ }
  }
  return seats;
}

export function codexIndex(home, exe) {
  const titles = new Map(), results = [];
  const index = path.join(home,'session_index.jsonl');
  if (fs.existsSync(index)) for (const line of fs.readFileSync(index,'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row.thread_name) titles.set(row.id,row.thread_name);
  }
  const root = path.join(home,'sessions');
  const groups=new Map(),archives=new Map(),segments=new Map();
  for (const entry of fs.readdirSync(root,{recursive:true,withFileTypes:true})) {
    if (!entry.isFile() || !entry.name.startsWith('rollout-')) continue;
    const match=entry.name.match(/-([0-9a-f-]{36})(?:_([0-9a-f-]{36}))?\.jsonl(\.zst)?$/i);
    if (!match || !uuid.test(match[1]) || (match[2] && !uuid.test(match[2]))) continue;
    const [,id,segment,compressed]=match;
    const file = path.join(entry.parentPath,entry.name);
    if(segment) {
      if(!segments.has(id)) segments.set(id,new Map());
      const entries=segments.get(id),key=compressed?file.slice(0,-4):file;
      if(!compressed || !entries.has(key)) entries.set(key,file);
    }
    if(compressed) {
      if(segment) continue;
      if(!archives.has(id)) archives.set(id,[]);
      archives.get(id).push(file);
      continue;
    }
    if (!groups.has(id)) groups.set(id,[]);
    groups.get(id).push({file,segment});
  }
  for (const [id,files] of groups) {
    const base=files.filter(f=>!f.segment);
    const file=base[0]?.file || files[0].file;
    const item = { harness:'codex', source:'sessions', id, file, home, title:titles.get(id) || '未命名会话' };
    try {
      if (files.some(f=>f.segment)) {
        item.state=path.join(home,'state_5.sqlite');
        const active=currentFile(item.state,id);
        const matches=files.filter(f=>path.relative(fs.realpathSync.native(f.file),active)==='');
        check(matches.length===1 && matches[0].segment,
          '无法核对 Codex 当前分段，请刷新会话。');
        item.file=matches[0].file;
        item.originFile=segmentOrigin(base,archives.get(id));
        indexedSegments.set(item,segments.get(id));
      } else if (base.length!==1) item.problem='检测到重复会话编号';
      const stat = fs.statSync(item.file);
      const meta = head(item.file,stat.size);
      if (meta.source?.subagent || meta.source==='subagent') continue;
      item.time = stat.mtimeMs;
      item.cwd = meta.cwd;
      if (meta.id!==id || (meta.session_id && meta.session_id!==id)) item.problem='记录与会话编号不符';
      else if (!exe) item.problem='未找到 Codex 可执行文件';
      else if (!item.cwd || !path.isAbsolute(item.cwd) || !fs.statSync(item.cwd).isDirectory()) item.problem='找不到原工作区';
    } catch { item.problem=item.state?'Codex 分段索引或当前记录不可用，请刷新会话。':'原记录或工作区不可读'; }
    results.push(item);
  }
  return results;
}
const hash = value => createHash('sha256').update(value).digest('hex');
// A replacement log is a valid baseline for a *fresh* preview. Appended
// rewind markers, however, invalidate earlier contexts and open receipts.
const rewind = p => p.type==='thread_rolled_back' || p.type==='thread_reverted';
const historyChanged='Codex 原会话记录已撤回、截断或替换，请核对原窗口，勿重复发送。';
function events(raw) {
  check(raw.endsWith('\n'),'Codex 记录尚未写完。');
  return raw.trimEnd().split('\n').filter(line=>line.includes('"event_msg"')||line.includes('"turn_context"'))
    .map(line=>JSON.parse(line));
}
// Walk complete JSONL records backwards. A single tool result may span many
// blocks, so locate newlines in bytes and decode only after finding both ends.
function* recentEvents(file,size) {
  const floor=Math.max(0,size-32*1024*1024);
  const block=Buffer.alloc(Math.min(size,256*1024));
  const fd=fs.openSync(file,'r');
  try {
    let end=size;
    for(let high=size;high>floor;) {
      const start=Math.max(floor,high-block.length), n=high-start;
      check(fs.readSync(fd,block,0,n,start)===n,'Codex 记录正在更新。');
      if(high===size) check(block[n-1]===10,'Codex 记录尚未写完。');
      for(let cursor=n;cursor>0;) {
        const newline=block.lastIndexOf(10,cursor-1);
        if(newline<0 && start>0) break;
        const from=start+newline+1;
        if(from<end) {
          const line=end<=high ? block.toString('utf8',from-start,end-start) : slice(file,from,end-from);
          if(line.includes('"event_msg"') || line.includes('"turn_context"')) yield JSON.parse(line);
        }
        end=from-1;
        cursor=newline;
      }
      high=start;
    }
    check(!floor,'Codex 上轮记录超过 32 MiB 核对范围，请在原窗口完成一轮简短对话后重试。');
  } finally { fs.closeSync(fd); }
}
// Check only the currently active, direct user turn. No prompt or transcript
// is returned to the consultation service.
export function directCodexTurn(item) {
  verifySegment(item);
  let user=false,turn;
  for(const {type,payload:p} of recentEvents(item.file,fs.statSync(item.file).size)) {
    if(type!=='event_msg') continue;
    if(rewind(p) || ['task_complete','turn_aborted'].includes(p.type)) return;
    if(p.type==='task_started') {
      const via=p.turn_attribution?.turn_trigger;
      if(user && (!turn || turn===p.turn_id) && ['composer','user','user_input','user_message'].includes(via))
        return p.turn_id;
      return;
    }
    if(p.type==='user_message' || p.type==='item_completed' && p.item?.type==='UserMessage') {
      const text=p.type==='user_message'?p.message:p.item.content?.[0]?.text;
      if(typeof text!=='string' || !text.trim() || /^\s*【(?:圆桌|YuanTable)/.test(text) ||
          p.thread_id && p.thread_id!==item.id || turn && p.turn_id && p.turn_id!==turn) return;
      turn??=p.turn_id;
      user=true;
    }
  }
}
function lastContext(file,size,held,allowBusy) {
  const busy='Codex 正忙或上轮未确认结束，请先在原窗口核对。';
  let end;
  for(const {type,payload:p} of recentEvents(file,size)) {
    if(type==='turn_context') {
      if(allowBusy && !end && p.turn_id) return null;
      check(end,busy);
      check((!held || end.turn_id) && p.turn_id===end.turn_id,
        'Codex 上轮上下文与结束记录的轮次不匹配，请先回原窗口核对。');
      return p;
    }
    if(type!=='event_msg') continue;
    check(!rewind(p),'Codex 撤回后尚无可核对的新一轮上下文，请在原窗口完成一轮再预览。');
    const terminal=p.type==='task_complete' || p.type==='turn_aborted';
    if(end) {
      // Never borrow the preceding turn's model or permissions.
      if(terminal || p.type==='task_started') break;
    } else if(terminal) end=p;
    else if(p.type==='task_started' || p.type==='user_message' ||
      (p.type==='item_completed' && p.item?.type==='UserMessage')) {
      if(allowBusy) return null;
      check(false,busy);
    }
  }
  check(end,busy);
  check(!held,'未找到 Codex 原进程上轮的上下文，请先回原窗口核对。');
}
// On Windows the live native writer holds an exclusive byte-range lock even
// when its marker has size zero. A leftover filename alone is not a listener.
function writerState(item) {
  if (!item.home) return {};
  const file=path.join(item.home,'thread-writer-locks',item.id+'.lock');
  let fd;
  try {
    fd=fs.openSync(file,'r');
  } catch(e) {
    if (e.code==='ENOENT') return {};
    throw e;
  }
  try {
    const st=fs.fstatSync(fd);
    let held=false;
    try { fs.readSync(fd,Buffer.alloc(1),0,1,0); }
    catch(e) {
      if (e.code!=='EBUSY') throw e;
      held=true;
    }
    return {writer:[st.ino,st.birthtimeMs],held};
  } finally { fs.closeSync(fd); }
}
export function pinCodex(item,{allowBusy=false}={}) {
  verifySegment(item);
  const {file,id,cwd} = item;
  const {size,ino,birthtimeMs} = fs.statSync(file);
  const meta = head(file,size);
  check(meta.id===id && meta.cwd===cwd && fs.statSync(cwd).isDirectory(),'Codex 原会话或工作区已变化。');
  const {writer=null,held=false}=writerState(item);
  // A known, active native turn has no reusable permission baseline. Missing
  // history, stale writer markers and malformed records are still errors.
  const context=lastContext(file,size,held,allowBusy && (!writer || held));
  if(context===null) return null;
  if (held) {
    check(context.cwd && path.relative(context.cwd,cwd)==='','Codex 上轮工作区与原会话不符，请先回原窗口核对。');
    check(context.model,'无法核对 Codex 原进程上轮模型，请先回原窗口核对。');
    check((context.permission_profile || context.sandbox_policy) && context.approval_policy,
      '无法核对 Codex 原进程上轮权限，请先回原窗口核对。');
    const active=currentFile(item.state || path.join(item.home,'state_5.sqlite'),id);
    check(path.relative(active,fs.realpathSync.native(file))==='','Codex 当前会话记录已改变，请刷新。');
  }
  return {size,ino,birthtimeMs,anchor:hash(slice(file,Math.max(0,size-1024),Math.min(size,1024))),
    writer,held,policy:held ? hash(JSON.stringify([context.approval_policy,context.permission_profile,context.sandbox_policy])) : undefined,
    model:context?.model, effort:context?.effort};
}

// Both read-only exec and a desktop queue can refresh the native environment
// before the prompt. Codex records both with role=user. A tag in user text
// alone must never be enough to discard an input.
function nativeText(p,turn,kind,provenance) {
  const meta=p.internal_chat_message_metadata_passthrough;
  return p.type==='message' && meta?.turn_id===turn &&
    isDeepStrictEqual(meta.content_item_kinds,[kind]) &&
    isDeepStrictEqual(meta.content_item_metadata,[{provenance}]) &&
    typeof p.content?.[0]?.text==='string' &&
    isDeepStrictEqual(p.content,[{type:'input_text',text:p.content[0].text}]);
}
function readOnlyTurn(begin,settings,queued=false) {
  const source=begin.turn_attribution;
  return source?.turn_trigger===(queued?'queue':'exec') && source.turn_id===begin.turn_id &&
    isDeepStrictEqual(settings?.permission_profile,{type:'managed',network:'restricted',
      file_system:{type:'restricted',entries:[{access:'read',path:{type:'special',value:{kind:'root'}}}]}});
}
function nativeEnvironment(row,begin,settings,queued) {
  const p=row.payload;
  if(!readOnlyTurn(begin,settings,queued) ||
      !nativeText(p,begin.turn_id,'environments.environment_context',{type:'harness',hook:false})) return;
  const text=p.content[0].text;
  const filesystem='<filesystem><workspace_roots><root>'+settings.cwd+'</root></workspace_roots>'+
    '<permission_profile type="managed"><file_system type="restricted"><entry access="read">'+
    '<special>:root</special></entry></file_system></permission_profile></filesystem>';
  if(queued && text==='<environment_context>\n  <current_date status="unavailable" />\n  '+filesystem+
      '\n</environment_context>') return {current_date:null,timezone:null,filesystem};
  const zone=text.match(/\n  <timezone>([A-Za-z0-9_+./:-]{1,80})<\/timezone>\n/)?.[1];
  if(!zone || typeof row.timestamp!=='string') return;
  let date;
  try { date=new Intl.DateTimeFormat('sv-SE',{timeZone:zone}).format(Date.parse(row.timestamp)); }
  catch { return; }
  if(text==='<environment_context>\n  <current_date>'+date+'</current_date>\n  <timezone>'+zone+
      '</timezone>\n  '+filesystem+'\n</environment_context>')
    return {current_date:date,timezone:zone,filesystem};
}
const record=v=>v!==null && typeof v==='object' && !Array.isArray(v);
const fingerprint=x=>typeof x==='string' && /^[\da-f]{40}$/.test(x);
const count=x=>Number.isSafeInteger(x) && x>=0;
// On a return to the desktop, the same delta can restore its tool and skill
// catalogues. Never interpret a catalogue entry as an input or permission.
function desktopSkills(key,v) {
  if(!record(v) || v.version!==1 || !record(v.entries) || !record(v.roots)) return false;
  return Object.entries(v).every(([k,x])=>{
    switch(k) {
      case 'version':return true;
      case 'entries':return Object.values(x).every(e=>record(e) && Object.keys(e).length===2 &&
        typeof e.fingerprint==='string' && /^[a-f0-9]{64}$/.test(e.fingerprint) && typeof e.shown==='boolean');
      case 'roots':return Object.values(x).every(root=>typeof root==='string');
      case 'usage':return record(x) && Object.keys(x).length===2 && count(x.tokens) && count(x.characters);
      case 'body':case 'includeInstructions':return x===null;
      case 'instructionsSent':case 'omitDescriptions':case 'tracksGrants':return typeof x==='boolean';
      case 'allocation':return key==='cloud_skills' && record(x) && Object.keys(x).length===3 &&
        record(x.totalBudget) && Object.keys(x.totalBudget).length===1 && count(x.totalBudget.tokens) &&
        count(x.cloudLimit) && Array.isArray(x.cloudCatalogFingerprint) && x.cloudCatalogFingerprint.length===32 &&
        x.cloudCatalogFingerprint.every(b=>count(b) && b<=255);
      default:return false;
    }
  });
}
// Only the delta is persisted. In particular, a rollover may change just the
// date. Switching from the desktop can also remove its skill/tool entries.
function environmentDelta(p,env,queued,tools) {
  const state=p?.state,delta=state?.environments;
  if(p?.full!==false || Object.keys(p).length!==2 || !record(delta) ||
      (env.current_date===null && (delta.current_date!==null || delta.timezone!==null)) ||
      !Object.keys(delta).length || !Object.entries(delta).every(([k,v])=>Object.hasOwn(env,k) && v===env[k]))
    return false;
  return Object.entries(state).every(([k,v])=>{
    if(k==='environments') return true;
    if(queued) {
      if(k==='model_catalog_change') return v===null || fingerprint(v);
      if(k==='tools' && record(v)) return Object.entries(v).every(([name,x])=>x===null || fingerprint(x) ||
        (typeof x==='string' && x.length>0 && tools?.includes(name) && tools.includes(x)));
      if(k==='top_level_tools' && record(v)) return Object.values(v).every(x=>x===null || fingerprint(x) ||
        (record(x) && Object.values(x).every(fingerprint)));
      if(['cloud_skills','host_skills','skills'].includes(k) && record(v) && v.version!=null)
        return desktopSkills(k,v);
    }
    if(k==='cloud_skills' || k==='model_catalog_change') return v===null;
    if(!record(v)) return false;
    if(k==='tools' || k==='top_level_tools')
      return Object.values(v).every(x=>x===null || fingerprint(x));
    return (k==='host_skills' || k==='skills') && Object.entries(v).every(([field,value])=>
      field==='body' ? typeof value==='string' : field==='includeInstructions' ? typeof value==='boolean' :
      ['version','entries','roots','usage','instructionsSent','omitDescriptions','tracksGrants'].includes(field) && value===null);
  });
}

function sameExecContext(ctx,s) {
  return ctx?.sandbox_policy?.type==='read-only' && ctx.model===s.model &&
    ctx.effort===s.reasoning_effort && ctx.approval_policy===s.approval_policy &&
    ctx.approvals_reviewer===s.approvals_reviewer && isDeepStrictEqual(ctx.permission_profile,s.permission_profile);
}
// An unchanged exec configuration need not be repeated before every turn.
// Look backwards only from the verified pre-send boundary and never skip a
// newer, incompatible snapshot to find a more convenient match.
function priorSettings(item,size) {
  for(const {type,payload:p} of recentEvents(item.file,size)) {
    if(type==='event_msg' && rewind(p)) return;
    if(type==='event_msg' && p.type==='thread_settings_applied')
      return p.thread_id===item.id ? p.thread_settings : undefined;
  }
}
// A late, unbound settings record cannot authorize a new configuration.
// Only the two retention sizes may be added to an otherwise identical snapshot.
function retentionOnly(p,previous,begin,ctx,item) {
  const s=p.thread_settings,r=s?.guardian_retention;
  return p.thread_id===item.id && Object.keys(p).length===3 && previous && readOnlyTurn(begin,s) &&
    s.cwd===item.cwd && isDeepStrictEqual(s.runtime_workspace_roots,[item.cwd]) &&
    s.model && s.approval_policy && sameExecContext(ctx,s) &&
    isDeepStrictEqual(ctx.disabled_plugin_ids,s.disabled_plugin_ids) &&
    r && Object.keys(r).length===2 && [r.assistant_record_bytes,r.user_record_bytes].every(n=>Number.isSafeInteger(n) && n>=0) &&
    (!Object.hasOwn(previous,'guardian_retention') || isDeepStrictEqual(previous.guardian_retention,r)) &&
    isDeepStrictEqual(s,{...previous,guardian_retention:r});
}

// Accepting an answer and reusing its permission baseline are different
// decisions. Only automatic handoff must account for *every* appended row,
// including raw response items not needed to identify the native receipt.
function checkHandoff(rows,item,begin,end,prompt,queued,pinSize) {
  let active=false,started=false,context,input,settings;
  let env,queueBase,tools,delta=false,confirmed=false;
  for(const row of rows) {
    const {type,payload:p}=row;
    if(type==='event_msg' || type==='response_item')
      check(typeof p?.type==='string' && p.type && (!p.turn_id || p.turn_id===begin.turn_id) &&
        (!p.thread_id || p.thread_id===item.id),'Codex 本轮包含其他会话或未知记录，请重新核对。');
    if(p===begin) active=started=true;
    // Standalone "exec resume" records the requested read-only profile
    // before task_started. Never accept a settings edit on a live writer.
    if(type==='event_msg' && p.type==='thread_settings_applied') {
      if(started) {
        check(!queued && !active && row===rows.at(-1) && confirmed &&
          retentionOnly(p,settings??priorSettings(item,pinSize),begin,context,item),
          'Codex 结束后的设置记录无法与原只读配置核对，请重新确认。');
        continue;
      }
      const s=p.thread_settings;
      check(!queued && !settings && p.thread_id===item.id && s?.cwd &&
        path.relative(s.cwd,item.cwd)==='' && s.model && s.approval_policy &&
        s.permission_profile?.type==='managed' && s.permission_profile.network==='restricted' &&
        s.permission_profile.file_system?.type==='restricted' &&
        s.permission_profile.file_system.entries?.every(e=>e.access==='read'),
        'Codex 接续设置与本次只读投递不符，请重新核对。');
      settings=s;
      continue;
    }
    if(type==='token_usage_record') {
      check(active && p?.thread_id===item.id && p.turn_id===begin.turn_id &&
        (!p.session_id || p.session_id===item.id) && Number.isSafeInteger(p.usage?.total_tokens),
        'Codex 用量记录不属于本次投递，请重新核对。');
      continue;
    }
    if(!active) {
      check(type==='event_msg' && p?.type==='token_count','Codex 本轮之外有额外记录，请重新核对。');
      continue;
    }
    if(type==='world_state') {
      check(env && !delta && !context && !input && environmentDelta(p,env,queued,tools),
        'Codex 环境变更与本次只读接续不符，请重新核对。');
      delta=true;
    } else if(type==='turn_context') {
      check(!context && p.turn_id===begin.turn_id && p.cwd && path.relative(p.cwd,item.cwd)==='',
        'Codex 本轮上下文或工作区已变化，请重新核对。');
      if(settings) check(sameExecContext(p,settings),
        'Codex 本轮权限或模型与接续设置不符，请重新核对。');
      if(queueBase) check(['cwd','model','effort','approval_policy','approvals_reviewer','permission_profile',
        'sandbox_policy','disabled_plugin_ids'].every(k=>isDeepStrictEqual(queueBase[k],p[k])),
        'Codex 原进程模型、工作区或权限发生变化，请重新核对。');
      context=p;
    } else if(type==='response_item') {
      if(queued && !context && !input && !delta && p.role==='developer' &&
          nativeText(p,begin.turn_id,'tools.deferred_namespaces',{type:'tool',namespace:'tool_search'}))
        tools=p.content[0].text;
      if(p.role==='user') {
        if(!context && !input && !env &&
            p.internal_chat_message_metadata_passthrough?.content_item_kinds?.[0]==='environments.environment_context') {
          // An existing writer has no new settings header. Use its last
          // completed context at the original pin, never a later snapshot.
          if(queued) queueBase=lastContext(item.file,pinSize,true,false);
          else settings??=priorSettings(item,pinSize);
          const baseline=queued?queueBase:settings;
          check(baseline?.cwd===item.cwd && baseline.model && baseline.approval_policy &&
            (!queued || baseline.sandbox_policy?.type==='read-only'),
            'Codex 环境说明缺少可核对的原设置，请重新确认。');
          env=nativeEnvironment(row,begin,baseline,queued);
          check(env,'Codex 原生环境说明与投递来源不符，请重新核对。');
          continue;
        }
        check(!input && p.type==='message' && p.content?.length===1 && p.content[0]?.text===prompt &&
          (!env || (delta && context && nativeText(p,begin.turn_id,'user.text',{type:'user'}))),
          'Codex 本轮存在其他输入，请重新核对。');
        input=p;
      }
    } else {
      check(type==='event_msg','Codex 本轮出现未知记录，请重新核对。');
      if(p.type==='item_completed' && p.item?.type==='UserMessage')
        confirmed=context && input && p.turn_id===begin.turn_id && p.thread_id===item.id &&
          nativeText(input,begin.turn_id,'user.text',{type:'user'});
    }
    if(p===end) active=false;
  }
  check(!settings || context,'Codex 缺少本次接续的上下文，请重新核对。');
  check(!env || confirmed,'Codex 环境更新后缺少本轮原文确认，请重新核对。');
}

// Both live delivery and manual recovery use the same strict native evidence.
// An incomplete last line can only mean "wait", never "completed".
function receiptState(item,pin,prompt,queued,sealing=false) {
  verifySegment(item);
  const st = fs.statSync(item.file), n = st.size-pin.size;
  check(st.ino===pin.ino && st.birthtimeMs===pin.birthtimeMs && n>=0 &&
    hash(slice(item.file,Math.max(0,pin.size-1024),Math.min(pin.size,1024)))===pin.anchor,historyChanged);
  check(n<=8*1024*1024,'Codex 记录超出核对上限。');
  if (!n) return {};
  const raw=slice(item.file,pin.size,n);
  if (!raw.endsWith('\n')) return {};
  const rows=sealing?raw.slice(0,-1).split('\n').map(line=>JSON.parse(line)):events(raw);
  check(!rows.some(r=>r.type==='event_msg' && rewind(r.payload)),historyChanged);
  const list = rows.filter(r=>r.type==='event_msg').map(r=>r.payload)
    .map(p=>p.type==='item_completed' && p.item?.type==='UserMessage' ?
      {type:'user_message',message:p.item.content?.length===1 ? p.item.content[0].text : null,
        thread:p.thread_id,turn:p.turn_id} : p)
    .filter(r=>['task_started','task_complete','turn_aborted','user_message'].includes(r.type));
  const [begin,user,end] = list;
  if (!begin) return {};
  check(list.length<=3 && begin.type==='task_started' && begin.turn_id &&
    (!queued || begin.turn_attribution?.turn_trigger==='queue'),
    'Codex 有其他轮次、插话或来源不明，已停止转发。');
  if (!user) return {};
  check(user.type==='user_message' && user.message===prompt &&
    ((!queued && !user.thread) || (user.thread===item.id && user.turn===begin.turn_id)),
    'Codex 原文或输入轮次不匹配，请核对插话或中断。');
  if(!end || end.type==='turn_aborted') {
    const error=rows.findLast(r=>r.type==='event_msg' && r.payload.type==='error')?.payload;
    if(error && (!error.turn_id || error.turn_id===begin.turn_id) && (!error.thread_id || error.thread_id===item.id))
      check(![error.codex_error_info,error.error?.code,error.code].some(quotaCode),'Codex 报告额度耗尽。','usage_limit_reached');
  }
  if (!end) return {turn:begin.turn_id};
  check(end.type==='task_complete' && begin.turn_id===end.turn_id &&
    typeof end.last_agent_message==='string' && end.last_agent_message.trim(),
    'Codex 原文、轮次或最终答复尚未匹配。');
  if (queued) {
    const contexts=rows.filter(r=>r.type==='turn_context');
    const ctx=contexts[0]?.payload;
    check(contexts.length===1 && ctx.turn_id===begin.turn_id && ctx.cwd && path.relative(ctx.cwd,item.cwd)==='',
      'Codex 本轮工作区或轮次不匹配。');
  }
  if(sealing) checkHandoff(rows,item,begin,end,prompt,queued,pin.size);
  return {turn:begin.turn_id,reply:end.last_agent_message};
}
// A hook is only a checkpoint. Bind it to the native user input and turn
// after the pinned baseline. Never treat it as evidence of completion.
export function codexHookTurn({item,pin,prompt,route,turn}) {
  const state=receiptState(item,pin,prompt,route==='queue');
  if(state.turn && !state.reply && (!turn || turn===state.turn)) return state.turn;
}

export function codexReceipt(item,pin,prompt,queued=false,expectedTurn,{sealing=false}={}) {
  const state=receiptState(item,pin,prompt,queued,sealing);
  check(!expectedTurn || !state.turn || state.turn===expectedTurn,'Codex 回执与已接收的轮次不符。');
  check(state.reply,state.turn?'Codex 已接收，尚无完整答复。':'Codex 尚无匹配的完整回执。');
  return state.reply;
}

export function checkQueueSupport(exe,env) {
  check(exe && path.isAbsolute(exe),'找不到 Codex CLI。');
  const help=spawnSync(exe,['queue','--help'],{env,encoding:'utf8',timeout:3000,windowsHide:true,
    stdio:['ignore','pipe','ignore'],maxBuffer:65536});
  check(help.status===0 && /codex queue\b/.test(help.stdout) &&
    help.stdout.includes('--thread') && help.stdout.includes('--message'),
    '当前 Codex CLI 未确认支持 queue，无法投递给原进程。');
}

// Queue IDs identify the enqueue operation, not the UserMessage or turn.
export function queueAck(stdout,id) {
  const match=stdout.trim().match(/^Queued message ([\da-f-]+) for thread ([\da-f-]+)\.$/i);
  check(match && uuid.test(match[1]) && match[2]===id,
    '无法确认 Codex 入队回执或目标，消息可能已经入队。');
  return match[1];
}
function enqueue(item,prompt,signal,{exe,env}) {
  return new Promise((resolve,reject)=>{
    execFile(exe,['queue','--thread',item.id,'--message',prompt],
      {cwd:item.cwd,env,signal,timeout:20000,windowsHide:true,maxBuffer:65536},
      (error,stdout,stderr)=>{
        // An execFile error contains the full command line. Never journal it.
        if (error) return reject(new Error(codexFailure(stderr,Number.isInteger(error.code)?error.code:null)));
        try { resolve(queueAck(stdout,item.id)); } catch(e) { reject(e); }
      });
  });
}
export async function queueCodex(item,pin,prompt,signal,options,progress) {
  signal.throwIfAborted();
  check(pin.held && pin.writer && JSON.stringify(pinCodex(item))===JSON.stringify(pin),
    'Codex 原进程或会话已变化，请重新核对。');
  progress('正在提交给 Codex 原进程');
  const queueId=await enqueue(item,prompt,signal,options);
  signal.throwIfAborted();
  progress('Codex 已排队，等待原会话接收。已排队消息无法撤回。',{queueId});
  let lastSize=pin.size, received, candidate;
  for (;;) {
    await pause(450,undefined,{signal});
    const current=writerState(item);
    check(current.held && JSON.stringify(current.writer)===JSON.stringify(pin.writer),
      'Codex 原进程已离开或变化，已入队消息可能稍后执行。');
    const {size,ino,birthtimeMs}=fs.statSync(item.file);
    check(ino===pin.ino && birthtimeMs===pin.birthtimeMs && size>=lastSize,historyChanged);
    if (size===lastSize && !candidate) {
      verifySegment(item);
      continue;
    }
    lastSize=size;
    const state=receiptState(item,pin,prompt,true);
    if (state.turn && !received) {
      received=state.turn;
      progress('Codex 原会话已接收，等待最终答复',{turn:received});
    }
    check(!received || !state.turn || received===state.turn,'Codex 接收轮次已改变。');
    if (state.reply && candidate===state.reply) return state.reply;
    candidate=state.reply;
  }
}

// Descriptions are allowlisted. Raw stderr may include private workspace data,
// prompts and credentials, so it never goes to the UI or the local journal.
export function codexFailure(detail, code, thread, done, final) {
  const stage=!thread?'原会话尚未确认':!done?'原会话已识别，本轮未完成':
    !final?'缺少最终答复':'回执不完整';
  const cause=[
    [/already has an active writer|thread-store conflict|thread.*(locked|busy|in use|already (active|running|open))|turn already in progress/i,'原会话正被其他进程占用，请在原窗口核对'],
    [/account.*(mismatch|different)|different account/i,'登录账号与原会话不一致'],
    [/unauthorized|not logged in|authentication failed|invalid.*(api key|token)|\b401\b/i,'身份验证失败，请核对 CLI 登录'],
    [/quota|rate limit|usage limit|\b429\b/i,'额度或速率受限'],
    [/model.*(unavailable|not found|not supported|does not exist|not available|unsupported)|unsupported model/i,'原会话的模型当前不可用'],
    [/no (saved )?(thread|session|conversation)|(?:thread|session|conversation).*not found|failed to resume|rollout|history base/i,'原会话或历史分段无法接续'],
    [/database is locked|sqlite_busy/i,'本机会话库正被占用'],
    [/sandbox|access is denied|permission denied|拒绝访问/i,'本机权限或沙箱初始化失败'],
    [/unexpected argument|invalid value|unrecognized option|config(?:uration)? error|error loading config/i,'CLI 参数或配置不兼容'],
    [/error sending request|network|connection (refused|failed)|timed out|certificate|stream disconnected/i,'网络或推理连接中断'],
  ].find(([pattern])=>pattern.test(detail))?.[1];
  return 'Codex '+stage+'（退出码 '+(code??'未知')+'）'+(cause?'，'+cause:'')+'。';
}
export async function resumeCodex(item, pin, prompt, signal, {exe,env=process.env,flags=[]}) {
  signal.throwIfAborted();
  check(exe && path.isAbsolute(exe),'找不到 Codex CLI。');
  check(JSON.stringify(pinCodex(item))===JSON.stringify(pin),'Codex 已有新活动，请重新核对。');
  check(!pin.writer,'Codex 原会话正由其他进程持有，不能另起进程接续。');
  const args = ['exec','--skip-git-repo-check','--sandbox','read-only','--json',
    ...(pin.model ? ['--model',pin.model] : []),
    ...(pin.effort ? ['-c','model_reasoning_effort='+JSON.stringify(pin.effort)] : []),
    ...flags,'resume',item.id,'-'];
  return new Promise((resolve,reject)=>{
    const child = spawn(exe,args,{cwd:item.cwd,env,signal,windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']});
    let raw='', error, thread, final, done=false,detail='',failed=false,exhausted=false;
    child.stderr.setEncoding('utf8').on('data',chunk=>{detail=(detail+chunk).slice(-8192);});
    const fail = message => { error ??= new Error(message); child.kill(); };
    child.on('error',()=>{error ??= new Error('Codex 启动失败或已中断。');});
    child.stdin.on('error',()=>fail('Codex 输入中断。'));
    child.stdout.setEncoding('utf8').on('data', chunk=>{
      raw+=chunk;
      if (raw.length>4*1024*1024) return fail('Codex 单条事件过大。');
      const lines=raw.split('\n');
      raw=lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let r;
        try { r=JSON.parse(line); } catch { return fail('Codex 返回了未知事件。'); }
        if (r.type==='thread.started') {
          if (thread || r.thread_id!==item.id) return fail('Codex 返回了不同的原会话编号。');
          thread=r.thread_id;
        }
        if (r.type==='item.completed' && r.item?.type==='agent_message') final=r.item.text;
        if (r.type==='turn.completed') done=true;
        if (r.type==='turn.failed' || r.type==='error') {
          if([r.error?.code,r.error?.type,r.code,r.codex_error_info].some(quotaCode)) exhausted=true;
          detail=(detail+'\n'+String(r.error?.message ?? r.message ?? '')).slice(-8192);
          failed=true;
        }
      }
    });
    child.on('close', code=>{
      if (error) return reject(error);
      try {
        check(!exhausted || signal.aborted || thread!==item.id,'Codex 报告额度耗尽。','usage_limit_reached');
        check(!signal.aborted && !failed && code===0 && thread===item.id && done && final && !raw.trim(),
          codexFailure(detail,code,thread,done,final));
        check(codexReceipt(item,pin,prompt)===final,'Codex 返回内容与原会话不符。');
        resolve(final);
      } catch(e) { reject(e); }
    });
    child.stdin.end(prompt,'utf8');
  });
}
