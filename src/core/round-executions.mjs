import fs from 'node:fs';
import path from 'node:path';
import { check } from './errors.mjs';
import { identity, digest } from './session-wire.mjs';
import { notices } from './task-hook.mjs';

export const isExecution=work=>work?.kind==='task' || work?.kind==='dispatch';
// Even when the native engine changes transcript segments, this session can
// have only one outstanding write. A receipt still needs the full identity.
export const seatLock=s=>digest([s.harness,s.source,s.id]);

export function restoreExecutions(t,keys) {
  check(t.executions==null || Array.isArray(t.executions),'执行记录格式异常，请先核对原会话。');
  check(!t.pending || !t.executions?.length,'串行投递与并行执行记录冲突。');
  if(isExecution(t.pending?.work)) {
    // An old single-flight desk stored the input as its last post. Migrate
    // only in memory; keep its pinned receipt, native prompt and ID unchanged.
    check(t.pending.included?.[0]===t.posts.length,'旧任务的原文位置不符，请先核对。');
    t.pending.inputNumber??=t.posts.length;
    t.executions=[t.pending];
    t.pending=null;
  }
  const seats=new Set(),ids=new Set(),inputs=new Set();
  const replied=new Set(t.posts.filter(p=>p.private && p.replyTo).map(p=>p.replyTo));
  for(const ticket of t.executions??[]) {
    const {item,messageId,inputNumber:n,work,included}=ticket;
    const key=identity(item),lock=seatLock(item),post=t.posts[n-1];
    if(ticket.sideChat) {
      check(!work && t.mode==='execute' && ticket.peer===t.peer && keys.includes(key) &&
        typeof messageId==='string' && messageId && !ids.has(messageId) && !seats.has(lock) &&
        Number.isSafeInteger(n) && n>0 && included?.length===1 && included[0]===n &&
        post?.author==='user' && !post.private && !post.withdrawn && post.channel==='chat' &&
        post.batchId && post.batchId===ticket.batchId && post.deliveries?.[key]===messageId &&
        !t.posts.some(p=>p.channel==='chat' && p.replyTo===n && p.author===key),
        '闲聊回执与原桌、消息或收件人不匹配，未认领。');
      seats.add(lock);
      ids.add(messageId);
      continue;
    }
    check(t.mode==='execute' && ticket.peer===t.peer && keys.includes(key) && isExecution(work) &&
      typeof messageId==='string' && messageId && !ids.has(messageId) && !seats.has(lock) &&
      Number.isSafeInteger(n) && n>0 && !inputs.has(n) && !replied.has(n) &&
      included?.length===1 && included[0]===n && post?.private && !post.withdrawn &&
      post.author==='user' && post.to===key && post.kind===work.kind && digest(post.work)===digest(work) &&
      (!post.messageId || post.messageId===messageId) &&
      (work.kind==='task'?work.to===key:t.requests?.some(r=>r.peer===t.peer && r.id===work.requestId && r.to===key)),
      '定向回执与原桌、任务或收件人不匹配，未认领。');
    seats.add(lock);
    ids.add(messageId);
    inputs.add(n);
  }
}

export function selectTicket(t,id) {
  const list=t.pending?[t.pending]:(t.executions??[]);
  check(list.length,'没有待核对记录。');
  check(id!==undefined || list.length===1,'有多条投递，请指定要操作的任务。');
  const ticket=id===undefined?list[0]:list.find(p=>p.messageId===id);
  check(ticket,'这条投递已变化，请刷新后核对。');
  return ticket;
}

export function executionRows(t,running) {
  return (t?.executions??[]).filter(ticket=>!ticket.sideChat).map(ticket=>{
    const {messageId:id,item,work,inputNumber}=ticket;
    const key=identity(item),run=running.get(id),hook=run?.hooks;
    const request=work.kind==='dispatch'?t.requests?.find(r=>r.id===work.requestId):null;
    const stale=item.harness==='codex' && t.seats.find(s=>identity(s)===key)?.file!==item.file;
    const editing=hook?.edit?(ticket.editMode==='strict'?' · 严格':' · 常规')+
      (hook.edit.bound?' · 写前检查已响应':' · 等待写前检查'):'';
    const steerStatus=hook?.steerStatus;
    const steer=steerStatus==='pending'?'转向待递交 · ':steerStatus==='sent'?'新指令已交给钩子 · ':'';
    const phase=run?steer+(run.reviews?run.reviews.phase+' · ':'')+run.phase+(hook?' · '+hook.status():'')+editing+
      (run.invitation?' · '+run.invitation.phase:''):
      stale?'上轮指向旧分段，请先查看投递并核对原窗口。':ticket.warning || '上次中断，请核对原会话。';
    return {id,key,label:t.names[key],inputNumber,kind:work.kind,requestId:request?.id,
      canSteer:!!hook?.canSteer,steerStatus,
      goal:request?.goal??work.goal,active:!!run,stopping:!!run?.controller.signal.aborted,phase,
      reminder:hook?.canRemind?{id,text:notices.task}:undefined};
  });
}

export function writerRoot(item) {
  let root,stat;
  try {
    root=fs.realpathSync.native(item.cwd);
    stat=fs.statSync(root,{bigint:true});
  } catch { check(false,'无法核实执行工作区，请刷新原会话。'); }
  check(stat.isDirectory(),'执行工作区已变化。');
  return {root,stamp:digest([root,String(stat.dev),String(stat.ino)])};
}
export function contains(root,other) {
  const rel=path.relative(root,other);
  return !path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep);
}
export function checkWriter(item,route,unresolved,expected,canShare) {
  if(route==='exec') return;
  const current=writerRoot(item);
  check(!expected || expected.stamp===current.stamp,'执行工作区已变化，请重新预览。');
  for(const {ticket} of unresolved.values()) {
    if(!isExecution(ticket.work) || ticket.route==='exec') continue;
    const other=ticket.writer??writerRoot(ticket.item);
    if(other.stamp===current.stamp && canShare?.(ticket)) continue;
    check(!contains(current.root,other.root) && !contains(other.root,current.root),
      '相同或嵌套工作区已有可能写入的任务，请等待完成或先核对回执。');
  }
  return current;
}
