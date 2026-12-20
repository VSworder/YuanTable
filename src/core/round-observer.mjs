// Per-open-table memory only. A receipt is evidence of delivery at that
// instant. A later read cursor cannot prove that an earlier citation was valid.
import { publicEvents, observation } from './round-advisor.mjs';
import { adviseNatural } from './round-choice.mjs';
import { contextFor, sharedInput } from './round-context.mjs';
import { identity } from './session-wire.mjs';

function previousStart(t) {
  const start=t.budget.id-1;
  if(t.posts[start]?.kind!=='question' || t.posts[start].withdrawn) return;
  for(let i=start-1;i>=0;i--) {
    const p=t.posts[i];
    if(p.private || p.author!=='user') continue;
    if(p.kind==='question') return p.withdrawn?undefined:i;
    if(!p.kind) return; // An old record without a reliable round boundary.
  }
}

export class RoundObserver {
  receipts=new Map();
  predictions=new Map();
  select(peer) {
    if(peer===this.peer) return;
    this.peer=peer;
    this.receipts.clear();
    this.predictions.clear();
    this.start=undefined;
    this.prior=undefined;
  }
  remember(t,pending) {
    if(pending.included) this.receipts.set(t.posts.length,pending.included);
    if(t.budget) this.begin(t);
  }
  // A projection of the preceding public round, never its transcript. The
  // relative indices 1,2 refer to the two adjacent ranges, not message IDs.
  parse(t,from,end,prior=false) {
    const events=[],receipts=new Map(),latest=new Map(),seen=new Map(),parse=publicEvents();
    const incomplete=new Set();
    for(let i=from;i<end;i++) {
      const p=t.posts[i],id=i+1,author=p.author;
      if(p.private || p.withdrawn) continue;
      if(author!=='user') {
        if(!this.receipts.has(id)) incomplete.add(author);
        if(!seen.has(author)) seen.set(author,new Set());
        for(const n of this.receipts.get(id)??[p.replyTo]) {
          if(n>from && n<id) seen.get(author).add(n);
        }
      }
      const event=parse({id,author,text:prior && author==='user'?'':p.text},
        {seen:seen.get(author),incomplete:incomplete.has(author)});
      delete event.text;
      if(prior) {
        if(author==='user') continue;
        if(event.reservation && !event.invalid) latest.set(author,event.reservation);
        if(event.refs.length) receipts.set(id,new Set(event.refs.filter(n=>seen.get(author).has(n))));
        delete event.novelty;
        event.public=true;
      }
      events.push(event);
    }
    // A lost receipt can hide a challenge as easily as a positive citation.
    // After reopen, only explicit watches may survive an incomplete round.
    return {events:prior && incomplete.size?[]:events,receipts,watches:Array.from(latest,([id,tag])=>({id,tag}))};
  }
  begin(t) {
    const b=t.budget;
    if(this.start!==b.id) {
      this.start=b.id;
      this.predictions.clear();
      const from=previousStart(t);
      this.prior=from==null?undefined:{tableId:t.peer,roundIndex:1,seats:t.seats.map(s=>({id:identity(s)})),
        ...this.parse(t,from,b.id-1,true)};
      for(const n of this.receipts.keys()) if(n<b.id) this.receipts.delete(n);
    }
  }
  snapshot(t,available,scope,allowed) {
    const b=t.budget,waiting=new Map(),keys=t.seats.map(identity);
    this.begin(t);
    const {events}=this.parse(t,b.id-1,t.posts.length);
    const last=events.at(-1);
    // Only use the original, already translated nomination. Do not reinterpret
    // an old seat number against the present roster after a reorder.
    if(last && last.author!=='user') last.suggest=b.paused?.suggested??null;
    const view={tableId:t.peer,roundIndex:2,previous:this.prior,mode:t.mode,events,
      seats:[],calls:events.filter(e=>e.author!=='user').length,remaining:b.limit-b.used};
    const shared=scope??sharedInput(t,{continueId:b.id});
    for(const [i,s] of t.seats.entries()) {
      const id=keys[i],eligible=!allowed || allowed.has(id);
      const numbers=eligible?contextFor(t,id,shared).materials.map(m=>m.number).filter(n=>n>=b.id):[];
      waiting.set(id,new Set(numbers));
      view.seats.push({id,label:t.names[id],anchors:[],remaining:eligible?b.perSeat-(b.counts[id]??0):0,
        available:eligible && available(s),unread:id===last?.author?0:numbers.length});
    }
    return {view,waiting};
  }
  predict(t,available,plan,suggested) {
    if(plan.scope.history==='selected') return;
    const allowed=plan.participants;
    const {view}=this.snapshot(t,available,plan.auto?plan.scope:undefined,allowed);
    const last=view.events.at(-1);
    if(!last || last.author==='user') return;
    last.suggest=suggested??null;
    if(plan.auto) view.remaining=Math.min(view.remaining,plan.maximum-(t.budget.used-plan.offset));
    const decision=adviseNatural(view);
    if(decision.seat) this.predictions.set(last.id,{id:decision.seat,auto:!!plan.auto});
    return decision;
  }
  // The user has requested a new preview after a normal stop. Do not
  // record a prediction or alter the prior round's receipts or budget.
  resume(t,available,plan) {
    const next={...t,budget:plan.budget};
    const {view}=this.snapshot(next,available,plan.scope,new Set(plan.order));
    view.remaining=plan.maximum;
    return adviseNatural(view,{resume:true});
  }
  describe(t,available,blocked) {
    if(!t.budget) return observation({events:[],calls:0,seats:[]},new Map(),blocked);
    const paused=t.budget.paused;
    const {view,waiting}=this.snapshot(t,available,undefined,paused?.auto?new Set(paused.order):undefined);
    const result=observation(view,waiting,blocked,blocked?undefined:adviseNatural(view));
    const byId=new Map(view.events.map(e=>[e.id,e]));
    const reused=new Set();
    for(const p of view.events) if(!p.invalid && p.hasBody && ['依赖','合成'].includes(p.action))
      for(const id of p.refs) if(byId.get(id)?.author!==p.author) reused.add(id);
    const lines=[];
    for(const [after,proposal] of this.predictions) {
      const actual=byId.get(after+1);
      if(!actual || actual.author==='user') continue;
      lines.push('#'+after+' 后　'+(proposal.auto?'自动选择 ':'观察建议 ')+t.names[proposal.id]+
        '　实际 '+t.names[actual.author]+(reused.has(actual.id)?'　后续有其他席位引用推进':''));
    }
    result.summary=lines.length?'本轮已核实的相邻发言，仅在当前桌内临时比较。引用不代表正确。\n'+
      lines.slice(-12).join('\n'):'暂无可比较的相邻发言。观察只在打开本桌期间生效。';
    return result;
  }
}
