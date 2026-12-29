// Plan approval and permission to run are distinct. A manual plan alone
// never grants dispatch, internal review or permission to forward reports.
import {randomUUID} from 'node:crypto';
import {check,quotaCode} from './errors.mjs';
import {identity,digest} from './session-wire.mjs';
import {planRows} from './round-division.mjs';
import {currentCall as latest,currentCard,invalidate,logChange as event,latestFeedback,
  supersede,settleOutcome,reviewNeeded,safeField,produceCard,versionFor,outcomeDiff,outcomeView,archivedPlan} from './round-outcomes.mjs';

const changed='协作计划、成员或验收状态已变，请重新打开计划核对。';
const now=()=>Date.now();
const binding=t=>digest(t.seats.map(identity).sort());
const integer=(n,lo,hi)=>Number.isSafeInteger(n)&&n>=lo&&n<=hi;
const idOk=n=>integer(n,1,999);
const seat=(p,key)=>p.spec.members.find(m=>m.key===key);
const spent=(p,key)=>p.calls.filter(c=>c.to===key).length;
const draftOf=t=>t.coop?.revision??0;
function field(s,n,label) {
  check(typeof s==='string' && !!s.trim() && s.length<=n && !/[\0\u202a-\u202e\u2066-\u2069]/u.test(s),
    label+'需填写 1 至 '+n+' 个字符。');
  return s.trim();
}

export function normalize(t,v,approve) {
  check(v && Array.isArray(v.members) && v.members.length===t.seats.length && Array.isArray(v.steps) &&
    v.steps.length<=40 && (!approve || v.steps.length),'请核对成员，批准前至少添加一项任务，至多 40 项。');
  check(integer(v.total,1,999) && integer(v.minutes,0,10080),'总次数应为 1 至 999，时限为 0 至 10080 分钟，0 表示不限时。');
  const keys=new Set(t.seats.map(identity));
  const members=v.members.map(m=>{
    check(m && keys.delete(m.key) && integer(m.cap,0,999) && ['节省','正常','优先'].includes(m.bias),
      '请核对每席上限与分工倾向，0 次表示不参与。');
    check(m.cap===0 || !t.seats.find(s=>identity(s)===m.key).problem,'参与席缺席，请重新核对。');
    return {key:m.key,cap:m.cap,bias:m.bias};
  });
  const has=k=>members.some(m=>m.cap>0&&m.key===k);
  check(has(v.leader),'请选择有可用配额的计划负责人。');
  const ids=new Set();
  const steps=v.steps.map(s=>{
    check(s && idOk(s.no) && !ids.has(s.no),'任务号重复或无效。');
    ids.add(s.no);
    check(has(s.to),'任务 '+s.no+' 需要选择参与成员。');
    check(Array.isArray(s.after)&&s.after.every(idOk)&&new Set(s.after).size===s.after.length &&
      typeof s.gate==='boolean' && typeof s.locked==='boolean' && typeof s.review==='boolean' &&
      ['','normal','strict'].includes(s.edit),'任务 '+s.no+' 的依赖、验收或权限设置有误。');
    const repo=s.repo?field(s.repo,1024,'目标仓库'):'';
    check(!repo || (s.edit && /^[a-z]:[\\/]/i.test(repo) && !/[\r\n]/.test(repo)),'请先启用协作编辑，再填写本机仓库完整路径。');
    return {no:s.no,to:s.to,goal:field(s.goal,1200,'任务 '+s.no+' 的目标'),scope:field(s.scope,1000,'授权范围'),
      acceptance:field(s.acceptance,800,'验收条件'),after:[...s.after].sort((a,b)=>a-b),gate:s.gate,
      locked:s.locked,edit:s.edit,repo,review:s.review,...(s.supportFor?{supportFor:s.supportFor,direction:s.direction}:{}),
      ...(Array.isArray(s.sequence) && s.sequence.length?{sequence:s.after.filter(n=>s.sequence.includes(n))}:{})};
  });
  const seen=new Set(),visiting=new Set();
  function visit(no) {
    check(ids.has(no),'前置任务 '+no+' 不存在。');
    if(seen.has(no)) return;
    check(!visiting.has(no),'检测到循环依赖，请检查任务 '+no+' 的前置关系。');
    visiting.add(no);
    for(const n of steps.find(s=>s.no===no).after) visit(n);
    visiting.delete(no);seen.add(no);
  }
  for(const no of ids) visit(no);
  for(const s of steps) if(s.supportFor) {
    check(safeField(s.direction,240)&&!s.edit&&!s.repo&&!s.review&&s.locked&&steps.some(parent=>parent.no===s.supportFor&&parent.after.includes(s.no)),
      '补充项仅限文字且必须保留与原任务的依赖，请同时核对两项。');
  }
  return {goal:field(v.goal,1200,'总目标'),scope:field(v.scope,1000,'共同边界'),leader:v.leader,
    total:v.total,minutes:v.minutes,members,steps};
}

export function stop(p,key) {
  if(p.exhausted) return '服务商明确报告额度耗尽，已停止新增调用。请核对后重新批准。';
  if(p.deadline && now()>=p.deadline) return '协作时限已到，暂停新增调用。';
  if(p.calls.length>=p.spec.total) return '协作总次数已用完，暂停新增调用。';
  if(key && !seat(p,key)?.cap) return '该席不在计划参与范围内。';
  if(key && spent(p,key)>=seat(p,key).cap) return '该席调用次数已用完。';
  return '';
}

export function statuses(t,p) {
  const answers=new Map();
  for(const post of t.posts) if(post.kind==='report' && post.private && !post.withdrawn)
    answers.set(post.replyTo,post);
  const state=new Map();
  function get(s) {
    if(state.has(s.no))return state.get(s.no);
    const call=latest(p,s.no),input=call?.input;
    const reply=input && answers.get(input);
    const blocking=s.after.filter(n=>!get(p.spec.steps.find(v=>v.no===n)).complete);
    const pending=t.executions?.some(j=>j.inputNumber===input);
    const received=!!call && reply?.author===s.to && !t.posts[input-1]?.withdrawn;
    const gate=received && (s.gate || !!reply.commandNotice || !!call.block) && !call.accepted;
    const requires=!call && !blocking.length && p.flow && reviewNeeded(p,s);
    const blocked=(call?.block && !call.accepted?call.block:null) || requires?.review?.block;
    const complete=received && !gate && !blocking.length && !blocked;
    const message=blocking.length?'等任务 '+blocking.join('、'):pending?'执行中或待核对':
      call&&!received?'未收到可核实的回报':blocked?'等你核对 · '+blocked:
      gate?'等你验收':complete?call.accepted?'已验收':call.packet?'交付 v'+call.packet.version:'已回报':
      requires?'需核验任务 '+requires.no+' 的交付':
      p.stage==='draft'?'草稿':stop(p,s.to)||'可派发';
    const st={no:s.no,input,complete,gate,message,ready:message==='可派发',report:reply?.text,
      notice:reply?.commandNotice,blocked,check:requires?.no,reviewInput:requires?.review?.input,feedback:latestFeedback(p,s.no)};
    state.set(s.no,st);return st;
  }
  return p.spec.steps.map(get);
}
export const stamp=t=>digest([t.peer,binding(t),t.names,t.coop??null,t.coopHistory?.length??0,t.posts.length,t.dispatchPaused??false]);
export function summary(t) {
  const p=t?.coop;
  if(!p)return;
  const rows=statuses(t,p);
  const finish=currentCard(p),card=finish && ['due','shelved','passed'].includes(finish.state)?finish:null;
  return {stage:p.stage,used:p.calls.length,total:p.spec.total,stop:card?'':stop(p),waiting:rows.filter(r=>r.gate).length,
    live:!!p.flow?.live,reason:card?'':p.flow?.reason,blocked:rows.filter(r=>r.blocked).length,
    result:card?.state,resultVersion:card?.version,organized:!!p.organized,
    done:rows.filter(r=>r.complete).length,count:rows.length,deadline:p.deadline,exhausted:!!p.exhausted};
}
export function view(d) {
  const t=d.table,p=t.coop;
  return structuredClone({stamp:stamp(t),stage:p?.stage??'none',busy:!!(d.busy||t.pending||t.executions?.length||meetingInProgress(d)),
    paused:!!t.dispatchPaused,spec:p?.spec,info:summary(t),rows:p?statuses(t,p):[],id:p?.id,revision:draftOf(t),
    members:t.seats.map(s=>{const key=identity(s);return {key,label:t.names[key],used:p?spent(p,key):0,missing:!!s.problem};}),
    outcome:outcomeView(d,p),history:[...(t.coopHistory??[]),...(p?[p]:[])].flatMap(h=>h.events).slice(-100).reverse(),
    proposals:planRows(t).filter(r=>r.items.length && (!t.posts[r.number-1].work.coopId ||
      t.posts[r.number-1].work.coopId===p?.id)).map(r=>({number:r.number,goal:r.goal,by:t.names[r.to]}))});
}

function meetingInProgress(d) {
  const p=d.table?.coop;
  return !!p && [...d.manager.desks.values()].some(child=>child.serial?.review?.meeting?.billing?.id===p.id);
}

function describe(t,p) {
  const v=p.spec,names=t.names;
  return ['目标　'+v.goal,'计划负责人　'+names[v.leader],'共同边界　'+v.scope,
    '共享　逐项派发只发给任务执行人，不附其他任务的回报。自主协调会另列参与席和可转交的材料。协商、短会、原生权限、跨仓文件和 Git 合并仍各自核对。',
    '调用　已用 '+p.calls.length+' / '+v.total+' 次，'+(v.minutes?'自首次协商或批准起 '+v.minutes+' 分钟':'不限整次时长'),
    ...v.members.filter(m=>m.cap).map(m=>names[m.key]+'　'+spent(p,m.key)+' / '+m.cap+' 次 · '+m.bias),
    ...v.steps.map(s=>'\n任务 '+s.no+'　任务执行人 '+names[s.to]+' · '+(s.locked?'用户指定':'可协商')+(s.gate?' · 需你验收':'')+
      (s.after.length?' · 等 '+s.after.join('、'):' · 可独立开始')+'\n'+s.goal+'\n范围　'+s.scope+'\n验收　'+s.acceptance+
      '\n'+(s.edit?(s.edit==='strict'?'严格':'常规')+'协作编辑 · '+(s.repo||'原工作区'):'不启用协作编辑')+
      (s.review?' · 启用单次审批卡':' · 原窗口审批')),
    '\n批准计划不会发送消息。批准后可以逐项预览派发，或另行确认自主协调。你设置的验收节点仍须由你通过。'].join('\n');
}

// Import into the editor only. An agent cannot assign privileges or change
// a locked step. References use the proposal's immutable seat numbering.
function merge(t,spec,number) {
  const row=planRows(t).find(r=>r.number===number);
  check(row?.items.length && (!t.posts[number-1].work.coopId || t.posts[number-1].work.coopId===t.coop?.id),
    '没有可导入的分工行，请核对提案。');
  const nums=new Map(),changes=[];
  let next=Math.max(0,...spec.steps.map(s=>s.no))+1;
  for(const key of row.seats) {
    const existing=spec.steps.filter(s=>s.to===key);
    if(existing.length===1) nums.set(key,existing[0].no);
  }
  for(const item of row.items){
    if(!spec.members.some(m=>m.key===item.to && m.cap>0)) continue;
    const existing=spec.steps.filter(s=>s.to===item.to);
    if(existing.length) continue;
    const s={no:next++,to:item.to,goal:item.goal,scope:item.scope,acceptance:item.acceptance,
      locked:false,gate:false,review:false,after:[],edit:'',repo:''};
    spec.steps.push(s);nums.set(item.to,s.no);changes.push(s);
  }
  check(changes.length,'建议中的成员均已有分工或未参与，保留原任务。');
  for(const s of changes) {
    const dep=row.reply.split(/\r?\n/).map(line=>line.trim().match(/^【依赖】\s*(\d+)\s*[|｜]\s*(\d+(?:\s*[,，]\s*\d+)*)$/))
      .filter(m=>m && row.seats[Number(m[1])-1]===s.to);
    check(dep.length<=1,'建议含有重复依赖，请手动填写。');
    if(dep.length)s.after=dep[0][2].split(/[,，]/).map(n=>nums.get(row.seats[Number(n)-1]));
  }
  const leader=row.reply.match(/^【负责人】\s*([1-9]\d*)\s*$/m);
  const suggested=leader && row.seats[Number(leader[1])-1];
  return {spec:normalize(t,spec,false),suggested:spec.members.some(m=>m.cap&&m.key===suggested)?suggested:null,added:changes.length};
}

function startClock(p) {
  p.start??=now();
  p.deadline=p.spec.minutes?p.start+p.spec.minutes*60000:null;
}
function candidate(t,c,approve) {
  const spec=normalize(t,c.spec,approve);
  const old=t.coop;
  check(!old||old.stage==='draft','请先转回草稿修改。');
  const p=old?structuredClone(old):{id:randomUUID(),revision:0,stage:'draft',calls:[],events:[],versions:[],binding:binding(t)};
  check(p.binding===binding(t),changed);
  if(old) {
    const all=old.spec.scope!==spec.scope || old.spec.goal!==spec.goal;
    const edits=old.spec.steps.filter(s=>all||digest(s)!==digest(spec.steps.find(r=>r.no===s.no)??null));
    invalidate(p,edits.map(s=>s.no));
    if(all || edits.length || spec.leader!==old.spec.leader || spec.steps.length!==old.spec.steps.length)
      supersede(p);
    for(const s of edits) {
      if(p.feedback)delete p.feedback[s.no];
      if(spec.steps.some(next=>next.no===s.no))continue;
      // A removed number may be reused, even with identical text. Preserve
      // all charges and old cards but retire this incarnation's deliveries.
      (p.retiredThrough??={})[s.no]=t.posts.length;
      if(p.numbers)delete p.numbers[s.no];
      if(p.reworks)delete p.reworks[s.no];
    }
    delete p.organized;
    if(p.flow)p.flow={live:false};
  }
  p.spec=spec;
  if(p.start || approve)startClock(p);
  if(approve){
    p.stage='active';
    check(!stop(p),stop(p));
    for(const m of spec.members) {
      const remaining=spec.steps.filter(s=>s.to===m.key&&!latest(p,s.no)).length;
      check(!remaining || (spent(p,m.key)+remaining<=m.cap),t.names[m.key]+' 的上限不够完成剩余任务。');
    }
    check(spec.steps.filter(s=>!latest(p,s.no)).length+p.calls.length<=spec.total,'总次数不够完成剩余任务，已用次数包含协商。');
    p.versions.push({time:now(),spec:structuredClone(spec)});
  }
  event(p,approve?'已批准第 '+p.versions.length+' 版 · '+spec.goal:'已保存草稿 · '+spec.goal);
  return p;
}

export function cooperate(d,c) {
  const t=d.table,op=c.op.slice('round.coop.'.length);
  const retiring=d.readOnly && !!t?.coop && ['view','end'].includes(op);
  check(t && !t.meeting && t.peer===c.peer && (t.mode==='execute'||retiring) && !d.closed,'请回到对应的执行桌。');
  if(op==='view')return view(d);
  if(op==='archive') {
    check(!d.readOnly && !t.card,changed);
    return {stamp:stamp(t),outcome:outcomeView(d,archivedPlan(t,c))};
  }
  check((!d.readOnly||retiring) && !t.card && c.stamp===stamp(t),changed);
  if(op==='diff')return outcomeDiff(d,c);
  if(['runPreview','start','takeover'].includes(op)){
    check(op==='takeover' || !meetingInProgress(d),'请先等原计划的短会结束。');
    return d.coordinator.command(c,op);
  }
  check(!t.coop?.flow?.live || ['gate','accept'].includes(op),'请先接管或暂停自主协调。');
  check(!t.pending && (!d.busy && !t.executions?.length && !meetingInProgress(d) || ['gate','accept'].includes(op) && !d.serial),
    '请等在途任务和待核对回执结清。');
  if(op==='merge')return merge(t,normalize(t,c.spec,false),c.number);
  if(op==='preview'){
    const p=candidate(t,c,true);
    const token=randomUUID();
    d.coopPreview={token,p,stamp:c.stamp,expires:now()+120000};
    return {token,detail:describe(t,p)};
  }
  let p=t.coop && structuredClone(t.coop);
  if(op==='save') p=candidate(t,c,false);
  else {
    check(c.confirmed===true,'请先确认本次计划操作。');
    if(op==='approve'){
      const review=d.coopPreview;
      d.coopPreview=null;
      check(review && review.stamp===c.stamp && review.token===c.token && now()<review.expires,changed);
      p=review.p;
      if(!t.coop?.start){delete p.start;startClock(p);}
      check(!stop(p),stop(p));
    } else {
      check(p,changed);
      if(op==='end'){
        event(p,'结束跟踪 · '+p.spec.goal+' · 已用 '+p.calls.length+' 次');
      } else if(op==='revise'){
        check(p.stage==='active'||p.exhausted,changed);
        supersede(p);
        p.stage='draft';
        delete p.exhausted;
        event(p,'用户转回草稿，保留已用次数与计时起点');
      } else if(op==='outcome'){
        check(p.stage==='active',changed);
        settleOutcome(p,c);
      } else if(op==='collect'){
        check(p.stage==='active' && statuses(t,p).every(r=>r.complete),'请先完成所有任务和验收节点。');
        const reason=produceCard(d,p,statuses(t,p));
        check(!reason,reason);
      } else {
        check(p.stage==='active' && p.binding===binding(t),changed);
        const s=p.spec.steps.find(s=>s.no===c.no);
        check(s,'找不到任务。');
        const st=statuses(t,p).find(r=>r.no===c.no);
        if(op==='manualCheck'){
          const need=reviewNeeded(p,s);
          check(st.check===c.source && need?.source?.packet && !st.input && need.source.input===c.input,changed);
          (p.externalChecks??=[]).push({source:need.no,consumer:s.no,input:need.source.input,at:now()});
          event(p,'用户接管核验 · 任务 '+s.no+' 接受任务 '+need.no+' 的第 '+need.source.packet.version+' 版交付');
        } else if(op==='gate'){
          check(!s.gate && !st.complete && !st.gate,'该项已交回或已有验收节点。');
          s.gate=true;
          event(p,'用户追加验收 · 任务 '+s.no);
        } else {
          const call=latest(p,s.no);
          check(call && call.input===c.input && !t.executions?.some(j=>j.inputNumber===c.input),changed);
          if(op==='accept'){
            check(st.gate,changed);
            call.accepted=now();
            event(p,'通过任务 '+s.no+' 的回报 #'+c.input);
          } else {
            check(op==='retry',changed);
            if(c.feedback){
              check(safeField(c.feedback,500),'返修意见限一行 500 字。');
              (p.feedback??={})[s.no]=c.feedback.trim();
            }
            invalidate(p,[s.no]);
            event(p,'任务 '+s.no+' 及其下游需重新派发，已用次数保留');
          }
        }
      }
    }
  }
  if(op==='accept' && !p.flow?.live)produceCard(d,p,statuses(t,p));
  const next={...t,coop:p,note:p.events.at(-1).text};
  if(op==='end'){
    p.closedThrough=t.posts.length;
    next.coopHistory=[...(t.coopHistory??[]),p];delete next.coop;
  }
  // Keep the original table object for active delivery callbacks.
  d.write(next);
  Object.assign(t,next);if(!next.coop)delete t.coop;
  d.review=d.meetingReview=d.coopPreview=d.phase=null;
  if(op==='accept')d.coordinator.pump();
  d.notify();
  return view(d);
}

function permitted(t,p,key) {
  check(p.binding===binding(t),changed);
  const reason=stop(p,key);
  check(!reason,reason,'SESSION');
}

export function bindWork(t,work,c,automated=false) {
  const p=t.coop;
  check(automated?!!work.coord && p?.flow?.live && work.coord.run===p.flow.id:
    !work.coord && !p?.flow?.live,'请先接管自主协调，不能直接指定自动任务。');
  check(!work.coopId && work.coopRev===undefined,'请重新预览计划任务。');
  if(!p){
    check(work.stepNo===undefined && !work.projectId,changed);
    return;
  }
  if(work.kind==='task' && !work.wakeId || work.kind==='plan'){
    check(work.projectId===p.id && work.version===p.revision,'请从「协作计划」选择本次任务或发起协商。');
    if(work.kind==='plan'){
      check(work.stepNo===undefined && !work.wakeId,changed);
      check(p.stage==='draft','已批准的计划需先转回草稿。');
      const seats=p.spec.members.filter(m=>m.cap).map(m=>m.key);
      check(seats.length>=2 && seats.includes(work.to),'协商至少需要两名参与成员。');
      const goal=[p.spec.goal,'共同边界　'+p.spec.scope,
        '按以下固定分工补齐空缺。禁止修改已有任务、审批与验收。编号均指本次分工席号。',
        ...p.spec.steps.map(s=>'席 '+(seats.indexOf(s.to)+1)+' · '+s.goal+(s.gate?'（用户验收）':'')),
        '分工倾向　'+seats.map((key,i)=>(i+1)+'='+seat(p,key).bias).join('、'),
        '可另起一行推荐【负责人】席号。可选依赖单独写【依赖】席号 | 前置席号,前置席号。'].join('\n');
      check(goal.length<=1200,'本次协商文字超过 1200 字，请缩短总目标或任务名称。');
      Object.assign(work,{seats,goal,prior:null,sources:[]});
    } else if(automated && work.coord.role!=='produce') {
      check(!work.stepNo && !c.editMode && !c.targetRepo && !c.nativeReview && !c.meeting && !c.useSaved,changed);
      work.sources=[];
    } else {
      const s=p.spec.steps.find(v=>v.no===work.stepNo);
      check(p.stage==='active' && s && s.to===work.to,'请先批准计划，并核对指定成员。');
      check((c.editMode??'')===s.edit && (c.targetRepo??'')===s.repo && !!c.nativeReview===s.review,
        '协作编辑、目标仓库或审批与批准的任务不符。');
      // No goal, authority, attachments or completion proof from the UI.
      check(!s.supportFor || automated,'补充项只能由自主协调以纯文字方式派发。');
      Object.assign(work,{goal:s.goal,scope:s.scope,acceptance:s.acceptance,sources:[]});
    }
  } else {
    check(p.stage==='active' && work.stepNo===undefined,'请先批准或结束协作计划。');
    if(work.wakeId){
      const dep=t.dependencies?.find(d=>d.id===String(work.wakeId).split('/')[0]);
      check(dep && [dep.from,dep.to].every(n=>t.posts[n-1]?.work?.coopId===p.id &&
        p.calls.some(c=>c.input===n&&!c.invalid)),'仅可唤醒本计划内有效的依赖任务。');
    }
    if(work.requestId){
      const req=t.requests?.find(r=>r.id===work.requestId);
      check(req && [req.from,req.to].every(k=>k==='user'||seat(p,k)?.cap),'请求双方必须在计划范围内。');
    }
  }
  work.coopId=p.id;work.coopRev=p.revision;
}

export function checkPlan(t,work,key,invite) {
  const p=t.coop;
  if(!p && !work?.coopId)return;
  check(p && work?.coopId===p.id && (work.coord?
    p.stage==='active' && p.flow?.live && p.flow.id===work.coord.run && work.to===key && !invite:
    !p.flow?.live && work.coopRev===p.revision),changed);
  permitted(t,p,key);
  if(work.stepNo!==undefined){
    const s=p.spec.steps.find(s=>s.no===work.stepNo);
    check(p.stage==='active' && s?.to===key && work.kind==='task' && !work.wakeId,changed);
    const st=statuses(t,p).find(r=>r.no===s.no);
    check(st.ready,'任务 '+s.no+' 暂不可派发 · '+st.message);
    if(work.coord)check(work.coord.version===versionFor(p,s.no) && work.coord.id===p.numbers[s.no],changed);
  } else if(work.coord){
    const a=work.coord;
    if(a.role==='check'){
      const s=p.spec.steps.find(x=>x.no===a.consumer);
      const r=s && reviewNeeded(p,s);
      check(s?.to===key && r?.no===a.source && !r.review && r.source.input===a.input && !latest(p,s.no),changed);
    } else check(a.role==='organize' && p.spec.leader===key && p.flow.organize && !p.organized,changed);
  }
  if(invite){
    for(const guest of invite.keys) permitted(t,p,guest);
    check(p.calls.length+1+invite.limit+Number(!!invite.wake)<=p.spec.total &&
      (!invite.wake||spent(p,key)+2<=seat(p,key).cap),'短会及回传超过计划可用次数，请调整邀请。');
  }
  return '协作计划 · 总次数 '+p.calls.length+'/'+p.spec.total+' · 本席 '+spent(p,key)+'/'+seat(p,key).cap+
    (p.deadline?' · 截至 '+new Date(p.deadline).toLocaleString('zh-CN'):'')+'。本次实际派发扣 1 次。';
}

export function planText(t,work,text) {
  if(!work.coopId || work.kind==='plan')return text;
  const p=t.coop;
  check(p && p.id===work.coopId,changed);
  const task=work.stepNo?' · 任务 '+work.stepNo+'　任务执行人 '+t.names[work.to]:'';
  const feedback=work.stepNo && latestFeedback(p,work.stepNo);
  return '协作计划'+task+'　计划负责人 '+t.names[p.spec.leader]+
    '\n共同边界　'+p.spec.scope+'\n以下操作须同时符合共同边界及本次范围，冲突时停止并报告。\n'+text+
    (feedback?'\n返修意见（仅作参考，不增加权限）　'+feedback:'')+(work.coord?'\n'+work.coord.instructions:'');
}

export function debit(t,work,to,input,token) {
  if(!work?.coopId)return;
  checkPlan(t,work,to);
  const p=t.coop;
  startClock(p);
  const version=work.stepNo?versionFor(p,work.stepNo):undefined;
  const coord=work.coord?{...work.coord}:undefined;
  if(coord)delete coord.instructions;
  p.calls.push({token,to,input,step:work.stepNo,kind:work.kind,time:now(),version,coord});
}
export function refund(t,id) {
  if(t.coop)t.coop.calls=t.coop.calls.filter(c=>c.token!==id);
}

// A seat may spend time waiting for the single Sidecar handoff slot after
// its call was reserved. Recheck time and stops before publishing the grant.
export function verifyReserved(d,work,billing,id) {
  const {desk,t}=billing?origin(billing):{desk:d,t:d.table};
  const p=t.coop;
  check(p && p.id===(billing?.id??work?.coopId) && p.calls.some(c=>c.token===id),changed);
  if(!t.dispatchPaused && !p.exhausted && (!p.deadline || now()<p.deadline) &&
    (!work?.coord || p.flow?.live && work.coord.run===p.flow.id))return;
  if(billing){
    refund(t,id);
    desk.write(t);
    desk.manager.notify(t.peer);
  }
  check(false,'协作已暂停或到期，未投递、未扣次。','PLAN_STOP');
}
export function externalMeetingBudget(t,grant) {
  const p=t.coop;
  if(!p)return;
  check(p.stage==='active','请先批准或结束本桌的计划。');
  const members=[...grant.keys,grant.owner];
  for(const key of members)permitted(t,p,key);
  check(p.calls.length+members.length<=p.spec.total,'短会与回传所需次数超过计划上限。');
  return '本次计入协作计划，已用 '+p.calls.length+'/'+p.spec.total+' 次，每席各用 1 次。';
}

// A guest or wake-up can outlive the originating task. Always bill the
// current owner of the parent snapshot, even after leaving/reopening it.
function origin(billing) {
  const {desk,peer}=billing,{manager,db}=desk;
  const live=manager.desks.get(peer)??(manager.current.table?.peer===peer?manager.current:null);
  const t=live?.table??JSON.parse(db.prepare('SELECT data FROM session_tables WHERE peer=?').get(peer)?.data??'null');
  check(!manager.closed && t?.peer===peer && t.coop?.id===billing.id,changed);
  return {desk:live??desk,t};
}
export function chargeMeeting(billing,to,id) {
  if(!billing)return;
  const {desk,t}=origin(billing),p=t.coop;
  check(p.stage==='active' && !t.dispatchPaused,changed);
  permitted(t,p,to);
  p.calls.push({token:id,to,kind:'meeting',time:now()});
  try {desk.write(t);} catch(e){p.calls.pop();throw e;}
  desk.manager.notify(t.peer);
}
export function quotaPause(d,work,err,billing) {
  if(!quotaCode(err?.code))return;
  if(!billing && (!work?.coopId || d.table.coop?.id!==work.coopId))return;
  const {desk,t}=billing?origin(billing):{desk:d,t:d.table};
  if(t.coop.exhausted)return;
  t.coop.exhausted=true;
  event(t.coop,'已暂停 · 服务商报告额度耗尽');
  t.note='服务商报告额度耗尽，协作已暂停。请核对后重新批准。';
  if(billing){desk.write(t);desk.manager.notify(t.peer);}
}
