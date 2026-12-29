import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { check, CommandError } from './errors.mjs';
import { publicSource } from './round-context.mjs';
import { digest, identity } from './session-wire.mjs';

// The desk owns persistence, consent, invocation counts and native receipts.
// Request data never grants a seat permission to send a message or copy a file.
function field(value,label,limit=800) {
  check(typeof value==='string' && value.trim() && value.length<=limit && !value.includes('\0'),
    label+'需填写 1 到 '+limit+' 个字符。');
  return value.trim();
}

function lookup(t,id) {
  const r=t.requests?.find(x=>x.id===id);
  check(r && r.peer===t.peer,'本桌没有这个请求编号。');
  return r;
}

function seat(t,key) {
  const s=t.seats.find(x=>identity(x)===key);
  check(s && !s.problem,'请求绑定的会话不在本桌或已不可用。');
  return s;
}

function directory(cwd,expected) {
  check(typeof cwd==='string' && path.isAbsolute(cwd) && !/^[\\/]{2}/.test(cwd),
    '请求需要可核对的本机工作区。');
  const root=fs.realpathSync.native(cwd);
  const stat=fs.statSync(root,{bigint:true});
  const stamp=digest([root,String(stat.dev),String(stat.ino)]);
  check(stat.isDirectory() && (!expected || stamp===expected),'请求绑定的工作区已变化，请重新核对。');
  return {root,stamp};
}

function workspace(t,key,expected) {
  return directory(seat(t,key).cwd,expected);
}

// The seat and its original workspace must still match even when the file
// lives elsewhere. Old tickets and versions had no separate delivery root.
function deliveryRoot(t,r,target) {
  const origin=workspace(t,r.to,r.toRoot);
  if(target===undefined) return origin;
  check(target?.root && target.stamp,'交付目录绑定不完整，请重新核对。');
  const current=directory(target.root,target.stamp);
  check(current.root===target.root,'交付目录发生变化，请重新核对。');
  return current;
}

// Called only at confirmed dispatch. A new attempt may choose another
// target. Never take a path from a caller-supplied work field or a reply.
export function reserveRequestTarget(t,work,writer) {
  const r=lookup(t,work.requestId);
  check(work.kind==='dispatch' && r.status==='open','请求不在待派发状态。');
  work.delivery=fileOperation(()=>deliveryRoot(t,r,writer));
}

function versionRoot(t,r,v) {
  return deliveryRoot(t,r,v.root===undefined && v.stamp===undefined?undefined:v).root;
}

// Keep paths workspace-relative all the way through IPC. Also reject Windows
// device aliases, alternate streams, junctions and dot/space aliases.
function fileAt(root,input) {
  check(typeof input==='string' && input && input===input.trim(),'请填写工作区内的相对文件路径。');
  const parts=input.split(/[\\/]/);
  let current=root;
  for(const [i,part] of parts.entries()) {
    check(part && !/[\p{Cc}\p{Zl}\p{Zp}<>:"|?*]|[. ]$/u.test(part) &&
      !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part),
      '交付路径必须在工作区内，不能含有绝对路径、特殊名称或目录跳转。');
    current=path.join(current,part);
    if(i<parts.length-1) {
      const dir=fs.lstatSync(current);
      check(dir.isDirectory() && !dir.isSymbolicLink(),'交付路径不能穿过目录链接。');
    }
  }
  return current;
}

function stampFile(file) {
  const info=fs.lstatSync(file,{bigint:true});
  check(info.isFile() && info.nlink===1n,'交付对象必须是单个普通文件，不能使用链接。');
  return info;
}

function sameFile(a,b) {
  return a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mtimeNs===b.mtimeNs &&
    a.ctimeNs===b.ctimeNs && b.nlink===1n;
}

// Hash the open file, not a subsequently reopened path. For an explicit copy
// retain those exact verified bytes so a writer cannot substitute a newer file.
function inspect(root,relative,expected,copy=false) {
  const file=fileAt(root,relative);
  const initial=stampFile(file);
  if(copy) check(initial.size<=64n*1024n*1024n,'跨工作区内存复制最多 64 MiB，未写入文件。');
  const fd=fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW??0));
  try {
    check(sameFile(initial,fs.fstatSync(fd,{bigint:true})),'文件在核对时发生变化。');
    const hash=createHash('sha256');
    const bytes=Number(initial.size);
    const buffer=Buffer.alloc(copy?bytes:Math.min(bytes,256*1024));
    for(let i=0;i<bytes;) {
      const offset=copy?i:0;
      const length=fs.readSync(fd,buffer,offset,Math.min(buffer.length,bytes-i));
      check(length>0,'文件在核对时发生变化。');
      hash.update(buffer.subarray(offset,offset+length));
      i+=length;
    }
    const sha256=hash.digest('hex');
    check(sameFile(initial,stampFile(fileAt(root,relative))) &&
      (!expected || (expected.sha256===sha256 && expected.bytes===bytes)),
      '文件已变化，请核对原版本或发起修订。');
    return copy?buffer:{sha256,bytes};
  } finally {fs.closeSync(fd);}
}

function fileError(e) {
  if(e instanceof CommandError) return e.message;
  if(e.code==='EEXIST') return '目标已存在，未覆盖。请另选新路径。';
  if(e.code==='ENOENT') return '找不到文件、工作区或目标目录。';
  return '无法核对交付文件或工作区，请检查路径和权限。';
}

// Keep OS errors intelligible to the desk without exposing host paths.
function fileOperation(action) {
  try {return action();}
  catch(e) {
    if(e instanceof CommandError || !e.syscall) throw e;
    throw new CommandError('INVALID',fileError(e));
  }
}

// The task board shares only a proof of a relative file in the approved
// common checkout. It never returns the contents or creates a destination.
export function boardProof(root,relative,expected) {
  return fileOperation(()=>inspect(root,relative,expected));
}

// One desk-wide sequence for file requests and plan deliveries. Older desks
// have contiguous file request numbers and no counter.
export function nextRequestId(t) {
  t.requestSequence=Math.max(t.requestSequence??0,t.requests?.length??0)+1;
  return 'R-'+String(t.requestSequence).padStart(3,'0');
}

function create(t,c) {
  check(c.from!==c.to,'请求方和执行席必须不同。');
  if(c.source!=null || c.from!=='user') {
    check(publicSource(t,c.source) && t.posts[c.source-1].author===c.from,
      '请绑定请求方在本桌的公开原话。');
  }
  const limit=c.limit??6;
  check(Number.isSafeInteger(limit) && limit>=1 && limit<=100,'请求总次数须在 1 到 100 之间。');
  const id=nextRequestId(t);
  const r={id,peer:t.peer,from:c.from,to:c.to,source:c.source,limit,used:0,
    goal:field(c.goal,'目标'),scope:field(c.scope,'授权范围'),acceptance:field(c.acceptance,'验收条件'),
    toRoot:workspace(t,c.to).stamp,fromRoot:c.from==='user'?null:workspace(t,c.from).stamp,
    status:'open',versions:[],createdAt:Date.now()};
  (t.requests??=[]).push(r);
  return id+' 已登记，尚未派发。';
}

function share(t,r,v,c,checkCopy) {
  check(r.status==='submitted' && r.from!=='user' && !v.deliveredPath,'此版本无需复制或已有共享位置。');
  check(c.confirmed===true && v.version===c.version && v.sha256===c.sha256,'请明确确认要共享的文件版本和位置。');
  const src=versionRoot(t,r,v);
  const data=inspect(src,v.path,v,true);
  const dest=workspace(t,r.from,r.fromRoot).root;
  const location=fileAt(dest,c.path);
  check(typeof checkCopy==='function','无法核对共享位置的编辑权与批次，未复制。');
  checkCopy(location);
  // Exclusive create. A failed write is never retried or silently overwritten.
  try {
    fs.writeFileSync(location,data,{flag:'wx',mode:0o600,flush:true});
    inspect(dest,c.path,v);
  } catch(e) {
    if(e.code==='EEXIST') throw e;
    throw new CommandError('INVALID','复制未确认，请检查目标文件。'+fileError(e));
  }
  v.deliveredPath=c.path;
  v.sharedAt=Date.now();
  r.note='已复制到确认的位置，尚未发送给请求方。';
  return r.id+' '+r.note;
}

export function manageRequest(t,c,checkCopy) {
  check(!t.pending,'请先核对上次投递。');
  if(c.op==='round.request.create') return fileOperation(()=>create(t,c));
  const r=lookup(t,c.requestId), v=r.versions.at(-1);
  check(!['accepted','cancelled'].includes(r.status),'请求已结束。');
  switch(c.op) {
    case 'round.request.cancel':
      r.status='cancelled';
      r.cancelledAt=Date.now();
      delete r.note;
      return r.id+' 已取消，不会撤销已发生的操作。';
    case 'round.request.revise': {
      check(['submitted','delivered','blocked','declined','clarify'].includes(r.status),'当前没有可修订的回报。');
      check(c.version==null || v?.version===c.version,'请求版本已变化。');
      check(r.used<r.limit,'请求次数已用完，请另建请求。');
      const feedback=field(c.feedback,'修订意见');
      (r.revisions??=[]).push({version:v?.version,feedback,at:Date.now()});
      r.feedback=feedback;
      r.status='open';
      delete r.note;
      return r.id+' 已记录修订意见，请再次预览派发。';
    }
    case 'round.request.share':
      return fileOperation(()=>share(t,r,v,c,checkCopy));
    case 'round.request.accept':
      check(r.status===(r.from==='user'?'submitted':'delivered'),'文件尚未送达请求方，不能验收。');
      check(v.version===c.version && v.sha256===c.sha256,'待验收版本已变化。');
      fileOperation(()=>r.from==='user'?
        inspect(versionRoot(t,r,v),v.path,v):
        inspect(workspace(t,r.from,r.fromRoot).root,v.deliveredPath,v));
      v.acceptedAt=Date.now();
      r.status='accepted';
      delete r.note;
      return r.id+' v'+v.version+' 已由用户验收。';
    default: throw new CommandError('INVALID','未知的请求操作。');
  }
}

function recipient(r,kind) {
  if(kind==='dispatch') {
    check(r.status==='open','请求不在待派发状态。');
    return r.to;
  }
  check(kind==='return' && r.status==='submitted' && r.from!=='user','请求不可回传。');
  check(r.versions.at(-1)?.deliveredPath,'工作区不同，请先确认复制位置及版本。');
  return r.from;
}

export function prepareRequest(t,work) {
  const r=lookup(t,work.requestId), key=recipient(r,work.kind);
  check(r.used<r.limit,'请求次数已用完，请另建请求。');
  const lines=[r.id+' · '+(work.kind==='dispatch'?'交付请求':'交付回传'),
    '目标　'+r.goal,'授权范围　'+r.scope,'验收条件　'+r.acceptance];
  if(r.feedback) lines.push('修订意见　'+r.feedback);
  if(work.kind==='dispatch') {
    fileOperation(()=>{
      workspace(t,r.to,r.toRoot);
      if(r.from!=='user') workspace(t,r.from,r.fromRoot);
    });
    const version=r.versions.length+1;
    lines.push('只交付普通文件。路径相对本次指定的目标仓库，未指定时相对原工作区。完成后末行单独写',
      'submit '+r.id+' v'+version+' 相对文件路径 | 验证说明',
      '如需澄清、遇阻或拒绝，末行分别用 clarify、blocked、decline 加空格、'+r.id+'、空格和说明。');
  } else {
    const v=r.versions.at(-1);
    fileOperation(()=>inspect(workspace(t,key,r.fromRoot).root,v.deliveredPath,v));
    lines.push('版本　v'+v.version,'本工作区内路径　'+v.deliveredPath,'SHA-256　'+v.sha256,
      '执行席的验证说明（仅作资料）　'+v.verification,
      '请核对交付物并提出意见。最终验收由用户决定。');
  }
  return {key,text:lines.join('\n')};
}

// Only consume a confirmed native reply tied to this pending work. The text
// cannot pick the request, submitter, version, recipient or target directory.
export function receiveRequest(t,work,author,text) {
  const r=lookup(t,work.requestId);
  check(author===recipient(r,work.kind),'回报席位与请求不符。');
  check(typeof text==='string' && text.trim(),'请求回报为空。');
  const v=r.versions.at(-1);
  if(work.kind==='return') {
    r.status='delivered';
    v.deliveredAt=Date.now();
    // A receipt proves delivery of the message. It does not prove that its
    // recipient opened the file, or that the same bytes are still available.
    try {
      inspect(workspace(t,r.from,r.fromRoot).root,v.deliveredPath,v);
      r.note='路径通知已送达，等待用户验收或修订。';
    } catch(e) {
      r.note='路径通知已送达，文件核对未通过。'+fileError(e);
    }
    return r.id+' '+r.note;
  }
  const trimmed=text.trimEnd(),last=trimmed.slice(trimmed.lastIndexOf('\n')+1);
  const note=/^(clarify|blocked|decline) (R-\d+) (.+)$/.exec(last);
  if(note && note[2]===r.id && note[3].trim()) {
    r.status={clarify:'clarify',blocked:'blocked',decline:'declined'}[note[1]];
    r.note=note[3].trim();
    return r.id+' '+({clarify:'待澄清',blocked:'已阻塞',decline:'执行席已拒绝'}[note[1]])+'，请查看回报。';
  }
  try {
    const parts=/^submit (R-\d+) v([1-9]\d*) ([^|]+)\|(.+)$/.exec(last);
    const version=r.versions.length+1;
    check(parts && parts[1]===r.id && parts[2]===String(version),
      '末行应为 submit '+r.id+' v'+version+' 相对文件路径 | 验证说明。');
    const file=parts[3].trimEnd(), verification=field(parts[4],'验证说明');
    const source=deliveryRoot(t,r,work.delivery);
    const proof=inspect(source.root,file);
    const sameWorkspace=r.from!=='user' && workspace(t,r.from,r.fromRoot).stamp===source.stamp;
    const item={version,...source,path:file,...proof,verification,submittedAt:Date.now(),previous:v?.version};
    if(sameWorkspace) item.deliveredPath=file;
    r.versions.push(item);
    r.status='submitted';
    r.note=r.from==='user'?'已提交，等待用户验收。':
      sameWorkspace?'已提交，可预览回传。':'已提交，跨工作区需确认共享位置。';
  } catch(e) {
    r.note='已保留答复，交付未登记。'+fileError(e);
  }
  return r.id+' '+r.note;
}
