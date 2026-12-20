import {randomUUID} from 'node:crypto';
import {check} from './errors.mjs';
import {digest,identity,routeFor} from './session-wire.mjs';
import {seatLock} from './round-executions.mjs';
import {makePlan,startBudget} from './round-plan.mjs';
import {checkText} from './relay/agy-desktop.mjs';

// Execution chat sends only the reviewed question. Task prompts, reports,
// approvals, directives and even other simultaneous answers are never quoted.
export function sideEnvelope(t,review,messageId) {
  const {text,batchId,seats:[seat]}=review;
  const key=identity(seat);
  const prompt='【圆桌 · '+t.title+'｜执行中闲聊 · '+messageId+'】你是「'+t.names[key]+'」。\n'+
    '仅作一次文字回复，原话在本桌公开。闲聊不改变任务、优先级或授权。'+
    '不要执行命令、修改文件、对外操作或透露私有信息。\n用户：'+text.replace(/\r\n?|\n/g,'\n　');
  checkText(prompt);
  // A fan-out has one public question and an independent native receipt
  // per recipient. Allocate the number only when the first ticket is sent.
  const index=t.posts.findIndex(p=>p.author==='user' && p.batchId===batchId);
  const input=index===-1?{author:'user',channel:'chat',kind:'question',mode:'execute',time:Date.now(),
    text,batchId,deliveries:{}}:t.posts[index];
  check(input.channel==='chat' && input.text===text && !input.withdrawn && !input.deliveries[key],
    '本批闲聊已投递或原话已变化。');
  return {input:index===-1?input:null,post:input,number:index===-1?t.posts.length+1:index+1,prompt};
}

export function sideRows(t,running) {
  return (t?.executions??[]).filter(ticket=>ticket.sideChat).map(ticket=>{
    const {messageId,batchId,item,inputNumber:number}=ticket,key=identity(item),run=running.get(messageId);
    return {messageId,batchId,key,label:t.names[key],number,active:!!run,
      phase:run?.phase || ticket.warning || '闲聊回执待核对，请回原桌查看。'};
  });
}

function inspect(desk,seat,targeted) {
  const {manager,wire}=desk;
  check(!seat.problem,seat.problem);
  const holder=manager.turns.owner(seat);
  let pin;
  if(holder) {
    check(targeted,'原会话正忙');
    pin=manager.turns.sharedPin(desk,seat,true);
  } else {
    check(!desk.unresolved.has(seatLock(seat)) && !wire.blocked(seat),'原会话还有待核对回执');
    const state=wire.probe?wire.probe(seat):{pin:wire.pin(seat)};
    if(state.busy && targeted) desk.watchNative(seat);
    check(!state.busy,'原窗口正忙，请在空闲后重新核对');
    pin=state.pin;
  }
  const route=routeFor(seat,pin);
  if(route==='queue') wire.checkQueue();
  if(route==='sidecar') check(wire.connected,'反重力 Sidecar 尚未连接');
  return {pin,route,owner:holder?.run.id,waitHint:holder?
    '等待「'+holder.desk.table.title+'」当前问答结束并核实回执。排队期间不扣次，预览起 2 分钟内未轮到需重新核对。':undefined};
}

export function sideCommand(desk,c) {
  const t=desk.table,review=desk.sideReview;
  desk.sideReview=null;
  check(t && t.peer===c.peer && !desk.closed && !desk.readOnly && t.mode==='execute' &&
    !t.dispatchPaused && !desk.serial && !t.pending && !t.card,'当前无法发送执行闲聊，请核对本桌、暂停状态和待处理事项。');
  const roster=digest([t.peer,t.title,t.names,t.seats.map(identity)]);
  if(c.op==='round.sidePreview') {
    const {targets:asked,text}=c;
    check(Array.isArray(asked) && new Set(asked).size===asked.length &&
      asked.every(key=>t.seats.some(s=>identity(s)===key)),'请核对本桌闲聊接收人。');
    check(typeof text==='string' && text.trim() && text.length<=3500 && !text.includes('\0') &&
      !/--task\b/i.test(text),'闲聊限 3500 字符，不要附带任务凭据。');
    for(const run of desk.allRunning.values()) {
      const secret=run.hooks?.edit?.token;
      check(!secret || !text.includes(secret),'闲聊不能包含执行任务的凭据。');
    }
    checkText(text);
    const targeted=asked.length>0,targets=[],skipped=[],entries=[];
    const token=randomUUID(),batchId=randomUUID(),expires=Date.now()+120000;
    for(const seat of t.seats) {
      const key=identity(seat),label=t.names[key];
      if(targeted && !asked.includes(key)) continue;
      try {
        const {pin,route,owner,waitHint}=inspect(desk,seat,targeted);
        const plan=makePlan(t,{order:[key],close:false,limit:1,perSeat:1});
        const entry={targeted,text,batchId,seats:[seat],pins:{[key]:pin},owner,
          queue:route==='queue',sidecar:route==='sidecar',firstId:randomUUID(),expires,plan};
        sideEnvelope(t,entry,entry.firstId);
        entries.push(entry);
        targets.push({key,label,cwd:seat.cwd,route,waitHint});
      } catch(error) {
        const reason=error.code && error.code!=='INVALID'?'原会话状态无法核对':error.message;
        if(targeted) check(false,label+' · '+reason+'。未发送本批闲聊。');
        skipped.push({key,label,reason});
      }
    }
    check(entries.length,'没有空闲且可核实的席位。请稍后再试，或 @ 点名本桌正在使用的席位。');
    desk.sideReview={token,roster,entries,expires};
    return {token,text,batchId,targets,skipped};
  }
  check(c.op==='round.sideSend' && review && c.confirmed===true && c.token===review.token &&
    review.roster===roster && Date.now()<review.expires,'闲聊预览已失效，请核对接收席与次数。');
  // Validate the entire approved set before starting even the first turn.
  // A previously skipped seat cannot silently join after becoming idle.
  const fresh=desk.wire.list().items;
  for(const entry of review.entries) {
    const seat=entry.seats[0],key=identity(seat);
    const matches=fresh.filter(s=>identity(s)===key);
    check(matches.length===1 && !matches[0].problem && matches[0].file===seat.file,
      '原会话或分段已变化，请重新预览闲聊。');
    const {pin,owner}=inspect(desk,seat,entry.targeted);
    check(owner===entry.owner && digest(pin)===digest(entry.pins[key]),'接收席状态已变化，请重新预览闲聊。');
  }
  for(const entry of review.entries) {
    startBudget(entry.plan);
    desk.start(null,entry);
  }
  return desk.status();
}
