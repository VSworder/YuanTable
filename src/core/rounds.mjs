import { randomUUID } from 'node:crypto';
import { legacyCodexSeats } from './codex-session.mjs';
import { SessionWire, digest, identity, problem, engines, engineName, routeFor, verifyHook } from './session-wire.mjs';
import { TaskNotices } from './task-notices.mjs';
import { notices } from './task-hook.mjs';
import { check, CommandError } from './errors.mjs';
import { sharedInput, contextFor, recordReceipt, minutes } from './round-context.mjs';
import { makePlan, chooseOpening, extendPlan, charge, startBudget, roundOpen, turnWaitMs, roleFor, scheduling, suggestedSeat } from './round-plan.mjs';
import { checkText, participantCheckpoint } from './relay/agy-desktop.mjs';
import { modes, decision, workState, prepareWork, workEnvelope, reserveWork, recordWork } from './round-work.mjs';
import { helpCommand } from './round-help.mjs';
import {externalMeeting,finishMeeting,invitationPreview,inviteForTask,meetingEnvelope,TaskMeeting,verifyInvitation,consultationSettings,policyFor} from './round-meeting.mjs';
import {Consultations} from './round-consult.mjs';
import { manageRequest } from './round-requests.mjs';
import { isExecution, seatLock, restoreExecutions, selectTicket, executionRows } from './round-executions.mjs';
import { EditLedger, planEdits, handoverNotice } from './edit-ledger.mjs';
import {bindBoard,boardRows} from './work-board.mjs';
import {RoundApprovals,taskTimer} from './round-approvals.mjs';
import {inspectEdit} from './edit-hook.mjs';
import {prepareWake,wakeRows} from './round-wake.mjs';
import {planRows} from './round-division.mjs';
import {cooperate,summary as coopSummary,statuses as coopSteps,bindWork,planText,checkPlan,debit,refund,chargeMeeting,quotaPause,verifyReserved} from './round-cooperation.mjs';
import {RoundBatches} from './round-batches.mjs';
import {Coordinator} from './round-coordination.mjs';
import {RoundMembers} from './round-members.mjs';
import { RoundObserver } from './round-observer.mjs';
import {participantPlan} from './participant.mjs';
import { cardHint,pauseForCard,answerCard,announceDecision } from './round-cards.mjs';
import {chatBatch,chatQueue,enqueueChat} from './round-chat.mjs';
import {TurnQueue} from './round-queue.mjs';
import {sideCommand,sideRows,sideEnvelope} from './round-sidechat.mjs';
import {directiveCommand,directiveRows,syncDirectives,stripDirectiveReceipt} from './round-directives.mjs';

const visible = s => ({key:identity(s),id:s.id,title:s.title,cwd:s.cwd,harness:s.harness,
  engine:engines.find(e=>e.id===s.harness)?.name,
  source:s.source,time:s.time,problem:s.problem});
const name=(t,key)=>key==='user'?'用户':t.names[key];
const titleOf=t=>t.title || '原会话圆桌 · '+t.peer.slice(-6);
const sessionProblem=e=>e instanceof CommandError && e.code==='SESSION'?e.message:problem(e);
function deskTitle(input) {
  const title=typeof input==='string'?input.trim():'';
  check(title && title.length<=48 && !/[\p{Cc}\p{Zl}\p{Zp}【】｜<>]/u.test(title),
    '桌名限 1 到 48 个字符，不能换行或含有【】｜<>。');
  return title;
}
function loadTable(peer,seats,data) {
  const t=data ?? {peer,posts:[],read:{}};
  check(t.peer===peer,'圆桌身份已变化。');
  if (data && !t.seats) {
    // Convert the legacy pair only in memory. The original ticket and prompt
    // remain byte-for-byte intact until a later, explicit write on this table.
    const a=seats.find(s=>s.harness==='codex'), b=seats.find(s=>s.harness==='agy');
    check(seats.length===2 && a && b && identity(t.codex)===identity(a) && identity(t.agy)===identity(b),
      '旧圆桌的会话身份不匹配，请核对。');
    const aliases={codex:identity(a),agy:identity(b),user:'user'};
    t.read={[aliases.codex]:t.read.codex,[aliases.agy]:t.read.agy};
    for (const p of t.posts) {
      p.author=aliases[p.author];
      if (p.to) p.to=aliases[p.to];
    }
    delete t.codex;
    delete t.agy;
  }
  const keys=seats.map(identity);
  check(!t.seats || digest(t.seats.map(identity).sort())===digest([...keys].sort()),'圆桌成员与记录不符。');
  restoreExecutions(t,keys);
  check(!t.pending || keys.includes(identity(t.pending.item)),'上次投递与席位不匹配。');
  if(t.pending?.work) {
    const p=t.posts.at(-1), pending=t.pending;
    check(pending.peer===peer && p?.private && p.author==='user' && p.to===identity(pending.item) &&
      p.kind===pending.work.kind && digest(p.work)===digest(pending.work) &&
      pending.included?.length===1 && pending.included[0]===t.posts.length &&
      (pending.inputNumber==null || pending.inputNumber===t.posts.length),
      '定向回执与原桌、任务或收件人不匹配，未认领。');
  }
  t.seats=seats;
  t.mode??='topic';
  t.seenModes??={};
  t.names??={};
  t.skipped??={};
  for (const s of seats) {
    const key=identity(s), group=seats.filter(x=>x.harness===s.harness);
    t.read[key]??=0;
    t.names[key]??=engineName(s)+(group.length>1?' '+(group.indexOf(s)+1):'');
  }
  return t;
}
// The extension can spend part of an existing budget. offset + maximum
// is the boundary of this approval, not necessarily the round limit.
function extensionUsage(plan,used) {
  const {offset,maximum}=plan.originalExtension??plan;
  return '本轮已用 '+used+'/'+plan.budget.limit+' 次 · 本次续聊已用 '+(used-offset)+'/'+maximum+' 次';
}
function turnLabel(plan,step) {
  const current=plan.offset+step+1;
  return plan.extension?extensionUsage(plan,current):current+'/'+(plan.offset+(plan.maximum??plan.order.length));
}
function autoStopped(t,plan,reason) {
  const b=t.budget;
  const usage=plan.extension?extensionUsage(plan,b.used):'已用 '+b.used+'/'+b.limit+' 次';
  t.note='自动接话已停，'+usage+'。'+reason;
  if(roundOpen(b)) b.again={order:[...(plan.cardRoster??plan.participants)],mode:t.mode,through:t.posts.length,
    ...(plan.autoLead || plan.extension?.autoLead?{autoLead:true}:{})};
}
function envelope(table,plan,step,ticket,route,dir,pin) {
  if(plan.work) return workEnvelope(table,plan,ticket,route);
  const key=plan.order[step];
  const item=table.seats.find(s=>identity(s)===key);
  const mode=plan.meeting?(plan.meeting.direct?'短讯':'短会'):table.mode==='chat'?'闲聊':'议题';
  const strategy=plan.announcement?'传达决定':plan.auto?'自动接话':plan.pauseEach?'手动动态':'固定顺序';
  const join=!table.read[key] || !!table.rosterChanged?.[key];
  let participant=participantPlan(dir,item,table.peer,mode,strategy,join);
  if(participant && !participant.warning && item.harness==='agy' && item.source==='desktop') {
    // Scope rule reuse only. The desk, grants, session identity and receipt stay unchanged.
    const checkpoint=participantCheckpoint(item.file,pin);
    if(checkpoint) participant=participantPlan(dir,item,[table.peer,checkpoint],mode,strategy,join);
  }
  const compact=participant && !participant.warning;
  if(plan.meeting) return {...meetingEnvelope(table,plan,step,ticket,compact),participant};
  const role=roleFor(plan,step),kind=plan.announcement?'decisionReply':table.mode==='chat' && role!=='closing'?'chat':role;
  const context=contextFor(table,key,plan.scope);
  const task={
    decisionReply:'请独立核对用户决定 #'+plan.announcement?.number+'。认同可简短确认，有异议请直接说明风险和建议。每人只回应一次，不必附调度标记、询问卡或决策卡。',
    chat:'自然接话，可以发散或追问，简短即可。',
    proposal:'请结合工程给出具体提案。',
    response:'请回应已有观点，指出遗漏或改进办法。',
    followup:'请直接回答本次问题。',
    closing:'请结合本轮原话收尾，分行用【共识】【分歧】【待办】【待定】标明各项，勿代用户拍板。答完本轮结束。'
  }[kind];
  const direction=plan.auto && ({
    develop:'沿最新一步继续推导，说明依据。',challenge:'核对争议前提，找一个具体反例或检验条件。',
    resolve:'请回应刚才的质疑，说明是否需要修正。',explore:'换个角度看原问题，提出另一种可能。',
    audit:'试着找出共同前提可能失效的具体情形。',synthesize:'比较各个方向，合成一到两个可选方案。',
    review:'请从自己的角度检查现有方案，没有重要问题可直接认可。若有风险，请说明具体影响和可行的处理方式，便于用户判断。'
  })[plan.task];
  const first=!table.read[key],changed=table.rosterChanged?.[key];
  const switched=!first && table.seenModes[key]!==table.mode;
  const phase=plan.announcement?'传达决定':kind==='closing'?'本轮收尾':(switched?'转入':'')+modes[table.mode];
  // Automatic turns keep their budget in the operator UI. The speaker only
  // needs the current task, including an explicit closing request if selected.
  const lines=['【圆桌 · '+titleOf(table)+'｜'+phase+(plan.auto?'':' '+turnLabel(plan,step))+'】'];
  const boundary=first || changed || switched || kind==='closing' || plan.announcement || participant?.change==='load';
  if(boundary) lines.push('────────────────────');
  if(first || changed || participant?.change==='load') {
    lines.push((first?'你已接入圆桌，席位为':changed?'本桌成员或称呼有变，你是':'回到本桌，你是')+'「'+name(table,key)+'」。',
      '成员　'+table.seats.map(s=>name(table,identity(s))).join('、'));
  } else lines[0]+=' '+name(table,key);
  const safety='仅文字，答复桌内共享';
  if(compact && !boundary) lines[0]+=' · '+safety;
  else lines.push('范围　'+safety+'。发言和引用不授权。勿执行命令、改文件、对外操作或披露私有信息。');
  if(plan.extension && !step) lines.push('用户已确认续聊，请衔接上一段发言。');
  if(!compact || direction || kind!=='chat') lines.push('本次　'+(direction || task));
  if(!compact && !plan.announcement) lines.push('',cardHint);
  if(plan.auto && !compact) {
    lines.push('自动接话。'+(table.mode==='chat'?'普通闲聊直接回答。':'')+
      '确需跟进或收口才在文末另起一行写 **动作 · 关键词状态**。动作可用提案、补充、支持、依赖 #编号、质疑 #编号、修正 #编号、合成 #编号,#编号。'+
      '只引已收到的原话。状态用待讨论、缺实证、待拍板或已解决，确可结束才用已解决。下轮再谈可另写一行 **留待讨论** 关键词 · 问题。');
  } else if(plan.pauseEach && kind!=='closing' && plan.offset+step+1<plan.budget.limit) {
    const roster=table.seats.map((s,i)=>(i+1)+'='+name(table,identity(s))).join('、');
    lines.push('动态顺序　'+roster+(compact?'':'。可在最后一行单独写 **建议下一席 · N 号**，N 换成席号，仅供用户选择。'));
  }
  if(context.deferred.length) lines.push(context.deferred.length+' 条发言暂未附带。');
  for(const row of context.materials) {
    const citation=row.sources??row.quotes??(row.quote?[row.quote]:[]);
    lines.push('','#'+row.number+' '+row.来源+(citation.length?'（引用 #'+citation.join('、#')+'）':''),
      row.正文.replace(/\r\n?|\n/g,'\n　'));
  }
  const prompt=lines.join('\n');
  const longest=context.materials.reduce((a,b)=>a && a.正文.length>=b.正文.length?a:b,null);
  check(prompt.length<=12000,name(table,key)+' 本次共 '+prompt.length+' 字符，超过 12000。'+
    (longest?'最长为 #'+longest.number+'。':'')+'请选「本次输入和引用」并补充短问题，或减少引用。未推进本席进度。');
  checkText(prompt);
  return {...context,prompt,kind,participant};
}
function codexScope(pin) {
  return digest([pin.writer,pin.policy,pin.model,pin.effort]);
}
// UI comparison only. The native transcript advances after each turn and
// must still be checked in full at send time. Sidecar exposes only its route.
function deliveryScope(seat,pin) {
  const route=routeFor(seat,pin);
  return {route,scopeStamp:seat.harness==='codex'?codexScope(pin):route};
}

// Home is an index, never a source of grants or a copy of private task content.
// Resolve the numbered entry again on the original table before showing details.
function inbox(t,live,running,edit,batch,detail=false) {
  const rows=[];
  // A navigation ticket is not an approval/receipt id. Replacing a card on
  // the same job must invalidate its previous link, even on the same desk.
  const ticket=(...parts)=>detail?{ticket:digest([t.peer,...parts])}:{};
  if (t.pending && !live) rows.push({kind:'receipt',label:'发言回执待核对',...ticket(t.pending.messageId)});
  for (const job of t.executions??[]) {
    const run=running.get(job.messageId);
    if(job.sideChat) {
      rows.push({kind:run?'running':'execution',label:t.names[identity(job.item)]+' · '+(run?'执行闲聊中':'闲聊回执待核对'),
        number:job.inputNumber,messageId:job.messageId});
      continue;
    }
    const approvals=run?.reviews?.rows().filter(c=>c.inputNumber===job.inputNumber && c.expiresAt>Date.now())??[];
    if(approvals.length) {
      for(const card of detail?approvals:approvals.slice(0,1))
        rows.push({kind:'approval',label:'等待审批',number:job.inputNumber,...ticket('approval',card.id)});
    } else rows.push({kind:run?'running':'execution',label:run?'任务执行中':'任务回执待核对',
      number:job.inputNumber,...ticket(job.messageId)});
  }
  if (batch) rows.push({kind:'batch',label:'Git 批次待核对'});
  if(t.dispatchPaused) rows.push({kind:'pause',label:'本桌已暂停派发'});
  const project=coopSummary(t);
  if(project?.waiting) {
    if(detail) {
      for(const step of coopSteps(t,t.coop).filter(s=>s.gate))
        rows.push({kind:'cooperation',number:step.input,label:'协作任务 '+step.no+' 待验收',...ticket(t.coop.id,step.input)});
    } else rows.push({kind:'cooperation',label:'协作计划 · '+project.waiting+' 项待验收'});
  }
  if(project?.result==='due')rows.push({kind:'outcome',label:'成果 v'+project.resultVersion+' 待最终验收',
    ...ticket(t.coop.id,t.coop.outcomes.at(-1).stamp)});
  if(project?.reason && !project.stop && !project.waiting)
    rows.push({kind:'cooperation',label:'协作待核对 · '+project.reason,...ticket(t.coop.id,t.coop.flow?.id,project.reason)});
  if(project?.stop && project.stage==='active' && !project.live)
    rows.push({kind:'limit',label:project.stop,...ticket(t.coop.id,project.stop)});
  if (edit && !live) rows.push({kind:'edits',label:'文件交接待核对'});
  const stages={open:'待派发',submitted:'待回传',delivered:'待验收',clarify:'待澄清',blocked:'遇到阻塞',declined:'对方未接受'};
  for (const req of t.requests??[]) {
    if(t.executions?.some(job=>job.work?.requestId===req.id)) continue;
    if (Object.hasOwn(stages,req.status)) rows.push({kind:'request',
      label:req.status==='submitted' && req.from==='user'?'待验收':stages[req.status],request:req.id,
      ...ticket(req.id,req.status,req.used)});
  }
  if (t.card) rows.push({kind:'card',label:t.card.kind==='decision'?'待拍板':'待回答',number:t.card.source,...ticket(t.card.id)});
  else if (live && !t.executions?.length) rows.push({kind:'running',label:'讨论中'});
  else if (!live && t.note?.startsWith('自动接话已停') && t.note.includes('待拍板'))
    rows.push({kind:'decision',label:'待拍板',...ticket(t.budget?.id,t.posts.length)});
  else if(!live && t.note?.startsWith('自动接话已停') &&
    (t.budget?.used>=t.budget?.limit || /已到(?:整轮时限|参与成员的单席上限|本次确认的续聊次数)|没有剩余发言名额/.test(t.note)))
    rows.push({kind:'discussionLimit',label:'讨论已到本次上限',...ticket(t.budget?.id,t.budget?.used)});
  else if(t.budget?.paused) rows.push({kind:'pause',label:'讨论已暂停'});
  return rows;
}

// The selected desk is a view. A native callback always belongs to the desk
// that created its ticket, even when the user navigates away mid-turn.
export class Rounds {
  desks=new Map();
  turns=new TurnQueue();
  get table() {return this.current.table;}
  get busy() {return [...this.desks.values()].some(d=>d.busy || d.coordinator.running());}
  get review() {return this.current.review;}
  set review(value) {this.current.review=value;}
  active(peer) {
    const desk=this.desks.get(peer);
    return !!(desk?.busy || desk?.coordinator.running());
  }
  get allRunning() {
    const active=new Map();
    for(const desk of this.desks.values()) for(const [id,run] of desk.running)
      if(run.pending) active.set(id,run);
    return active;
  }
  constructor(db,dir,notify,wire=new SessionWire(dir)) {
    this.db=db;
    this.dir=dir;
    this.wire=wire;
    this.notify=notify;
    this.edits=new EditLedger(db,()=>notify());
    db.exec('CREATE TABLE IF NOT EXISTS session_tables (peer TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)))');
    this.lastUpdated=db.prepare("SELECT max(json_extract(data,'$.updated')) AS last FROM session_tables").get().last??0;
    this.unresolved=new Map();
    // Only old receipts survive a restart. No saved meeting can wake a
    // member or resume the task which proposed it.
    for(const row of db.prepare("SELECT data FROM session_tables WHERE json_extract(data,'$.meeting.state')='running'").all()) {
      const t=JSON.parse(row.data);
      finishMeeting({table:t,dir,write:table=>db.prepare('UPDATE session_tables SET data=? WHERE peer=?')
        .run(JSON.stringify(table),table.peer)},'uncertain','上次短会中断。已取消后续调用，请核对已投递的内容。');
    }
    // Never recover queue authorization from disk. Keep only an explanation;
    // in-flight tickets use the separate, existing receipt recovery path.
    db.exec(`UPDATE session_tables SET data=json_remove(json_set(data,'$.queueStopped',
      '上次退出时仍在排队，未投递、未扣次。请核对草稿并重新发送。'),'$.queuedTurns')
      WHERE json_array_length(data,'$.queuedTurns')>0`);
    db.exec(`UPDATE session_tables SET data=json_set(data,'$.coop.flow.live',json('false'),
      '$.coop.flow.reason','上次退出中断了自主协调，请核对现场并重新确认。')
      WHERE json_extract(data,'$.coop.flow.live')=1`);
    for (const {peer,data} of db.prepare("SELECT peer,data FROM session_tables WHERE json_extract(data,'$.pending') IS NOT NULL OR json_array_length(data,'$.executions')>0").all()) {
      const t=JSON.parse(data);
      for(const ticket of [...(t.executions??[]),...(t.pending?[t.pending]:[])])
        this.unresolved.set(seatLock(ticket.item),{peer,ticket});
    }
    this.current=new Desk(this);
    // Only pre-existing bindings may use the old segmented-session key.
    // Don't rewrite a desk, receipt or contact to the new canonical key.
    this.savedKeys=new Set(db.prepare("SELECT j.key FROM session_tables t,json_each(t.data,'$.names') j UNION SELECT binding FROM round_contacts").all().map(r=>r.key));
    this.consult=new Consultations(this,table=>{
      const d=new Desk(this);
      d.table=table;
      return d;
    });
  }
  sessions() {
    const {items,errors}=this.wire.list();
    const contacts=new Set(this.current.members.cards().map(card=>card.key));
    const candidates=[],catalog=[];
    for(const item of items) {
      const aliases=legacyCodexSeats(item,s=>this.savedKeys.has(identity(s)));
      if(!aliases.length) {
        candidates.push(item);
        catalog.push(item);
        continue;
      }
      const matches=[item,...aliases];
      // Existing desks can have different keys across upgrades. Show a
      // single choice for new bindings, preferring the original name card.
      const primary=matches.find(s=>contacts.has(identity(s))) ??
        (aliases.length===1 && !this.savedKeys.has(identity(item))?aliases[0]:item);
      candidates.push(...matches);
      catalog.push(primary);
    }
    return {items:candidates,catalog,errors};
  }
  save() {this.current.save();}
  status() {return this.current.status();}
  recent() {return this.current.recent();}
  command(c) {
    check(!this.closed,'圆桌已关闭。');
    const old=this.current;
    if(c.op==='round.status' && c.peer && c.peer!==old.table?.peer) {
      const desk=this.desks.get(c.peer);
      check(desk,'当前圆桌已切换，请重新打开。');
      return desk.status();
    }
    if(!['round.open','round.list','round.create'].includes(c.op)) return old.command(c);
    // Explicitly refreshing a running desk in place must not replace it.
    if(c.op==='round.list' && c.peer && old.busy) return old.command(c);
    const live=c.op==='round.open' && this.desks.get(c.peer);
    const desk=live || new Desk(this);
    if(live) check(!c.seats && live.table.peer===c.peer,'请刷新会话后按桌号打开。');
    const result=live?desk.status():desk.command(c);
    if(old!==desk) {
      old.leave();
      this.current=desk;
    }
    return result;
  }
  close() {
    this.closed=true;
    this.consult.close();
    for(const d of new Set([...this.desks.values(),this.current])) d.close();
    this.desks.clear();
    this.wire.close();
  }
}

// One serial conversation OR independent, explicitly approved executions per desk.
class Desk {
  running=new Map();
  #observer=new RoundObserver();
  #cardResume=null;
  #seatScopes=new Map();
  #rememberScopes(seats,pins) {
    for(const seat of seats) {
      const key=identity(seat);
      this.#seatScopes.set(key,deliveryScope(seat,pins[key]));
    }
  }
  get busy() {return !!this.serial || this.running.size>0;}
  get items() {return this.manager.items;}
  set items(value) {this.manager.items=value;}
  get allRunning() {return this.manager.allRunning;}
  get runs() {return this.serial?[this.serial]:[...this.running.values()];}
  get waiting() {return this.runs.flatMap(run=>run.waiting?[{...run.waiting,phase:run.phase}]:[]);}
  constructor(manager) {
    this.manager=manager;
    const {db,dir,wire,edits,unresolved}=manager;
    Object.assign(this,{db,dir,wire,edits,unresolved});
    this.notify=()=>manager.notify(this.table?.peer);
    this.batches=new RoundBatches(db);
    this.coordinator=new Coordinator(this);
    this.members=new RoundMembers(db);
  }
  leave() {
    this.coopPreview=this.coordinator.preview=null;
    this.meetingReview=null;
    this.sideReview=this.directiveReview=null;
    this.review=this.batches.review=this.members.review=null;
    this.stopWatching();
    if(!this.busy && this.table) {
      if(this.#cardResume || this.coordinator.running()) this.manager.desks.set(this.table.peer,this);
      else this.manager.desks.delete(this.table.peer);
    }
  }
  stopWatching() {
    clearTimeout(this.watch);
    this.watch=null;
  }
  recent(forInbox=false) {
    const rows=[];
    const edits=new Set(this.edits.open().map(g=>g.peer));
    const batches=new Set(this.batches.live().filter(b=>b.state==='pending').map(b=>b.peer));
    for (const {data} of this.db.prepare('SELECT data FROM session_tables ORDER BY rowid DESC').iterate()) {
      const t=JSON.parse(data);
      // A user-approved external proposal and a regular desk with a similar
      // title remain visible. Task and private children retain their receipts
      // and direct links, but never provide a message preview or unread badge.
      const m=t.meeting;
      const background=m && !m.help && (Number.isSafeInteger(m.source) || !!m.consultTurn) &&
        !t.posts.some(p=>p.author==='user');
      if(background && !forInbox) continue;
      const desk=this.manager.desks.get(t.peer),live=!!desk?.busy;
      let issues=inbox(t,live,desk?.running??new Map(),edits.has(t.peer),batches.has(t.peer),forInbox);
      const waiting=desk?.waiting.length>0;
      if(waiting) {
        if(!t.executions?.length && issues[0]?.kind==='running') issues.shift();
        issues.push({kind:'waiting',label:'原会话排队中'});
      }
      if(t.queueStopped) issues.push({kind:'interrupted',label:'排队已停止'});
      if(background) {
        // Preserve the global close/access guard even when no action is due.
        issues=issues.filter(i=>!['running','waiting','pause','interrupted'].includes(i.kind));
        if(!live && !waiting && !issues.length) continue;
      }
      const question=!background && t.posts.findLast(p=>(p.author==='user' || p.kind==='meetingQuestion') && !p.withdrawn && !p.private);
      rows.push({peer:t.peer,title:titleOf(t),count:t.seats?.length??2,cardKind:t.card?.kind,
        updated:t.updated??t.posts.at(-1)?.time??0,snippet:question?question.text.slice(0,80).toWellFormed():'',
        ...(background?{background:true,...(!m.consultTurn && m.parent?{mutePeer:m.parent}:{})}:{}),
        ...(forInbox && t.coop?.flow?.live?{coordinating:true}:{}),
        ...(forInbox && t.coop?.stage==='active' && t.coop.deadline>Date.now()?{timed:true}:{}),
        issues,postCount:background?0:t.posts.length,mode:t.mode??'topic',
        status:waiting?'排队中':live?(desk.running.size?'执行中':'讨论中'):
          t.pending || t.executions?.length || edits.has(t.peer) || batches.has(t.peer)?'待核对':
          t.queueStopped?'排队已停止':t.budget?.paused?'已暂停':t.posts.length?'可继续':'新建'});
    }
    return rows.sort((a,b)=>b.updated-a.updated);
  }
  write(t,create=false) {
    // Several tables can be saved in one tick. Preserve activity order across restarts.
    t.updated=Math.max(Date.now(),this.manager.lastUpdated+1);
    const sql=create?'INSERT INTO session_tables(data,peer) VALUES (?,?)':'UPDATE session_tables SET data=? WHERE peer=?';
    check(this.db.prepare(sql).run(JSON.stringify(t),t.peer).changes===1,'圆桌已不存在，请刷新。');
    this.manager.lastUpdated=t.updated;
  }
  save() {
    this.write(this.table);
    this.notify();
  }
  select(table) {
    this.meetingReview=null;
    this.sideReview=this.directiveReview=null;
    if(this.table && this.manager.desks.get(this.table.peer)===this) {
      check(!this.busy,'本桌正在运行，不能重新载入。');
      this.manager.desks.delete(this.table.peer);
    }
    this.stopWatching();
    this.members.review=null;
    this.#cardResume=null;
    this.#seatScopes.clear();
    this.review=null;
    this.#observer.select(table.peer);
    this.table=table;
    for(const ticket of [...(table.executions??[]),...(table.pending?[table.pending]:[])]) {
      const key=seatLock(ticket.item);
      if(!this.unresolved.has(key)) this.unresolved.set(key,{peer:table.peer,ticket});
    }
    this.phase=null;
    const missing=table.seats.filter(s=>s.problem);
    this.readOnly=missing.length>0;
    if (this.readOnly) {
      this.phase='只读回看。'+missing.map(s=>name(table,identity(s))+' · '+s.problem).join('，');
    } else if (table.executions?.length) {
      this.phase='有待核对的执行任务，请逐项核对原会话。';
    } else if (table.pending) {
      const old=table.pending.item;
      const selected=table.seats.find(s=>identity(s)===identity(old));
      this.phase=old.harness==='codex' && old.file!==selected.file ?
        '上轮指向旧分段。请先核对原窗口和「查看投递」，确认放弃后可重新预览原议题。' :
        table.note || '上轮中断，请先核对原会话。';
    } else {
      try { this.#rememberScopes(table.seats,this.pins()); }
      // pins() has already sanitized native errors and attached the seat name.
      catch(e) { this.phase=sessionProblem(e); }
    }
    return this.status();
  }
  create(input,seats,source,startChat=false,aliases,meeting) {
    const title=deskTitle(input);
    check(new Set(seats.map(seatLock)).size===seats.length,'同一原会话不能重复入桌。');
    for (const s of seats) {
      engineName(s);
      check(!s.problem,s.problem);
    }
    // Only bindings and seat labels cross the boundary. Read positions start at zero.
    const table=loadTable('table-'+digest(randomUUID()),seats);
    table.title=title;
    if (startChat===true) table.mode='chat';
    if (source) table.mode=source.mode;
    if(meeting) table.meeting=meeting;
    this.members.setup(table,source,aliases);
    this.write(table,true);
    return this.select(table);
  }
  shortDesk(title,seats,meeting,request) {
    const child=new Desk(this.manager),{names,members}=this.table;
    const keys=new Set(seats.map(identity));
    const previous=this.table.updated;
    // Link the private task and the isolated transcript before any calls
    // leave the desktop. A failed write must not leave a half-created desk.
    this.db.exec('SAVEPOINT create_short_desk');
    try {
      child.create(title,seats,{mode:'topic',names,
        members:members && Object.fromEntries(Object.entries(members).filter(([k])=>keys.has(k)))},
        false,undefined,meeting);
      if(request) {
        request.shortPeer=child.table.peer;
        this.write(this.table);
      }
      this.db.exec('RELEASE create_short_desk');
    } catch(e) {
      if(request) delete request.shortPeer;
      this.table.updated=previous;
      this.db.exec('ROLLBACK TO create_short_desk; RELEASE create_short_desk');
      throw e;
    }
    return child;
  }
  status() {
    const t=this.table;
    const executions=executionRows(t,this.running);
    const sideChats=sideRows(t,this.running);
    const editRows=this.edits.rows(t,this.running);
    // The stored receipt describes its original result. A later manual
    // handover changes the live status without rewriting that receipt.
    const note=editRows.some(r=>!r.done)?t.note:t?.note?.replace(handoverNotice,'');
    const active=executions.filter(row=>row.active).length;
    const responses=new Map();
    for(const p of t?.posts??[]) if(p.kind==='decisionReply' && !p.private && !p.withdrawn) {
      if(!responses.has(p.replyTo)) responses.set(p.replyTo,new Set());
      responses.get(p.replyTo).add(p.author);
    }
    const summary=executions.length===1?executions[0].phase:
      executions.length?active+' 席执行中 · '+(executions.length-active)+' 席待核对':'';
    return {online:this.wire.connected,error:this.wire.error,active:this.busy,anyActive:this.manager.busy,waiting:this.waiting,peer:t?.peer,mode:t?.mode,
      title:t && titleOf(t),readOnly:!!this.readOnly,budget:t?.budget && structuredClone(t.budget),
      card:t?.card && structuredClone({...t.card,resume:this.#cardResume?.id===t.card.id?this.#cardResume.preview:undefined}),
      pausing:!!this.pauseRequested,canPause:!!this.serial && this.canPause && !this.serial.controller.signal.aborted,
      chatQueue:chatQueue(t,this.serial,this.canPause && !this.pauseRequested),
      approvals:Array.from(this.running.values()).flatMap(run=>(run.reviews?.rows()??[]).map(c=>({
        ...c,ticket:digest([t.peer,'approval',c.id])
      }))),
      sideChats,dispatchPaused:!!t?.dispatchPaused,directives:t?directiveRows(this):[],
      wakes:t?wakeRows(t,this.running,this.unresolved):[],
      plans:planRows(t),cooperation:coopSummary(t),
      outcomes:t?structuredClone([...(t.coopHistory??[]).flatMap(p=>(p.outcomes??[]).map((card,i,list)=>
        i===list.length-1?{...card,archived:true}:card)),...(t.coop?.outcomes??[])]):[],
      executions,editRows,board:boardRows(t,this.running,editRows),reminder:executions.length===1?executions[0].reminder:undefined,
      phase:this.serial?.phase || this.phase || t?.queueStopped || summary || this.waiting[0]?.phase || note || '',
      pending:!!t?.pending || executions.length>0 || sideChats.length>0,
      posts:t ? t.posts.map((p,i)=>({...p,number:i+1,speaker:p.originalSpeaker??name(t,p.author),
        coordination:p.work?.coord?.role || (p.private && p.replyTo?t.posts[p.replyTo-1]?.work?.coord?.role:undefined),
        respondingTo:p.to?p.originalTarget??name(t,p.to):undefined,
        ...(p.kind==='decision' && responses.has(i+1)?{chatDelivery:responses.get(i+1).size+' 席已回应'}:
          p.chatIds && !p.withdrawn?{chatDelivery:p.chatDelivered?'已送达':t.pending?.inputNumber===i+1?
          this.serial?'等待回执':'待核对':'未确认送达'}:{})})) : [],
      selected:t ? t.seats.map(s=>{
        const seat=visible(s);
        return {...seat,label:name(t,seat.key),...this.#seatScopes.get(seat.key)};
      }) : []};
  }
  command(c) {
    try { return this.route(c); }
    catch(e) {
      if (e instanceof CommandError || e.code?.startsWith('ERR_SQLITE')) throw e;
      throw new CommandError('SESSION',problem(e));
    }
  }
  #refreshCandidates() {
    const {items,catalog:choices,errors}=this.manager.sessions();
    const fresh=new Map(items.map(s=>[identity(s),s]));
    const catalog=this.members.catalog(choices.map(visible));
    this.items=fresh;
    return {engines,items:catalog,errors,online:this.wire.connected,error:this.wire.error};
  }
  route(c,automated=false) {
    const t=this.table;
    if(c.op==='round.observe') {
      check(!this.closed && t && c.peer===t.peer,'请先打开要观察的圆桌。');
      return this.observe(t);
    }
    if(!['round.health','round.recent','round.status','round.batchApply','round.batchTrial'].includes(c.op)) this.batches.review=null;
    if (c.op==='round.health') return {online:this.wire.connected,error:this.wire.error,scheduling};
    if (c.op==='round.recent') return this.recent(c.forInbox===true);
    if (c.op==='round.status') return this.status();
    if(c.op.startsWith('round.coop.')) return cooperate(this,c);
    if(!automated && this.coordinator.running() && ['round.preview','round.send','round.mode','round.rename',
      'round.reorder','round.meeting.preview','round.meeting.send','round.batchApply','round.batchTrial'].includes(c.op))
      check(false,'自主协调中，请先暂停或接管。');
    if(c.op!=='round.meeting.send') this.meetingReview=null;
    if(c.op==='round.dispatchPause') {
      check(!this.closed && !this.readOnly && t && t.mode==='execute' && c.peer===t.peer && c.confirmed===true &&
        typeof c.paused==='boolean' && c.paused!==!!t.dispatchPaused,'请核对本桌当前的派发状态。');
      this.review=this.sideReview=this.directiveReview=this.coopPreview=this.coordinator.preview=null;
      const previous=t.note;
      t.dispatchPaused=c.paused;
      this.phase=null;
      t.note=c.paused?'本桌已暂停新派发。排队已取消，已投递的操作请逐项核对。':
        '已恢复派发。不会自动补发，原队列需要重新核对。';
      try {this.write(t);}
      catch(e) {t.dispatchPaused=!c.paused;t.note=previous;throw e;}
      if(c.paused && this.coordinator.running())this.coordinator.end('全部暂停，已撤销未用的协调授权。');
      if(c.paused) for(const run of this.runs) {
        run.invitation?.cancel();
        if(run.waiting) {
          run.cancelledByUser=true;
          run.controller.abort();
        }
        // Hook registration yields to the dispatcher before native send.
        // A quick resume must not revive this already cancelled operation.
        if(run.preparing) run.cancelBeforeSend=true;
      }
      if(c.paused) for(const other of this.manager.desks.values()) {
        if(other.table?.meeting?.parent===t.peer && other.serial?.review?.plan.meeting)
          other.serial.controller.abort();
      }
      this.notify();
      return this.status();
    }
    if(c.op==='round.sidePreview' || c.op==='round.sideSend') {
      this.review=this.directiveReview=null;
      return sideCommand(this,c);
    }
    if(c.op==='round.directivePreview' || c.op==='round.directiveSend') {
      check(!this.closed && !this.readOnly && t && c.peer===t.peer && t.mode==='execute','请核对指令所在的执行桌。');
      this.review=this.sideReview=null;
      return directiveCommand(this,c);
    }
    if(t?.dispatchPaused && ['round.preview','round.send','round.mode','round.request.create'].includes(c.op))
      check(false,'本桌已暂停派发。请先核对在途任务，再恢复派发。');
    if (c.op==='round.steerPreview' || c.op==='round.steer') {
      this.directiveReview=null;
      const run=this.running.get(c.messageId),ticket=run?.pending;
      check(!this.closed && !this.readOnly && t?.peer===c.peer && ticket &&
        t.executions?.includes(ticket) && run.hooks?.canSteer && !run.controller.signal.aborted,
        '执行已结束、已有指令等待递交或钩子不可用。请核对原窗口。');
      const to=identity(ticket.item);
      if(c.op==='round.steerPreview') {
        run.change=null;
        check(c.to===to && typeof c.text==='string' && c.text.trim() && c.text.length<=800 &&
          !/[\p{C}\p{Zl}\p{Zp}]/u.test(c.text) && !/--task\b/i.test(c.text),
          '请确认原席位，转向限 1 到 800 个字符的单行文字，不要附带凭据。');
        const data={messageId:ticket.messageId,to,text:c.text.trim(),token:randomUUID()};
        run.change={...data,expires:Date.now()+120000};
        return data;
      }
      const change=run.change;
      run.change=null;
      check(change && c.confirmed===true && c.token===change.token && change.messageId===c.messageId &&
        change.to===to && Date.now()<change.expires,'指令或原任务已变化，请重新预览转向。');
      run.hooks.steer(change.text);
      run.reviews?.redirect();
      return this.status();
    }
    if (c.op==='round.approvalDecide' || c.op==='round.approvalLocate') {
      const run=this.running.get(c.messageId);
      check(!this.closed && t && t.peer===c.peer && run?.reviews && run.pending===run.reviews.job &&
        t.executions?.includes(run.pending),'审批已结束或对应任务已变化。');
      run.reviews.decide(c,c.op==='round.approvalLocate');
      return this.status();
    }
    if (c.op==='round.remind') {
      const run=this.running.get(c.messageId);
      check(run?.hooks?.canRemind && c.peer===t.peer && c.confirmed===true && run.pending===run.hooks.job,
        '请核对本次任务，提醒已失效或尚未确认。');
      run.hooks.remind();
      return this.status();
    }
    if(c.op==='round.chatQueue') {
      enqueueChat(t,this.serial,chatQueue(t,this.serial,!this.closed && !this.readOnly &&
        this.canPause && !this.pauseRequested),c);
      this.notify();
      return this.status();
    }
    if (c.op==='round.pause') {
      check(this.serial && c.peer===t.peer && this.canPause && !this.serial.controller.signal.aborted,'没有可插话的讨论。');
      this.pauseRequested=true;
      return this.status();
    }
    if (c.op==='round.stop') {
      check(this.busy && c.peer===t.peer,'当前没有这场讨论。');
      const queued=this.runs.find(r=>r.waiting && r.waiting.id===c.messageId);
      if(c.waitingOnly || queued || this.serial?.waiting && !c.messageId) {
        const waiting=queued??(!c.waitingOnly && !c.messageId?this.serial:null);
        check(waiting?.waiting && !waiting.controller.signal.aborted,'排队状态已变化，未停止已投递任务。');
        waiting.cancelledByUser=true;
        waiting.controller.abort();
        return this.status();
      }
      const run=this.serial ?? this.running.get(selectTicket(t,c.messageId).messageId);
      check(run && (c.messageId===undefined || run.pending?.messageId===c.messageId),'该任务已结束或正在等待核对。');
      run.phase='正在停下，不再转发。已排队或送达的发言无法撤回。';
      run.invitation?.cancel();
      run.controller.abort();
      return this.status();
    }
    check(!this.serial,'当前讨论尚未停下。');
    if(this.running.size) check(['round.work','round.minutes','round.preview','round.send','round.request.create',
      'round.inspect','round.recover','round.dismiss','round.editCheck'].includes(c.op),'执行中，请先等待或逐席停止。');
    if (c.op==='round.members.refresh') {
      // Opening the address book must not reselect the table, replace the
      // active seats or refresh their approved delivery scope.
      const book=this.members.command(this,{op:'round.members.list',peer:c.peer});
      this.members.review=null;
      return {...this.#refreshCandidates(),book};
    }
    if (c.op.startsWith('round.members.')) return this.members.command(this,c);
    if (c.op==='round.list') {
      this.members.review=null;
      this.#cardResume=null;
      this.#seatScopes.clear();
      // A refreshed catalogue cannot authorize a send using stale seat bindings.
      this.review=this.table=this.phase=null;
      this.#observer.select(null);
      this.readOnly=false;
      this.items=null;
      return this.#refreshCandidates();
    }
    if (c.op==='round.create') {
      check(Array.isArray(c.seats) && c.seats.length>=2 && c.seats.every(k=>this.items?.has(k)),
        '请选择至少两条可识别的原会话。');
      // A selection can outlive its native session or active transcript segment.
      const fresh=new Map(this.manager.sessions().catalog.map(s=>[identity(s),s]));
      const seats=c.seats.map(k=>{
        const seat=fresh.get(k);
        check(seat && seat.file===this.items.get(k).file,'原会话或分段已变，请刷新后核对建桌名单。');
        return seat;
      });
      return this.create(c.title,seats,null,c.startChat,c.aliases);
    }
    if (c.op==='round.open') {
      check(this.items && typeof c.peer==='string' && !c.seats,'请刷新会话后按桌号打开。');
      const row=this.db.prepare('SELECT data FROM session_tables WHERE peer=?').get(c.peer);
      check(row,'找不到这张圆桌。');
      const stored=JSON.parse(row.data);
      const seats=(stored.seats??[stored.codex,stored.agy]).map(s=>this.items.get(identity(s)) ??
        {...s,problem:'原会话缺席或工作区已变化'});
      return this.select(loadTable(c.peer,seats,stored));
    }
    check(t && c.peer===t.peer,'选中的圆桌已改变。');
    if(c.op==='round.consult.get' || c.op==='round.consult.set') return consultationSettings(this,c);
    if (c.op==='round.minutes') return minutes(t);
    if (c.op==='round.work') return workState(t);
    if (c.op==='round.batchList') return this.batches.list(t.peer);
    check(!this.readOnly || c.op==='round.inspect','当前仅可回看，请核对席位和本机接入后刷新会话。');
    if(c.op==='round.card') return this.#resolveCard(t,c);
    check(!t.card || ['round.copy','round.rename'].includes(c.op),'请先回答、决定或跳过本桌问题。');
    if (['round.batchPreview','round.batchApply','round.batchTrial','round.batchCheck'].includes(c.op)) {
      check(!this.closed && t.mode==='execute','请在执行模式中核对 Git 批次。');
      this.review=null;
      if(c.op==='round.batchPreview') return this.batches.preview(c,t,this.unresolved,this.allRunning);
      if(c.op==='round.batchTrial') return this.batches.trial(c,t,this.unresolved,this.allRunning);
      return c.op==='round.batchCheck'?this.batches.check(t,c.batchId):
        this.batches.apply(c,t,this.unresolved,this.allRunning);
    }
    if(c.op==='round.editCheck') {
      this.edits.recheck(t,c,this.running);
      this.review=null;
      return this.status();
    }
    if (c.op==='round.copy') {
      const copy=new Desk(this.manager);
      const result=copy.create(c.title,t.seats,t);
      this.leave();
      this.manager.current=copy;
      return result;
    }
    if (c.op==='round.rename' || c.op==='round.reorder') {
      const next={...t};
      if (c.op==='round.rename') next.title=deskTitle(c.title);
      else {
        const seats=new Map(t.seats.map(s=>[identity(s),s]));
        check(Array.isArray(c.seats) && c.seats.length===seats.size && new Set(c.seats).size===seats.size &&
          c.seats.every(k=>seats.has(k)),'调序只能使用原桌席位。');
        next.seats=c.seats.map(k=>seats.get(k));
      }
      this.write(next);
      return this.select(next);
    }
    if (c.op==='round.recover') {
      const ticket=selectTicket(t,c.messageId);
      check(!this.running.has(ticket.messageId),'该任务仍在运行或核对中。');
      this.start(ticket);
      return this.status();
    }
    if (c.op==='round.dismiss') {
      const ticket=selectTicket(t,c.messageId??c.checked);
      check(c.checked===ticket.messageId && !this.running.has(ticket.messageId),'请先核对这条投递。');
      check(!this.wire.blocked(ticket.item),'反重力仍有待核对回执，不允许放弃。');
      // A user-confirmed skip must never add this uncertain input to a future envelope.
      const work=ticket.work;
      const warning=work?recordWork(t,this.dir,work,'dismissed'):'';
      if(!work) recordReceipt(t,identity(ticket.item),ticket,false);
      // Step zero can be a text-free continuation. Only withdraw a user post
      // actually created by this send, never a prior decision or private report.
      const original=ticket.inputNumber?t.posts[ticket.inputNumber-1]:
        ticket.inputNumber===undefined && !ticket.included && ticket.step===0?t.posts.at(-1):null;
      const question=!ticket.sideChat && original?.author==='user' && !!original.private===!!work &&
        (work || !original.kind || ['question','interjection'].includes(original.kind))?original:null;
      if (question) question.withdrawn=true;
      this.clearPending(ticket);
      this.review=null;
      t.note='已按你的核对结果结束上轮，未重发。'+warning;
      if(ticket.kind==='meetingReply') finishMeeting(this,'dismissed',t.note,true);
      this.phase=null;
      this.save();
      return {...this.status(),draft:work?undefined:question?.text};
    }
    if (c.op==='round.inspect') {
      const ticket=selectTicket(t,c.messageId);
      return {id:ticket.messageId,recipient:name(t,identity(ticket.item)),
        route:ticket.route,queueId:ticket.queueId,turn:ticket.turn,
        dismissible:!this.readOnly && !this.running.has(ticket.messageId) &&
          !this.wire.blocked(ticket.item),prompt:ticket.shortGrant?
            ticket.prompt.replace(/--task [a-f0-9]{64}\b/g,'--task 〔本轮凭据已隐藏〕'):ticket.prompt};
    }
    check(!t.pending,'上轮回执不明，请先核对。');
    if(t.executions?.length || this.running.size) {
      if(c.op==='round.request.create') {
        // Keep the live table object referenced by the other delivery callbacks.
        this.review=this.phase=null;
        t.note=manageRequest(t,c);
        this.save();
        return this.status();
      }
      check((c.op==='round.preview' && isExecution(c.work)) ||
        (c.op==='round.send' && isExecution(this.review?.plan.work)),
        '还有执行任务或待核对回执。可继续给空闲席派发任务，其他操作请等待核对完成。');
    }
    if(c.op.startsWith('round.meeting.')) return externalMeeting(this,c);
    if(c.op.startsWith('round.help.')) {
      this.review=null;
      return helpCommand(this.dir,c);
    }
    if(c.op==='round.mode'||c.op==='round.decide'||c.op.startsWith('round.request.')) {
      this.sideReview=this.directiveReview=null;
      this.review=this.phase=null;
      const next=structuredClone(t);
      if(c.op==='round.mode') {
        check(Object.hasOwn(modes,c.mode) && typeof c.mode==='string','未知的圆桌模式。');
        next.mode=c.mode;
        next.note='已切换到'+modes[c.mode]+'，未发送消息。';
      } else if(c.op==='round.decide') {
        decision(next,c);
        next.note='决定已记入本桌，下次按预览范围补收。';
      } else next.note=manageRequest(next,c,file=>this.edits.checkCopy(file,t.peer,this.unresolved,this.batches));
      this.table=next;
      this.save();
      return this.status();
    }
    if (c.op==='round.finish') {
      check(t.budget?.paused && t.budget.id===c.continueId,'本轮已改变，请重新核对。');
      this.review=this.phase=null;
      delete t.budget.paused;
      t.budget.ended=true;
      t.note='本轮已结束，未继续转发。';
      this.save();
      return this.status();
    }
    if (c.op==='round.preview') {
      this.sideReview=this.directiveReview=null;
      this.stopWatching();
      this.review=null;
      let plan,input;
      const chat=c.chat==null?null:chatBatch(t,c);
      if((chat || c.announce!==undefined && t.mode==='chat') && t.budget?.chat && !t.budget.ended && roundOpen(t.budget))
        check(c.continueId===t.budget.id || c.newChatRound===true,'请沿用本段闲聊的次数，另开一轮需重新核对。');
      check(c.strategy!=='smart','智能调度尚未接入，请选固定或动态顺序。');
      if(c.announce!==undefined) {
        ({plan,input}=announceDecision(t,c,chat));
      } else if(c.extend!==undefined) {
        plan=extendPlan(t,c);
        plan.scope=sharedInput(t,c);
        check(plan.scope.history!=='selected','续聊需要原轮公开材料。');
        const choice=this.#observer.resume(t,s=>this.canSpeak(s),plan);
        check(choice.seat && plan.order.includes(choice.seat) && choice.seat!==t.posts.at(-1).author,
          choice.stop || '未找到可接收新材料的下一席。');
        plan.order=[choice.seat,...plan.order.filter(k=>k!==choice.seat)];
        plan.task=choice.task;
        plan.extension.reason=choice.reason;
        input=chat;
      } else if(c.work!=null) {
        check(c.strategy!=='auto','定向任务不能使用自动接话。');
        const work=structuredClone(c.work);
        bindWork(t,work,c,automated);
        prepareWake(t,work,this.running,c.editMode,c.targetRepo);
        const {key,text}=prepareWork(t,this.dir,work);
        checkPlan(t,work,key);
        // A side request during a pause consumes one of the existing turns.
        // Standalone work cannot renew a prior discussion's budget or consent.
        plan=makePlan(t,{order:[key],close:false,pauseEach:false,limit:1,perSeat:1,
          continueId:t.budget?.paused?t.budget.id:null});
        plan.work=work;
        input={author:'user',text:planText(t,work,text),kind:work.kind,to:key,private:true,work};
      } else {
        check(t.mode!=='execute','执行模式请从任务或协作请求逐次确认。');
        const question=chat?.text??(typeof c.text==='string' ? c.text.trim() : '');
        plan=makePlan(t,c);
        const resume=plan.continuing && plan.budget.paused;
        check((question || resume) && question.length<=3500,'请输入 1 到 3500 字的议题。');
        plan.scope=sharedInput(t,c);
        check(!plan.auto || plan.scope.history!=='selected','自动接话需要本轮上下文，不能只发本次输入和引用。');
        check(plan.scope.history!=='selected' || question,'仅发本次输入和引用时，请填写要发送的问题。');
        check(!plan.scope.quote || question,'引用原话时请填写问题。');
        input=question?{author:'user',text:question,kind:plan.continuing?'interjection':'question',
          quote:plan.scope.quote,quotes:plan.scope.quotes}:null;
        if(chat) input.chatIds=chat.chatIds;
      }
      if(chat) plan.budget.chat=true;
      const draft=input?{...t,posts:[...t.posts,input]}:t;
      if(plan.autoLead) {
        const roster=new Map(t.seats.map(seat=>[identity(seat),seat]));
        const choice=chooseOpening(draft,plan,key=>!!this.manager.turns.owner(roster.get(key)));
        plan.order=choice.order;
        plan.openingReason=choice.reason;
      }
      // In dynamic mode only the first turn is being authorized. The remaining
      // sequence is editable and must be previewed again after each reply.
      const approvedOrder=plan.pauseEach?plan.order.slice(0,1):plan.order;
      const seats=[...new Set(approvedOrder)].map(key=>t.seats.find(s=>identity(s)===key));
      const pins=this.pins(seats,true);
      check(!c.workspaceWrite,'独立 Codex 接续只支持只读，无法核实本次写入能力。');
      let hookNote,canMeet=false;
      const prose=plan.work?.coord && (plan.work.coord.role!=='produce' || plan.work.coord.support);
      const h=isExecution(plan.work)&&!prose?this.wire.access?.hook?.(seats[0].harness):null;
      check(c.nativeReview==null || typeof c.nativeReview==='boolean','请重新选择本次审批方式。');
      check(!c.nativeReview || isExecution(plan.work),'仅执行任务和编号派发可在圆桌审批。');
      check(c.editMode===undefined || isExecution(plan.work),'协作编辑仅用于执行任务和编号派发。');
      check(c.targetRepo===undefined || c.editMode!==undefined,'指定目标仓库前，请选择常规或严格协作编辑。');
      if(isExecution(plan.work)) {
        canMeet=!!(plan.work.kind==='task' && !plan.work.wakeId && !plan.continuing && t.seats.length>1 &&
          h?.installed && h.revision && h.guarded && !h.problem && routeFor(seats[0],pins[identity(seats[0])])!=='exec');
        if(h?.installed && h.revision && !h.problem) {
          // A unique, previewed task header also prevents matching an old
          // Antigravity invocation that happens to have identical user text.
          plan.hook={revision:h.revision,messageId:randomUUID()};
          hookNote='已配置执行提醒，收尾或交付提醒每次任务至多一条，可能保留在原会话。收尾仅核对，不自动续跑。执行中可逐次确认新指令，下一次可用钩子递交，无法撤销已开始的操作。\n'+
            (plan.work.kind==='dispatch'?'下一次执行检查时提醒交付。':'可手动提醒，剩余不足一分钟时也会尝试提醒。')+
            '\n'+notices[plan.work.kind]+(plan.work.kind==='task'?'\n'+notices.deadline:'')+
            (seats[0].harness==='agy'?'\n反重力提醒为实验功能，如无法确认回执，请回原窗口核对。':'');
        } else if(h?.problem) hookNote='本次不启用执行提醒。'+h.problem;
        if(c.nativeReview) {
          check(h?.approvalEnabled!==false,'请在「本机接入」中启用插件的按任务审批功能。');
          const route=routeFor(seats[0],pins[identity(seats[0])]);
          check(route==='queue' || route==='sidecar','独立只读接续不支持圆桌审批，请保留原窗口处理。');
          if(route==='queue') check(plan.hook && h.approval,
            '请在「本机接入」核对 Codex 插件的按任务审批功能，并在原程序核对 PermissionRequest 的加载与信任。');
          plan.nativeReview=true;
          const detail=route==='queue'?
            '通过 Codex 的 PermissionRequest 核对原会话命令。钩子未生效或无法匹配时请看原窗口。':
            '默认不切换或还原反重力窗口。仅已核实的单项命令可直接审批。文件权限等操作请在原窗口确认，点「定位原窗口」只打开对应会话。';
          hookNote=(hookNote?hookNote+'\n':'')+'仅此任务开启圆桌审批。'+detail+
            '本机显示命令与目录，可能含敏感信息。只接受你对单次操作的决定，原权限与写前限制仍生效。每张卡有效两分钟。'+
            (plan.continuing?'本席最多等十分钟，若整轮先到期则提前停止等待。':'本席等待审批最多额外计时两分钟。');
        }
        if(c.editMode!==undefined) {
          check(plan.hook && h.guarded,'请先在本机接入中登记含 PreToolUse 的新版钩子，并在原程序确认信任和加载。');
          plan.edit=planEdits(c.editMode,c.targetRepo);
          hookNote+='\n已开启协作编辑，允许本任务在授权范围内自行按路径提交，圆桌只核对。'+
            '同桌同仓库已接入的任务可查询成员声明、依赖关系、文件占用、相对路径和提交记录。请求双方可交换依赖说明和阶段成果的路径及指纹。'+
            '读文件不加锁。施工状态和依赖变化每项任务合计最多另有三条短提醒。任务命令含临时凭据，勿转发。'+
            (c.editMode==='strict'?'严格模式拒绝未识别的命令。':'常规模式允许未知脚本，间接写入可能绕过检查。')+
            '钩子无法隔离外部进程。';
        }
      }
      let skippedMeeting;
      if(c.useSaved===true && c.meeting===undefined && plan.work?.kind==='task' && !plan.work.wakeId && !plan.continuing) {
        const owner=plan.order[0],policy=policyFor(t,owner);
        if(policy) try {
          check(canMeet,'本席暂不支持短会，请核对原会话和钩子。');
          plan.invite=inviteForTask(this,plan,{seats:policy.seats,limit:policy.limit,wake:false});
          plan.invite.saved=policy.id;
        } catch(e) {skippedMeeting='未启用本桌短会。'+problem(e);}
        else if(t.consultations?.[owner]) skippedMeeting='本桌短会关系已失效，请重新设置。';
      }
      if(c.meeting!==undefined) {
        check(canMeet,'仅新派发的任务可开短会。请核对原进程、执行提醒和写前钩子。');
        plan.invite=inviteForTask(this,plan,c.meeting);
      }
      if(plan.invite) {
        hookNote+='\n短会仅限本轮，额外提醒至多一次。暂停派发、转向或停止任务将撤销未用的短会权限。\n'+notices.meeting;
      }
      const cooperationNote=plan.work && checkPlan(t,plan.work,plan.order[0],plan.invite);
      const firstId=plan.hook?.messageId??randomUUID();
      const targets=seats.map(seat=>{
        const key=identity(seat),pin=pins[key],{route,scopeStamp}=deliveryScope(seat,pin);
        if(isExecution(plan.work)) {
          this.edits.preview(seat,route,plan,t.peer,this.otherWriters(seat),this.allRunning,
            this.manager.turns.owner(seat)?.run.pending?.messageId);
          this.batches.bind(plan,t.peer);
        }
        const ticket=key===plan.order[0]?firstId:randomUUID();
        const {materials,deferred,prompt,participant}=envelope(draft,plan,plan.order.indexOf(key),ticket,route,this.wire.participantDir,pin);
        check(materials.length || key!==plan.order[0],'第一席没有新材料，请补充问题或换一席。');
        const held=this.manager.turns.owner(seat);
        const waitHint=held?'「'+titleOf(held.desk.table)+'」正使用该原会话，本桌将排队。出队前不扣次数。':undefined;
        return {key,label:name(t,key),route,scopeStamp,waitHint,cwd:seat.cwd,model:pin.model,effort:pin.effort,materials,deferred,chars:prompt.length,
          hookNote:participant?.warning || hookNote,instruction:plan.work?(plan.invite?prompt.split('\n\n')[0].replaceAll(plan.invite.token,'〔本轮凭据已隐藏〕'):
            prompt.split('\n\n')[0]):undefined};
      });
      const routes=plan.invite?[...targets,...plan.invite.targets]:targets;
      const queue=routes.some(s=>s.route==='queue');
      if (queue) this.wire.checkQueue();
      const sidecar=routes.some(s=>s.route==='sidecar');
      if (sidecar) check(this.wire.connected,this.wire.error || '反重力 Sidecar 尚未连接，请检查 App 后刷新。');
      const token=randomUUID();
      this.review={token,input,pins,queue,sidecar,plan,seats,firstId,expires:Date.now()+120000,
        announcementStamp:plan.announcement?digest(t.posts):undefined,
        budgetStamp:plan.continuing?digest(t.budget):undefined};
      const preview={token,targets,title:titleOf(t),mode:t.mode,workKind:plan.work?.kind,editMode:plan.edit?.mode,cooperationNote,
        ...(canMeet?{canMeet,meeting:plan.invite && invitationPreview(plan.invite)}:{}),
        ...(plan.invite?.saved?{savedMeeting:true}:{}),...(skippedMeeting?{skippedMeeting}:{}),
        nativeReview:plan.nativeReview,targetRepo:plan.edit?plan.writer.root:undefined,
        calls:plan.maximum??approvedOrder.length,order:[...plan.order],auto:!!plan.auto,
        ...(plan.autoLead?{autoLead:true,openingReason:plan.openingReason}:{}),
        announcement:plan.announcement,
        extension:plan.extension && structuredClone(plan.extension),
        close:plan.close,budget:structuredClone(plan.budget),continuing:plan.continuing,pauseEach:plan.pauseEach};
      if(plan.invite?.codexHost) {
        preview.hookTrustNote='注意 · 未能核实 Codex 钩子信任状态，邀请或查收可能失败。发送前请在对应工作区的 Codex CLI 中用 /hooks 核对圆桌钩子，重新加载后再预览。';
        if(this.wire.access.meetingTrust) return this.#checkMeetingTrust(this.review,preview,h);
      }
      return preview;
    }
    if (c.op==='round.send') {
      const review=this.review;
      this.review=null;
      check(review && !review.checking && review.token===c.token && Date.now()<review.expires,'请重新核对本轮共享内容。');
      if(review.plan.announcement) {
        check(c.acceptAnnouncement===true,'请明确确认这次传达决定的名单、内容与次数。');
        check(review.announcementStamp===digest(t.posts),'原桌内容已变化，请重新预览决定。');
      }
      check(!review.plan.auto || c.acceptAuto===true,'请明确确认本次自动接话的成员、共享范围和次数上限。');
      check(!review.plan.extension || c.acceptExtension===true,'请核对并明确确认本轮续聊的次数和每席上限。');
      check(!review.queue || c.acceptQueue===true,'须先确认原会话权限和队列无法撤回。');
      check(digest(this.pins(review.seats))===digest(review.pins),'原会话有新活动，请重新核对。');
      check(!review.sidecar || this.wire.connected,'反重力 Sidecar 已断开，未发起。');
      const {plan}=review;
      if(plan.continuing) check(digest(t.budget??null)===review.budgetStamp,'本轮预算已变化，请重新预览。');
      if(plan.extension) {
        const b=t.budget;
        check(b?.again && b.id===plan.budget.id && b.used===plan.offset && b.limit===plan.extension.limit &&
          b.perSeat===plan.extension.perSeat && b.again.through===t.posts.length && b.again.mode===t.mode &&
          t.posts.length===plan.extension.through,'本轮已改变，请重新预览续聊。');
      }
      check(!plan.nativeReview || c.acceptNativeReview===true,'请明确确认本任务使用圆桌审批。');
      check(!plan.invite || c.acceptMeeting===true,'请单独确认本次任务可邀请的成员、共享范围和次数。');
      if(plan.work) {
        check(c.acceptWork===true,'请逐次确认本次定向操作和接收方。');
        this.checkWork(review);
      }
      startBudget(plan);
      if(plan.auto) plan.participants=new Set(plan.order);
      this.start(null,review);
      return this.status();
    }
    throw new CommandError('INVALID','未知的原会话操作。');
  }
  beginCoordinated(review) {
    check(this.review===review && this.coordinator.running() && review.plan.work.coord,'自主协调已失效。');
    this.checkWork(review);
    startBudget(review.plan);
    this.start(null,review);
  }
  otherWriters(seat) {
    if(!this.manager.turns.owner(seat)) return this.unresolved;
    // The predecessor on this exact lane cannot overlap the new operation.
    // At actual dispatch the full ledger is checked again, without exclusions.
    const others=new Map(this.unresolved);
    others.delete(seatLock(seat));
    return others;
  }
  checkWork(review,dispatch=false) {
    const {plan,seats:[seat]}=review,t=this.table;
    if(plan.invite) verifyInvitation(this,plan.invite);
    if(plan.nativeReview && !plan.hook)
      check(this.wire.access.hook(seat.harness)?.approvalEnabled!==false,'圆桌审批配置已变化，请重新预览。');
    if(plan.hook) {
      const h=this.wire.access.hook(seat.harness);
      check(h?.installed && !h.problem && h.revision===plan.hook.revision && (!(plan.edit || plan.invite) || h.guarded) &&
        (!plan.nativeReview || routeFor(seat,review.pins[plan.order[0]])!=='queue' || h.approval),'执行提醒配置已变化，请重新预览。');
    }
    prepareWake(t,plan.work,this.running,plan.edit?.mode,plan.writer?.root);
    const {key,text}=prepareWork(t,this.dir,plan.work);
    checkPlan(t,plan.work,key,plan.invite);
    check(key===plan.order[0] && planText(t,plan.work,text)===review.input.text,'任务或交付版本已变化，请重新预览。');
    if(plan.work.coord)this.coordinator.verify(plan.work,review);
    if(isExecution(plan.work)) {
      const occupied=!dispatch && this.manager.turns.sharedPin(this,seat);
      review.finalPin=occupied || this.wire.pin(seat);
      check(digest(review.finalPin)===digest(review.pins[key]),'原会话有新活动，请重新预览。');
      this.edits.preview(seat,routeFor(seat,review.finalPin),plan,t.peer,dispatch?this.unresolved:this.otherWriters(seat),this.allRunning,
        dispatch?undefined:this.manager.turns.owner(seat)?.run.pending?.messageId);
      this.batches.bind(plan,t.peer);
    }
  }
  async #checkMeetingTrust(review,preview,hook) {
    review.checking=true;
    let result;
    try {
      result=await this.wire.access.meetingTrust(this.wire.exe,review.seats[0].cwd,hook,!!review.plan.nativeReview);
    } catch { /* Keep the explicit unknown-status warning. */ }
    check(!this.closed && this.review===review && Date.now()<review.expires,'短会预览已失效，请重新核对。');
    if(result?.status==='blocked') {
      this.review=null;
      throw new CommandError('HOOK_TRUST','Codex 圆桌钩子未信任、已变更或已停用（'+result.blocked.join('、')+
        '）。本次短会任务未发送。请在对应工作区的 Codex CLI 输入 /hooks，核对并信任日用安装目录下的 task-hook.mjs，重新加载原会话后再预览。');
    }
    if(result?.status==='trusted') preview.hookTrustNote='Codex 当前工作区的短会钩子已启用并受信任。若最近变更过钩子，请确认原会话已重新加载。';
    review.checking=false;
    return preview;
  }
  #resolveCard(t,c) {
    check(!this.closed,'圆桌已关闭。');
    const next=answerCard(t,c);
    const hold=this.#cardResume;
    if(c.advance===true) {
      check(c.action==='submit' && t.card.kind==='ask' && hold?.id===t.card.id &&
        hold.plan.budget.id===next.budget.id && hold.plan.offset===next.budget.used &&
        next.budget.paused && roundOpen(next.budget),'本次续议已失效，请仅记录回答并重新预览。');
      check(digest(this.pins(hold.seats))===digest(hold.pins),'原会话有新活动，请仅记录回答并重新预览。');
      if(hold.queue) this.wire.checkQueue();
      check(!hold.sidecar || this.wire.connected,'反重力 Sidecar 已断开，未发起。');
      hold.plan.budget=next.budget;
    }
    this.write(next);
    this.table=next;
    this.review=this.phase=this.#cardResume=null;
    if(c.advance===true) this.start(null,hold);
    else {
      this.manager.desks.delete(t.peer);
      this.notify();
    }
    return this.status();
  }
  #holdCard(t,review,step,total,who,item,nextPin) {
    const {plan}=review,card=t.card,b=t.budget;
    // Keep only the unspent slice of the original grant, and only in this
    // live window. Recovery, manual turns and decisions need a new preview.
    if(card.kind!=='ask' || !b.paused || !roundOpen(b) || step+1>=total ||
      plan.pauseEach || this.pauseRequested || plan.scope.history==='selected') return;
    const order=plan.auto?[...plan.participants].filter(k=>k!==who && (b.counts[k]??0)<b.perSeat):
      plan.order.slice(step+1);
    if(!order.length) return;
    const maximum=total-step-1;
    const participants=plan.auto?[...order]:[...new Set(order)];
    if(plan.auto && maximum>1 && b.counts[who]<b.perSeat) participants.push(who);
    const seats=participants.map(key=>review.seats.find(s=>identity(s)===key));
    const pins=Object.fromEntries(participants.map(key=>[key,review.pins[key]]));
    if(participants.includes(who)) {
      const pin=nextPin;
      if(item.harness==='codex') check(codexScope(pin)===codexScope(pins[who]),'Codex 状态已变化，请重新预览。');
      pins[who]=pin;
    }
    this.#cardResume={id:card.id,seats,pins,queue:review.queue,sidecar:review.sidecar,
      plan:{...plan,order,maximum,offset:b.used,resuming:true,continuing:true,task:undefined,
        originalExtension:plan.originalExtension??(plan.extension?{offset:plan.offset,maximum:plan.maximum}:undefined),
        participants:new Set(participants),cardRoster:plan.cardRoster??plan.participants},
      preview:{calls:maximum,names:participants.map(key=>name(t,key)),queue:review.queue}};
  }
  canSpeak(s,own) {
    const held=this.manager.turns.owner(s);
    return !s.problem && (held && held.run!==own?held.desk!==this && !held.run.recover && identity(held.item)===identity(s):
      !this.unresolved.has(seatLock(s)) && !this.wire.blocked(s)) &&
      (s.harness!=='agy' || this.wire.connected);
  }
  observe(t) {
    const b=t.budget;
    const blocked=!b?'发起一轮讨论后，暂停时可查看下一席建议。':
      t.mode==='execute'?'执行任务沿用原审批流程。':
      this.busy || t.pending || t.executions?.length?'本桌正在运行或有待核对回执。':
      this.readOnly?'本桌正在只读回看。':
      t.card?'请先处理本桌问题。':
      !roundOpen(b)?'已到整轮时限。':
      b.ended || !b.paused || b.used>=b.limit?'本轮已停止或结束，没有暂停中的发言安排。':
      b.history==='selected'?'当前只发本次输入和引用，请先手动指定问题和材料。':null;
    return this.#observer.describe(t,s=>this.canSpeak(s),blocked);
  }
  scope(item,pin) {return deliveryScope(item,pin);}
  watchNative(s) {
    // A private window hasn't given us a trusted pre-turn permission snapshot.
    // Wait locally for idle, but do not store a prompt or infer permission.
    const table=this.table,label=name(table,identity(s)),until=Date.now()+turnWaitMs;
    this.stopWatching();
    this.phase=label+' 的原窗口忙碌，正在等待空闲。未发送、未扣次。';
    const checkIdle=()=>{
      if(this.closed || this.table!==table || this.busy) return;
      try {
        if(Date.now()>=until) this.phase=label+' 等待空闲超时，未发送。请重新核对。';
        else if(!this.manager.turns.owner(s) && this.wire.probe(s).busy) {
          this.watch=setTimeout(checkIdle,2000);
          this.watch.unref();
          return;
        } else this.phase=label+' 原窗口状态已变化，请重新核对后发送。没有自动投递。';
      } catch(e) {this.phase=label+' · '+problem(e)+' 未自动投递。';}
      this.watch=null;
      this.notify();
    };
    this.watch=setTimeout(checkIdle,2000);
    this.watch.unref();
  }
  pins(seats=this.table.seats,watch=false) {
    const {peer}=this.table;
    return Object.fromEntries(seats.map(s=>{
      check(![...this.running.values()].some(run=>run.seat===seatLock(s)),'该席正在执行、排队或收尾，请稍后重新核对。');
      const shared=this.manager.turns.sharedPin(this,s);
      if(shared) return [identity(s),shared];
      const owner=this.unresolved.get(seatLock(s));
      check(!owner,owner?.peer===peer?'该席正在执行或有待核对回执。':'该原会话在另一张桌有待核对的发言。');
      check(!this.wire.blocked(s),'反重力还有未核对的投递，请回到原桌。');
      try {
        if(watch && this.wire.probe) {
          const state=this.wire.probe(s);
          if(state.busy) {
            this.watchNative(s);
            throw new CommandError('SESSION','原窗口正忙，等待空闲后请重新核对。未发送、未扣次。');
          }
          return [identity(s),state.pin];
        }
        return [identity(s),this.wire.pin(s)];
      }
      catch(e) { throw new CommandError('SESSION',name(this.table,identity(s))+' · '+sessionProblem(e)); }
    }));
  }
  clearPending(ticket) {
    const t=this.table;
    const owner=this.unresolved.get(seatLock(ticket.item));
    check(owner?.peer===t.peer && owner.ticket.messageId===ticket.messageId,'原会话回执归属已变化，请停止操作。');
    if(t.pending===ticket) t.pending=null;
    else {
      const index=t.executions?.indexOf(ticket)??-1;
      check(index>=0,'找不到对应的投递记录。');
      t.executions.splice(index,1);
      if(!t.executions.length) delete t.executions;
    }
    this.unresolved.delete(seatLock(ticket.item));
  }
  start(ticket,review) {
    this.stopWatching();
    const ctrl=new AbortController();
    const side=!!(ticket?.sideChat || review?.batchId);
    const parallel=side || isExecution(ticket?.work??review?.plan.work);
    const id=ticket?.messageId??review?.firstId??review?.plan.hook?.messageId??randomUUID();
    const run={controller:ctrl,parallel,side,id,pending:ticket,review,recover:!!ticket,seat:seatLock(ticket?.item??review.seats[0]),
      phase:ticket?'只核对上轮，不会重发':'正在准备第一轮'};
    if(review?.plan.budget.chat && this.table.mode==='chat' && !review.plan.work && !review.plan.announcement) run.chat={};
    if(parallel) this.running.set(id,run);
    else this.serial=run;
    this.manager.desks.set(this.table.peer,this);
    this.canPause=false;
    this.pauseRequested=false;
    this.phase=null;
    this.drive(run,review).finally(()=>{
      run.clock?.close();
      if(parallel) this.running.delete(id);
      else this.serial=null;
      if(!this.closed)this.coordinator.settled(run);
      if(!this.busy && !this.#cardResume && !this.coordinator.running()) this.manager.desks.delete(this.table.peer);
      if (!this.closed) {
        this.pauseRequested=false;
        if(run.chat?.next) this.table.note+=' '+run.chat.next.chatIds.length+' 条补充未送达，仍保留在本地。';
        try {this.save();}
        catch(e) {
          this.phase=sessionProblem(e)+' 状态未能保存，请先核对原桌。';
          this.notify();
        }
      }
    });
  }
  clearWaiting(run) {
    if(!run.waiting) return;
    const t=this.table;
    t.queuedTurns=t.queuedTurns?.filter(id=>id!==run.waiting.id);
    if(!t.queuedTurns?.length) delete t.queuedTurns;
    delete run.waiting;
  }
  cancelPreparation(run,plan,reason='已暂停派发。任务在接入准备期间取消，未投递、未扣次。') {
    // Called only before entering wire.send. Once the adapter has control
    // even an apparent failure needs the ordinary receipt workflow.
    const t=this.table,ticket=run.pending,work=ticket.work;
    if(work.kind==='dispatch') {
      const entry=t.requests.find(r=>r.id===work.requestId);
      if(entry?.used>0) entry.used--;
    }
    if(work.wakeId) {
      const [id,stage]=work.wakeId.split('/'),field=stage==='request'?'to':'from';
      const d=t.dependencies?.find(x=>x.id===id);
      if(d?.woken?.[stage] && d[field]===ticket.inputNumber) {
        d[field]=d.woken[stage];
        delete d.woken[stage];
      }
    }
    const b=t.budget,key=identity(ticket.item);
    if(plan.continuing && b?.id===plan.budget.id && b.counts[key]>0) {
      b.used--;
      if(--b.counts[key]===0) delete b.counts[key];
      if(b.ended) {
        delete b.ended;
        b.paused={...run.pausedBefore,order:[]};
      }
    }
    const input=t.posts[ticket.inputNumber-1];
    input.withdrawn=true;
    refund(t,ticket.messageId);
    t.note=input.executionNote=reason;
    this.clearPending(ticket);
    run.pending=null;
    this.save();
  }
  checkQueued(run,review,step,who,stamp) {
    const t=this.table,{plan}=review;
    check(this.manager.desks.get(t.peer)===this && !this.closed && !t.card &&
      t.seats.some(s=>identity(s)===who) && plan.order[step]===who && t.mode===stamp.mode &&
      t.title===stamp.title && digest(t.seats.map(identity))===stamp.roster &&
      this.db.prepare('SELECT data FROM session_tables WHERE peer=?').get(t.peer)?.data===JSON.stringify(t),
      '原桌、席位或投递范围已变化，请重新核对。');
    check(step!==0 || !review.expires || Date.now()<review.expires,'排队预览已过期，请重新核对。');
    check(roundOpen(plan.budget) && plan.budget.used===plan.offset+step,'原轮时限或次数已变化，请重新核对。');
    if(!run.parallel || plan.continuing)
      check(t.posts.length===stamp.posts && digest(t.budget??null)===stamp.budget,'本轮问题或预算已变化，请重新核对。');
    check(!this.unresolved.has(run.seat) && !this.wire.blocked(run.claim.item),'原会话还有待核对回执。');
    const seat=run.claim.item;
    const matches=this.manager.sessions().items.filter(s=>identity(s)===who);
    check(matches.length===1 && !matches[0].problem && matches[0].file===seat.file,
      '排队期间原会话、分段或工作区已变化，请重新预览。');
    if(review.queue) this.wire.checkQueue();
    check(!review.sidecar || this.wire.connected,'反重力 Sidecar 已断开。');
    if(plan.work) this.checkWork(review,true);
  }
  async drive(run,review) {
    const t=this.table,plan=review?.plan;
    const signal=run.controller.signal,recover=!!run.pending;
    const total=recover?run.pending.step+1:plan.maximum??plan.order.length;
    try {
      for (let step=recover?run.pending.step:0;step<total;step++) {
        signal.throwIfAborted();
        // Fixed turns share a run, but each gets a fresh wait capped by the
        // original round deadline. Receipt checks have their own wait only.
        run.clock?.close();
        const until=Math.min(Date.now()+turnWaitMs,plan?.budget.deadline??Infinity);
        const item=recover?run.pending.item:review.seats.find(s=>identity(s)===plan.order[step]);
        const who=identity(item), speaker=name(t,who);
        if(!recover && plan.meeting) review.meeting.verify(who);
        const messageId=recover?run.pending.messageId:step===0?run.id:randomUUID();
        run.seat=seatLock(item);
        const wait=this.manager.turns.acquire(this,run,item,recover?run.pending.pin:review.pins[who],
          messageId,run.side?'chat':plan?.work?.kind??'discussion',step===0?review?.input?.chatIds:run.chat?.next?.chatIds);
        if(wait) {
          const stamp={title:t.title,mode:t.mode,roster:digest(t.seats.map(identity)),
            posts:t.posts.length,budget:digest(t.budget??null)};
          const end=Math.min(until,step===0?review.expires??Infinity:Infinity);
          run.clock=taskTimer(run,end,false);
          try {
            await wait;
            signal.throwIfAborted();
            check(Date.now()<end,'排队已超时，请重新核对。');
            this.checkQueued(run,review,step,who,stamp);
          } finally { run.clock.close(); }
        }
        run.clock=taskTimer(run,Math.min(Date.now()+turnWaitMs,plan?.budget.deadline??Infinity),
          run.parallel && !!plan?.nativeReview && !plan.continuing);
        this.canPause=!recover && !plan.meeting && !plan.pauseEach && step+1<total;
        const prefix=recover?'核对回执　':run.parallel?'':plan.meeting?'短会 '+(step+1)+'/'+total+'　':plan.announcement?
          '传达决定 #'+plan.announcement.number+'　已回应 '+step+'/'+total+' 席　':turnLabel(plan,step)+'　';
        if (!recover) {
          check(!t.dispatchPaused,'本桌已暂停派发。');
          check(!this.unresolved.has(run.seat) && !this.wire.blocked(item),'该原会话还有待核对回执。');
          if(plan.auto) check(plan.participants.has(who) && this.canSpeak(item,run) && roundOpen(plan.budget),
            '自动接话的席位或整轮时限已变化，请重新核对。');
          const pin=run.parallel && !run.side?review.finalPin:this.wire.pin(item);
          check(digest(pin)===digest(review.pins[who]),speaker+' 原会话有新活动，已停止后续转发。');
          const route=routeFor(item,pin);
          const side=run.side?sideEnvelope(t,review,messageId):null;
          const incoming=step===0?review.input:run.chat?.next;
          const input=side?side.input:incoming?{...incoming,mode:t.mode,time:Date.now()}:null;
          if(wait && input) input.queueId=messageId;
          if(run.parallel && !side) input.messageId=messageId;
          const draft=input?{...t,posts:[...t.posts,input]}:t;
          const {prompt,materials,kind,participant}=side?{prompt:side.prompt,materials:[{number:side.number}],kind:'chat'}:
            envelope(draft,plan,step,messageId,route,this.wire.participantDir,pin);
          if(plan.work)checkPlan(t,plan.work,who,plan.invite);
          if(plan.meeting)chargeMeeting(review.meeting.billing,who,messageId);
          check(!plan.auto || materials.length,'没有经确认的新材料，停止自动接话。');
          charge(plan.budget,who);
          this.clearWaiting(run);
          delete t.queueStopped;
          // The final pin and envelope checks can still reject the send.
          // Commit the user input and charge the request only with its ticket.
          if(side) side.post.deliveries[who]=messageId;
          else if(step===0) {
            if(plan.work) {
              reserveWork(t,this.dir,plan.work,plan.edit?plan.writer:undefined);
              debit(t,plan.work,who,t.posts.length+1,messageId);
              if(plan.continuing) t.budget=plan.budget;
            } else {
              t.budget=plan.budget;
              if(!plan.announcement && !plan.meeting) {
                t.budget.history=plan.scope.history;
                if(plan.scope.recent) t.budget.recent=plan.scope.recent;
                else delete t.budget.recent;
              }
              delete t.budget.paused;
              delete t.budget.again;
            }
          }
          if(input) t.posts.push(input);
          if(step>0 && input) delete run.chat.next;
          if(plan.work && plan.continuing) {
            const b=plan.budget;
            if(plan.hook) run.pausedBefore=b.paused;
            if(b.used===b.limit || t.seats.every(s=>(b.counts[identity(s)]??0)>=b.perSeat)) {
              delete b.paused;
              b.ended=true;
            } else if(b.paused) {
              if((b.counts[b.paused.suggested]??0)>=b.perSeat) delete b.paused.suggested;
              const counts={...b.counts};
              if(b.paused.order.length>b.limit-b.used || b.paused.order.some(k=>{
                counts[k]=(counts[k]??0)+1;
                return counts[k]>b.perSeat;
              })) b.paused.order=[];
            }
          }
          run.pending={peer:t.peer,item,pin,prompt,step,messageId,route,kind,participant,mode:t.mode,writer:plan.writer,
            editMode:plan.edit?.mode,shortGrant:plan.invite?true:undefined,
            inputNumber:side?side.number:input?t.posts.length:null,
            sideChat:side?true:undefined,batchId:review.batchId,
            work:plan.work,included:materials.map(m=>m.number)};
          if(run.parallel) (t.executions??=[]).push(run.pending);
          else t.pending=run.pending;
          this.unresolved.set(seatLock(item),{peer:t.peer,ticket:run.pending});
          if(!run.parallel) t.note='上次中断，先核对 '+speaker+' 的回执。';
          run.phase=prefix+'等待 '+speaker+' 回复';
          this.save();
          // A preview or a rejected final pin must never advance this baseline.
          if(step===0 && !plan.work) this.#rememberScopes(review.seats,review.pins);
        }
        const pending=run.pending;
        let verifiedReply;
        const collect=(reply,issue)=>{
          if(pending.work) {
            syncDirectives(this,run,reply);
            reply=stripDirectiveReceipt(run,reply);
          }
          const replyTo=pending.work?pending.inputNumber??pending.included[0]:pending.included?.at(-1)??t.posts.length;
          // Keep the local tool diagnosis separate from the speaker's text.
          // Only fixed messages can enter a private execution report.
          const commandNotice=pending.item.harness==='agy' && isExecution(pending.work) ?
            issue==='sandboxStartFailed'?'有命令未启动。反重力准备沙箱时被拒绝访问。':
            issue==='unverified'?'有一条命令的启动结果未核实，请查看反重力原窗口。':null:null;
          t.posts.push({author:who,text:reply,kind:pending.kind,time:Date.now(),replyTo,
            ...(commandNotice?{commandNotice}:{}),
            ...(run.side?{channel:'chat',batchId:pending.batchId,messageId:pending.messageId}:{}),
            private:pending.work?true:undefined,to:t.posts[replyTo-1]?.author});
          let note='';
          if(pending.work && pending.work.kind!=='help') note=recordWork(t,this.dir,pending.work,'answered',who,reply);
          if(pending.editMode) note+=this.edits.finish(pending);
          if(pending.work?.coord)this.coordinator.receive(pending,reply,commandNotice,note,recover);
          if(run.side) recordReceipt(t,who,pending,true);
          else if(!pending.work) {
            const source=t.posts[pending.inputNumber-1];
            if(source?.chatIds) source.chatDelivered=true;
            if(pending.kind!=='meetingReply') this.#observer.remember(t,pending);
            recordReceipt(t,who,pending,true);
            if(t.rosterChanged) delete t.rosterChanged[who];
            if(pending.mode) t.seenModes[who]=pending.mode;
          }
          this.clearPending(pending);
          run.pending=null;
          t.note='已收录 '+speaker+' 的答复，未继续转发。'+note;
          if(run.hooks) t.note+=' '+run.hooks.status(true);
          if(run.parallel && !run.side) t.posts[replyTo-1].executionNote=t.note;
          if(!pending.work && !run.side && !['decisionReply','meetingReply'].includes(pending.kind)) pauseForCard(t,plan,step);
          this.write(t);
        };
        const deliver=(reply,issue)=>{
          signal.throwIfAborted();
          check(!this.closed && run.pending===pending && typeof reply==='string' && reply.trim(),'答复已失效。');
          run.reviews?.close();
          // Other parallel callbacks hold the original ticket objects. Restore
          // those identities if the synchronous receipt write cannot commit.
          const before=structuredClone(t);
          if(t.pending) before.pending=t.pending;
          if(t.executions) before.executions=t.executions.slice();
          try {collect(reply,issue);}
          catch(e) {
            for(const key of Object.keys(t)) delete t[key];
            Object.assign(t,before);
            run.pending=pending;
            run.receiptFailed=true;
            this.unresolved.set(run.seat,{peer:t.peer,ticket:pending});
            throw e;
          }
          verifiedReply=reply;
          this.notify();
          if(pending.work?.kind==='help') t.note+=recordWork(t,this.dir,pending.work,'answered',who,reply);
        };
        if (recover) {
          await this.wire.recover(pending,signal,deliver);
          check(!run.pending,'还没有能确认的回复。');
          if(pending.kind==='meetingReply') {
            // Without a return turn, the final guest completes the meeting.
            // Recovery can record that reply but cannot revive the original task.
            const m=t.meeting;
            const guestOnly=m && !m.help && m.source && m.limit===t.seats.length-1 && who!==m.owner;
            const done=m && pending.step+1===m.limit && (who===m.owner || guestOnly);
            const note=done && guestOnly?' 短会意见已收齐，未回传给原任务。':' 未恢复短会授权或追加调用。';
            finishMeeting(this,done?'answered':'dismissed',t.note+note,true);
          }
          return;
        }
        const progress=(stage,receipt)=>{
          if (!signal.aborted && run.pending===pending) {
            run.phase=prefix+speaker+' · '+stage;
            if (pending.route==='queue' && receipt) {
              if (receipt.queueId) pending.queueId=receipt.queueId;
              if (receipt.turn) pending.turn=receipt.turn;
              if(run.parallel) pending.warning=stage+' 上次中断，请核对原会话。';
              else t.note=stage+' 上次中断，请核对原会话。';
              this.save();
            } else this.notify();
          }
        };
        if(plan.nativeReview) run.reviews=new RoundApprovals(pending,speaker,plan.edit??plan.invite,run.clock,signal,()=>{
          if(!this.closed) this.notify();
        },(command,cwd)=>{
          check(run.hooks?.steerStatus!=='pending' && !run.hooks?.steerUncertain,'本席转向尚未确认送达。');
          // The desktop card can outlive the editor's ownership of a file.
          // A card decision never renews or overrides the write permission.
          if(!plan.edit || item.harness!=='agy') return;
          const hooks=run.hooks;
          check(hooks?.active && !hooks.problem && hooks.edit,'协作编辑已失效。');
          const op=inspectEdit('agy',{cwd,toolCall:{name:'run_command',args:{CommandLine:command}}});
          if(op && op.op!=='read') hooks.edit.guard({...op,cwd});
        });
        if(plan.hook) {
          const edit=plan.edit?bindBoard(this.edits.bind(pending,plan.edit,speaker),t,pending,
            this.running,this.edits,()=>this.save(),plan.edit):undefined;
          run.hooks=new TaskNotices(this.dir,pending,run.clock.until,signal,verifyHook,()=>{
            if(this.closed) return;
            try {
              if(syncDirectives(this,run)) this.write(t);
            } catch(e) {this.phase='指令状态未能保存，请核对原会话。'+sessionProblem(e);}
            this.notify();
          },edit,item.harness==='codex'?run.reviews?.channel:undefined);
          if(plan.invite) run.hooks.meeting=run.invitation=new TaskMeeting(this,run,plan.invite);
          run.preparing=true;
          try {await run.hooks.start();}
          finally {run.preparing=false;}
          if(this.closed) return;
          if(run.cancelBeforeSend) return this.cancelPreparation(run,plan);
          signal.throwIfAborted();
          check(!plan.edit || run.hooks.active,'协作编辑无法登记，未发送任务。');
          check(!plan.invite || run.hooks.active,'短会命令无法登记，未发送任务。');
          check(!plan.nativeReview || item.harness!=='codex' || run.hooks.active,'圆桌审批无法登记，未发送任务。');
          this.notify();
        }
        const billing=review.meeting?.billing;
        const ready=plan.work?.coopId||billing?()=>verifyReserved(this,plan.work,billing,messageId):null;
        ready?.();
        run.enteredWire=true;
        if(ready && item.harness==='agy')
          await this.wire.send(pending,signal,progress,deliver,run.reviews?.channel,ready);
        else if(run.reviews && item.harness==='agy')
          await this.wire.send(pending,signal,progress,deliver,run.reviews.channel);
        else await this.wire.send(pending,signal,progress,deliver);
        check(!run.pending,'未确认收件。');
        signal.throwIfAborted();
        const again=!run.side && !plan.work && !plan.pauseEach && !this.pauseRequested &&
          (plan.auto?step+2<total && t.budget.counts[who]<t.budget.perSeat:plan.order.includes(who,step+1));
        const reuse=plan.work?.coord && this.coordinator.running();
        const nextPin=this.manager.turns.advance(this,pending,verifiedReply,again || reuse || run.invitation?.shouldSeal);
        if(reuse) {
          this.coordinator.grant.pins[who]=nextPin;
          run.sealed=true;
        }
        this.manager.turns.release(run,nextPin);
        if(run.invitation) {
          run.invitation.finishOrigin(true,nextPin);
          run.originFinished=true;
        }
        if(plan.work || run.side) return;
        signal.throwIfAborted();
        if(plan.meeting) {
          const host=review.meeting.host;
          if(host && step+1===total-Number(host.grant.wake)) {
            if(!await host.ready(t,run)) break;
          }
          continue;
        }
        if(plan.announcement) {
          if(this.pauseRequested && step+1<total) {
            t.note='决定 #'+plan.announcement.number+' 已暂停，已回应 '+(step+1)+'/'+total+' 席。可从决定原文预览剩余名单。';
            return;
          }
          continue;
        }
        if(t.card) {
          if(!run.chat?.next) this.#holdCard(t,review,step,total,who,item,nextPin);
          return;
        }
        const more=t.budget.used<t.budget.limit && roundOpen(t.budget) &&
          t.seats.some(s=>(t.budget.counts[identity(s)]??0)<t.budget.perSeat);
        const suggested=plan.pauseEach || plan.auto?suggestedSeat(t):undefined;
        let choice=more && pending.kind!=='closing' &&
          this.#observer.predict(t,s=>this.canSpeak(s),plan,suggested);
        // A verified, already-authorized addition supersedes an early stop
        // inferred from the previous exchange. Stay within this approval.
        if(plan.auto && step+1<total && run.chat?.next && choice?.stop && !this.pauseRequested)
          choice=this.#observer.resume(t,s=>this.canSpeak(s),
            {...plan,order:[...plan.participants],maximum:total-step-1});
        if (plan.pauseEach || (this.pauseRequested && step+1<total)) {
          if(!more || pending.kind==='closing') break;
          // A paused sequence is a suggestion only. Never retain consent or pins.
          if(plan.auto) {
            const order=[...plan.participants].filter(k=>(t.budget.counts[k]??0)<t.budget.perSeat);
            order.sort((a,b)=>Number(b===choice?.seat)-Number(a===choice?.seat) || Number(a===who)-Number(b===who));
            t.budget.paused={order,close:false,pauseEach:false,auto:true};
            t.note='已暂停自动接话。插话或继续前请重新预览确认。';
            if(plan.extension) t.note+=' '+extensionUsage(plan,t.budget.used)+'。';
            return;
          }
          t.budget.paused={order:plan.order.slice(step+1),close:plan.close,pauseEach:plan.pauseEach};
          if(suggested) t.budget.paused.suggested=suggested;
          t.note='已收录 '+speaker+' 的答复，尚未转发。'+(suggested?
            speaker+' 建议由 '+name(t,suggested)+' 接话。':'可以点名、插话、调整顺序或结束本轮。');
          return;
        }
        if(plan.auto && step+1<total) {
          if(!more || !choice || choice.stop) {
            autoStopped(t,plan,choice?.stop || (roundOpen(t.budget)?'没有剩余发言名额。':'已到整轮时限。'));
            return;
          }
          check(plan.participants.has(choice.seat) && choice.seat!==who,'下一席不在本次可接话范围内。');
          plan.order[step+1]=choice.seat;
          plan.task=choice.task;
        }
        if (again) {
          const next=nextPin;
          if (item.harness==='codex') check(codexScope(next)===codexScope(review.pins[who]),
            'Codex 原进程、模型、档位或权限已变化，请重新预览。');
          review.pins[who]=next;
        }
      }
      if(plan.meeting) {
        signal.throwIfAborted();
        const returned=plan.order[t.budget.used-1]===plan.meeting.owner;
        finishMeeting(this,'answered','短会结束，共使用 '+t.budget.used+'/'+total+' 次。'+
          (returned?'已核实收件席的回传答复。':'意见已收齐，未追加唤醒。'));
      } else if(plan.announcement) {
        t.note='决定 #'+plan.announcement.number+' 已传达，本次 '+total+'/'+total+' 席已回应。请查看各席意见。';
      } else if(plan.auto) {
        const reason=!roundOpen(t.budget)?'已到整轮时限。':t.budget.used>=t.budget.limit?'已到本轮次数上限。':
          plan.extension?'已到本次确认的续聊次数。':'已到参与成员的单席上限。';
        const last=t.posts.at(-1);
        autoStopped(t,plan,reason+(t.budget.counts[last.author]===1?'最后一席首次发言，尚无人回应。':''));
      } else t.note=t.budget.used+'/'+(plan.offset+total)+'　讨论结束。可以追问，每席只补收尚未读到的发言。';
    } catch(e) {
      if (this.closed) return;
      run.failure=signal.aborted?'等待已中断，请核对在途回执。':sessionProblem(e);
      if(!recover && (!run.enteredWire || e.code==='PLAN_STOP') && run.pending?.work?.coopId) {
        if(run.pending.work.kind==='help')recordWork(t,this.dir,run.pending.work,'dismissed');
        return this.cancelPreparation(run,plan,e.code==='PLAN_STOP'?e.message:'准备失败，未投递、未扣次。'+sessionProblem(e));
      }
      quotaPause(this,run.pending?.work,e,review?.meeting?.billing);
      const original=run.parallel && !run.side && run.pending?t.posts[run.pending.inputNumber-1]:null;
      const failed=run.pending?.work;
      const warning=failed?recordWork(t,this.dir,failed,'uncertain'):'';
      if (!run.receiptFailed && run.pending?.item.harness==='agy' && !this.wire.blocked(run.pending.item)) {
        this.clearPending(run.pending);
        run.pending=null;
      }
      if(run.waiting) {
        const why=run.cancelledByUser?'已取消排队。':signal.aborted?'排队已超时，请重新核对。':sessionProblem(e);
        t.note=why+' 本次排队未投递、未扣次。';
        if(!run.cancelledByUser) t.queueStopped=t.note;
        this.phase=t.note;
      } else t.note=(signal.aborted?'已停止等待。原窗口可能仍在运行。':sessionProblem(e))+
        (run.pending?.route==='queue'?' 已排队消息无法撤回。':'')+
        (run.pending?' 请核对原会话，未重发。':' 后续转发已停止。')+warning;
      if(run.hooks?.steerStatus || run.hooks?.steerUncertain) t.note+=' '+run.hooks.status(true);
      if(plan?.extension && t.budget.used>plan.offset) t.note+=' '+extensionUsage(plan,t.budget.used)+'。';
      if(run.parallel && run.pending) run.pending.warning=t.note;
      if(original) original.executionNote=t.note;
      if(plan?.meeting) {
        review.meeting.host?.cancel();
        try {finishMeeting(this,'uncertain',t.note+' 短会已停止，不再追加调用。');}
        catch {t.note+=' 短会状态未能保存，请先核对回执。';}
      }
    } finally {
      // A failed adapter may still hold the callbacks. Its ticket may now be
      // in recovery, or have been dismissed. Never let those callbacks win.
      run.reviews?.close();
      if(run.invitation && !run.originFinished) run.invitation.finishOrigin(false);
      run.pending=null;
      if(!this.closed && run.parallel && !run.side) syncDirectives(this,run);
      if(!this.closed) run.hooks?.edit?.leaving?.();
      run.hooks?.close();
      run.hooks=null;
      this.clearWaiting(run);
      this.manager.turns.release(run);
    }
  }
  close() {
    this.closed=true;
    this.coordinator.discard();
    this.stopWatching();
    this.#seatScopes.clear();
    for(const run of this.runs) {
      run.clock?.close();
      run.controller.abort();
    }
  }
}
