import { check } from './errors.mjs';
import { identity } from './session-wire.mjs';
import { discussionTail } from './round-advisor.mjs';
import { contextFor } from './round-context.mjs';

// Each delivery (including work and receipt checks) still has a finite wait.
// Only the whole discussion can opt out of a wall-clock deadline.
export const turnWaitMs=10*60*1000;
const roundOptions=[10,30,60,0];

export function roundOpen(budget) {
  return budget.roundMinutes===0 ? budget.deadline===null :
    Number.isSafeInteger(budget.deadline) && Date.now()<budget.deadline;
}

export function startBudget(plan) {
  const b=plan.budget;
  if(plan.continuing) check(roundOpen(b),'本轮时间已到，请取消「续本轮」另开一轮。');
  else b.deadline=b.roundMinutes===0?null:Date.now()+b.roundMinutes*60000;
}

// 'auto' is a separate consent path. Legacy plans never opt into it on resume.
export const scheduling=Object.freeze({fixed:true,dynamic:true,auto:true,smart:false});

// Make the opening decision once, on a draft of the table, before preview.
// No speculative call into the live observer: its receipt cache belongs to
// the last confirmed round until this preview is accepted.
export function chooseOpening(t,plan,occupied) {
  const {order,budget,scope}=plan;
  const quotes=new Set(scope.quotes.map(n=>t.posts[n-1].author));
  const members=new Set(order);
  const roster=t.seats.map(identity).filter(k=>members.has(k));
  const opened=new Map();
  let previous;
  for(let i=t.posts.length-1;i>=0;i--) {
    const p=t.posts[i];
    if(p.private || p.withdrawn || !members.has(p.author)) continue;
    previous??=p.author;
    if((p.kind==='proposal' || p.kind==='chat' && t.posts[i-1]?.kind==='question') &&
       !opened.has(p.author)) opened.set(p.author,i+1);
    if(opened.size===roster.length) break;
  }
  const options=roster.filter(k=>k!==t.posts.at(-1)?.author &&
      contextFor(t,k,scope).materials.some(m=>m.number>=budget.id))
    .map(k=>({key:k,waiting:occupied(k),quoted:quotes.has(k),turns:budget.counts[k]??0,
      recent:k===previous,opened:opened.get(k)??0}));
  check(options.length,'没有可接收本轮新材料的成员，请补充问题。');
  // Keep the roster tie-break stable even when the user reselects a member.
  options.sort((a,b)=>a.waiting-b.waiting || b.quoted-a.quoted || a.turns-b.turns ||
    a.opened-b.opened || a.recent-b.recent);
  const lead=options[0];
  const reason=lead.waiting?'可开场成员均被占用，按原会话排队。':
    lead.quoted?'优先请被引用的成员回应。':
    options.some(s=>s.waiting)?'优先由空闲成员开场。':'按本轮发言次数和近期开场记录选择。';
  return {order:[lead.key,...order.filter(k=>k!==lead.key)],reason};
}

// Find the smallest uniform per-seat ceiling which can accommodate n more
// alternating replies. The previous speaker cannot take the first turn.
function extensionCap(b,order,last,n) {
  let lo=b.perSeat,hi=Math.max(lo,b.used+n);
  while(lo<hi) {
    const cap=Math.floor((lo+hi)/2);
    let room=0;
    for(const key of order) {
      const slots=key===last?Math.floor(n/2):Math.ceil(n/2);
      room+=Math.min(slots,cap-(b.counts[key]??0));
      if(room>=n) break;
    }
    if(room>=n) hi=cap;
    else lo=cap+1;
  }
  return lo;
}

// This is a fresh review of a bounded slice of the same discussion. The
// previous stop stores membership, never a reusable delivery authorization.
export function extendPlan(t,c) {
  const b=t.budget,again=b?.again,n=c.extend;
  check(c.strategy==='auto' && !b?.ended && !b?.paused && again && b.id===c.continueId &&
    b.used===c.expectedUsed && again.mode===t.mode && t.mode!=='execute' && again.through===t.posts.length,
    '本轮已变化或未正常结束自动接话，无法直接续聊。请重新核对。');
  check(roundOpen(b),'本轮时间已到，请另开一轮。');
  check(Number.isSafeInteger(n) && n>0 && n<=2147483647-b.used,'请填写有效的续聊次数。');
  check(['text','order','limit','perSeat','roundMinutes','quote','quotes','history','work','close','pauseEach']
    .every(k=>c[k]===undefined),'续聊只沿用原名单和补收范围。更换设置或补充问题请另行预览。');
  const order=again.order,last=t.posts.at(-1);
  check(Array.isArray(order) && order.length>=2 && new Set(order).size===order.length &&
    order.every(k=>t.seats.some(s=>identity(s)===k)) && order.includes(last?.author) &&
    !last.private && !last.withdrawn,'无法核对原自动接话名单或最后一次发言。');
  const budget=structuredClone(b);
  delete budget.again;
  budget.limit=Math.max(b.limit,b.used+n);
  // When only the shared ceiling is in use, keep it shared on a reviewed
  // extension. Legacy and explicitly narrower seat budgets keep their rules.
  budget.perSeat=again.autoLead && b.perSeat===b.limit?budget.limit:extensionCap(b,order,last.author,n);
  return {order:[...order],auto:true,maximum:n,close:false,budget,continuing:true,pauseEach:false,
    offset:b.used,extension:{limit:b.limit,perSeat:b.perSeat,through:again.through,
      ...(again.autoLead?{autoLead:true}:{})}};
}

export function makePlan(t,c) {
  check(c.strategy==null || (typeof c.strategy==='string' && Object.hasOwn(scheduling,c.strategy) &&
    scheduling[c.strategy]),'智能调度尚未接入，请选固定或动态顺序。');
  const all=t.seats.map(identity);
  const continuing=c.continueId!=null;
  const paused=continuing?t.budget?.paused:null;
  const auto=c.strategy==='auto';
  check(c.autoLead==null || typeof c.autoLead==='boolean' && (!c.autoLead || auto),'自动选首席仅适用于自动接话。');
  // Older clients which supply a specific sequence keep their original
  // opener and limits. A bare automatic discussion needs no form fields.
  const autoLead=auto && (c.autoLead??(c.order==null && c.limit==null && c.perSeat==null && c.roundMinutes==null));
  check(!paused?.auto || c.order!=null,'暂停后需重新指定成员和开场席。');
  const order=c.order??(auto?all:paused?.order??(t.mode==='chat'?all:[...all,all[0]]));
  check(Array.isArray(order) && order.length>0 && order.every(k=>all.includes(k)),
    '请指定本桌至少一个有效席位。');
  check(!order.some((k,i)=>i>0 && order[i-1]===k),'同一席位无需连续接话。');
  let budget;
  if(continuing) {
    check(t.budget && t.budget.id===c.continueId,'本轮已改变，请重新核对。');
    check(!t.budget.ended,'本轮已结束，请另开新一轮。');
    const prior=t.budget.roundMinutes??10;
    check(roundOptions.includes(prior) && (c.roundMinutes==null || c.roundMinutes===prior),
      '续本轮不能更改整轮时限，请取消「续本轮」另开一轮。');
    check(roundOpen(t.budget),(prior===10?'本轮十分钟已到':'本轮时间已到')+'，请取消「续本轮」另开一轮。');
    budget=structuredClone(t.budget);
  } else {
    const limit=c.limit??(autoLead?30:all.length+1), perSeat=c.perSeat??(autoLead?limit:2);
    const roundMinutes=c.roundMinutes??(autoLead?60:10);
    check(roundOptions.includes(roundMinutes),'整轮时限请选择 10、30、60 分钟或不限整轮。');
    check(Number.isSafeInteger(limit) && limit>0 && Number.isSafeInteger(perSeat) && perSeat>0,
      '总次数和单席上限必须为正整数。');
    budget={id:t.posts.length+1,limit,perSeat,roundMinutes,used:0,counts:{}};
  }
  if(auto) {
    check(c.close==null || c.close===false,'自动接话不指定末席收尾。');
    check(c.pauseEach==null || c.pauseEach===false,'自动接话与逐席暂停不能同时启用。');
    check(order.length>=2 && new Set(order).size===order.length,'自动接话至少选择两位成员，每席只填一次。');
    let room=budget.limit-budget.used;
    let maximum=0;
    for(const key of order) {
      const left=budget.perSeat-(budget.counts[key]??0);
      check(left>0,t.names[key]+' 已到单席上限，请移出本次名单。');
      maximum+=Math.min(left,room-maximum);
    }
    // A newly confirmed chat batch may spend the final slot of an already
    // reviewed round. Starting a new automatic discussion still needs two.
    const finalChat=continuing && budget.chat && t.mode==='chat' && Array.isArray(c.chat);
    check(maximum>=(finalChat?1:2),'自动接话至少需剩余两次，请改用单席点名。');
    return {order:[...order],auto:true,autoLead,maximum,close:false,budget,continuing,pauseEach:false,
      offset:budget.used,resuming:!!paused};
  }
  check(order.length<=budget.limit-budget.used,'超出总次数，请减少发言或调整新一轮上限。');
  const counts={...budget.counts};
  for(const key of order) {
    counts[key]=(counts[key]??0)+1;
    check(counts[key]<=budget.perSeat,t.names[key]+' 超出单席上限，请修改顺序。');
  }
  const close=c.close??(paused && order.at(-1)===paused.order.at(-1)
    ?paused.close:order.length>1 && order[0]===order.at(-1));
  check(typeof close==='boolean','请确认是否收尾。');
  const pauseEach=c.strategy==null?c.pauseEach??paused?.pauseEach??false:c.strategy==='dynamic';
  check(c.pauseEach==null || c.pauseEach===pauseEach,'接话策略和暂停设置冲突，请重新确认。');
  check(typeof pauseEach==='boolean','请确认是否逐席暂停。');
  return {order:[...order],close,budget,continuing,pauseEach,offset:budget.used,resuming:!!paused};
}

export function charge(budget,key) {
  check(roundOpen(budget),'已到整轮时限，请另开一轮。');
  check(budget.used<budget.limit,'本轮总次数已用完。');
  const count=budget.counts[key]??0;
  check(count<budget.perSeat,'已到单席上限。');
  budget.counts[key]=count+1;
  budget.used++;
}

export function roleFor(plan,step) {
  if(plan.auto) return plan.task==='close'?'closing':step>0 || plan.continuing?'response':'proposal';
  if(plan.close && step===plan.order.length-1) return 'closing';
  if(step>0 || plan.resuming) return 'response';
  if(plan.pauseEach && !plan.continuing) return 'proposal';
  return plan.continuing || plan.order.length===1?'followup':'proposal';
}

// Only the verified current speaker's final line is a hint. Convert the number
// to the original session key before a reorder. This never modifies the order.
export function suggestedSeat(t) {
  const post=t.posts.at(-1);
  const {fields}=discussionTail(post.text);
  const number=fields.get('建议下一席');
  if(fields.keys().next().value!=='建议下一席' || !/^[1-9]\d*$/.test(number)) return;
  const seat=t.seats[Number(number)-1];
  if(!seat) return;
  const key=identity(seat);
  if(key!==post.author && (t.budget.counts[key]??0)<t.budget.perSeat) return key;
}
