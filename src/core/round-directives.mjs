import {randomBytes,randomUUID} from 'node:crypto';
import {check} from './errors.mjs';
import {identity,digest} from './session-wire.mjs';
import {isExecution} from './round-executions.mjs';

// A directive belongs to a task, not a seat's future turns. Only these live
// associations can observe a hook. The local card is never a dispatch queue.
const active=Symbol('current directive');
const response=Symbol('verified directive response');
const pending='待递交', sent='已交给钩子', answered='已响应', missed='未触达', unknown='送达不明';
const uncertain='未收到完整递交凭据，请核对原窗口，圆桌不会重发。';
const stale='接收人、原任务或可递交状态已变化，请重新预览。';

function reason(run,ticket) {
  if(!run || run.recover) return '任务回执待核对，不能追加指令。';
  if(run.controller.signal.aborted) return '任务正在停止。';
  if(run.pending!==ticket || run.hooks?.job!==ticket) return '本任务未接入转向钩子或钩子尚未就绪。';
  if(run.hooks.steerUncertain) return '前一条指令送达不明，请先核对原窗口。';
  if(run.hooks.steerStatus==='pending') return '已有指令待递交。';
  return run.hooks.canSteer?'':'本次钩子不可用或已收到收尾信号。';
}

function recipients(desk,{targets,messageId}) {
  const t=desk.table;
  const selected=messageId!=null;
  if(selected) check(typeof messageId==='string' && messageId,'请核对选中的执行任务。');
  if(selected && targets===undefined) targets=[];
  check(Array.isArray(targets) && targets.length===new Set(targets).size &&
    targets.every(k=>typeof k==='string' && t.seats.some(s=>identity(s)===k)),
    '请核对本桌接收席位，不能使用重复、缺失或已离桌的成员。');
  const jobs=new Map();
  for(const ticket of t.executions??[]) {
    if(ticket.peer!==t.peer || !isExecution(ticket.work)) continue;
    const key=identity(ticket.item),id=ticket.messageId;
    jobs.set(key,{key,label:t.names[key],messageId:id,number:ticket.inputNumber,
      reason:reason(desk.running.get(id),ticket)});
  }
  for(const run of desk.running.values()) {
    const w=run.waiting;
    if(!isExecution(w)) continue;
    jobs.set(w.key,{key:w.key,label:t.names[w.key],messageId:w.id,number:null,reason:'任务还在排队，尚未投递。'});
  }
  let rows;
  if(selected) {
    const job=[...jobs.values()].find(r=>r.messageId===messageId);
    check(job && (!targets.length || targets.length===1 && job.key===targets[0]),stale);
    rows=[job];
  } else if(targets.length) {
    rows=targets.map(key=>jobs.get(key)??{key,label:t.names[key],messageId:null,number:null,
      reason:'该成员没有本桌运行中的执行任务。'});
  } else rows=[...jobs.values()];
  return {broadcast:!selected && !targets.length,
    targets:rows.map(row=>({...row,available:!row.reason}))};
}

function validateText(desk,text) {
  check(typeof text==='string' && text.trim() && text.length<=750 &&
    !/[\p{C}\p{Zl}\p{Zp}]|--task\b|<\/?(?:USER_REQUEST|SYSTEM_MESSAGE|ADDITIONAL_METADATA)>|【指令回执】/iu.test(text),
    '指令限 1 到 750 个字符的单行文字，不能包含任务凭据、隐藏字符或协议标记。');
  for(const run of (desk.manager?.allRunning??desk.running).values()) {
    const token=run.hooks?.edit?.token;
    check(!token || !text.includes(token),'指令不能包含任务凭据。');
  }
  return text.trim();
}

export function directiveCommand(desk,c) {
  const prior=desk.directiveReview;
  desk.directiveReview=null;
  const t=desk.table;
  check(!desk.closed && !desk.readOnly && t && c.peer===t.peer && t.mode==='execute',
    '请返回原桌执行模式，核对当前任务。');
  if(c.op==='round.directivePreview') {
    const text=validateText(desk,c.text);
    const selection={targets:Array.isArray(c.targets)?[...c.targets]:c.targets,messageId:c.messageId};
    const preview={token:randomUUID(),text,...recipients(desk,selection)};
    for(const row of preview.targets) {
      const run=desk.running.get(row.messageId);
      if(run) run.change=null;
    }
    desk.directiveReview={table:t,expires:Date.now()+120000,selection,preview};
    return structuredClone(preview);
  }
  check(c.op==='round.directiveSend' && prior?.table===t && c.confirmed===true &&
    c.token===prior.preview.token && Date.now()<prior.expires,'请重新预览并确认本批指令。');
  const {text,targets,broadcast}=prior.preview;
  validateText(desk,text);
  check(digest(recipients(desk,prior.selection))===digest({broadcast,targets}),stale);
  check(targets.some(r=>r.available),'本次没有能递交指令的执行任务，未发送。');
  const card={id:randomUUID(),text,after:t.posts.length,time:Date.now(),targets:targets.map(row=>{
    const {key,label,messageId,number,available,reason}=row;
    const target={key,label,messageId,number};
    if(!available) return {...target,status:missed,detail:reason};
    // Numbered deliveries have a fixed response grammar. Never add a receipt
    // instruction to dispatch, or interpret its result as an acknowledgement.
    if(desk.running.get(messageId).pending.work.kind==='task')
      target.ack='【指令回执】'+randomBytes(10).toString('hex');
    return {...target,status:pending,detail:'等待下一次可用的执行钩子。'};
  })};

  // Persist intent first. If this write fails, no hook or approval was touched.
  const updated=t.updated;
  (t.directives??=[]).push(card);
  try { desk.write(t); }
  catch(e) {
    t.directives.pop();
    if(!t.directives.length) delete t.directives;
    t.updated=updated;
    throw e;
  }
  for(const row of card.targets) if(row.status===pending) desk.running.get(row.messageId)[active]=card.id;
  for(const row of card.targets) {
    if(row.status!==pending) continue;
    const run=desk.running.get(row.messageId);
    run.change=null;
    try {
      run.hooks.steer(text+(row.ack?'　若已响应且格式允许，回报末行另写'+row.ack:''));
    } catch {
      if(run.hooks.steerStatus!=='pending' && !run.hooks.steerUncertain) {
        row.status=missed;
        row.detail='未能登记指令，请检查执行钩子或核对原窗口。';
        continue;
      }
      row.status=unknown;
      row.detail=uncertain;
    }
    run.reviews?.redirect();
  }
  try {
    if(card.targets.some((row,i)=>targets[i].available && row.status!==pending)) desk.write(t);
  }
  catch {
    // The original card is durable. A command may already be in the pipe,
    // so never tell the user to submit the same batch again.
    desk.phase='本批指令已登记，但最新状态未能保存。请核对原窗口，不要重复发送。';
  }
  desk.notify();
  return desk.status();
}

function receiptBody(reply,ack) {
  if(!ack || typeof reply!=='string') return;
  const answer=reply.replace(/\r?\n$/,'');
  if(!answer.endsWith('\n'+ack)) return;
  const body=answer.slice(0,-ack.length-1).replace(/\r$/,'');
  if(body.trim()) return body;
}

// Called before the normal receipt write. Preserve the original reply for
// native proof checks; only a matched final line may be omitted from display.
export function syncDirectives(desk,run,reply) {
  const t=desk.table;
  if(!t?.directives?.length || !run.parallel) return false;
  let changed=false;
  for(const card of t.directives) {
    const row=card.targets.find(r=>r.messageId===run.id);
    if(!row || row.status===missed || row.status===answered) continue;
    const job=run.pending;
    const body=receiptBody(reply,row.ack);
    if(body && job?.peer===t.peer && job.messageId===run.id && job.work.kind==='task' &&
      job.inputNumber===row.number && identity(job.item)===row.key) {
      run[response]={reply,body};
      row.status=answered;
      row.detail='该任务的最终回报明确回应了本条指令。';
      changed=true;
      continue;
    }
    if(row.status!==pending) continue;
    const hook=run.hooks;
    if(run[active]!==card.id || hook?.steerUncertain) {
      row.status=unknown;
      row.detail=uncertain;
    } else if(hook?.steerStatus==='sent') {
      row.status=sent;
      row.detail='执行钩子已收到指令，成员是否采纳请核对回报。';
    } else if(reply!==undefined || !job || !hook?.active || hook.problem || run.controller.signal.aborted) {
      row.status=hook?.steerClaimed?unknown:missed;
      row.detail=hook?.steerClaimed?uncertain:'任务或钩子已停止，未递交指令。';
    } else continue;
    changed=true;
  }
  return changed;
}

export function stripDirectiveReceipt(run,reply) {
  const verified=run[response];
  return verified && verified.reply===reply?verified.body:reply;
}

export function directiveRows(desk) {
  return (desk.table?.directives??[]).map(({id,text,after,time,targets})=>({
    id,text,after,time,targets:targets.map(({key,label,messageId,number,status,detail})=>{
      if(status===pending && desk.running.get(messageId)?.[active]!==id) {
        status=unknown;
        detail=uncertain;
      }
      return {key,label,messageId,number,status,detail};
    })
  }));
}
