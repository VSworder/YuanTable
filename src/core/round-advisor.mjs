// A pure, advisory policy. No session handles, storage, delivery or permission checks here.
// The caller supplies only the current round's visible events and eligible seats.
const names = {
  respond:'自然接话', develop:'沿当前思路推进一步', challenge:'核对争议，寻找反例',
  resolve:'回应质疑，指出需要修正的地方', explore:'从原问题换个角度思考',
  synthesize:'对照已有方向，合成一到两个选择', audit:'检查共同前提可能怎样失效', close:'归纳已知和未决事项',
  review:'从自己的角度核对现有方案，指出影响与处理办法'
};
const header=/^【(议|留题|建议下一席)】/;
const action=/^(提案|质疑|修正|依赖|证伪|支持|合成|补充)(?:\s*(#[1-9]\d*(?:\s*[,，、]\s*#[1-9]\d*){0,2}))?$/;
const status=/^(待讨论|待核验|待解|缺实证|待拍板|已解决|-)$/;
const anchor=s=>s && s.length<=48 && !/[\s,，、|｜【】]/u.test(s);
const attacks=e=>e.action==='质疑'||e.action==='证伪';

// Only explicit Markdown footers are signals. Ordinary sentences, headings,
// quotes and keywords in the body must never be interpreted as votes.
function signalLine(line) {
  const old=header.exec(line);
  if(old) return [old[1],line.slice(old[0].length).trim()];
  if(!line.startsWith('**') || line.length>256 || /[|｜\p{Cc}\p{Cf}]/u.test(line)) return;
  const next=/^\*\*建议下一席\s*·\s*([1-9]\d*)\s*号\*\*$/u.exec(line);
  if(next) return ['建议下一席',next[1]];
  const later=/^\*\*留待讨论\*\*\s+(.+)$/u.exec(line);
  if(later) {
    const at=later[1].indexOf('·');
    // Without a separate keyword only an unambiguous topic can be reused.
    return ['留题',at<0?null:later[1].slice(0,at)+'|'+later[1].slice(at+1)];
  }
  const vote=/^\*\*([^*·]+?)\s*·\s*([^*·]+?)(待讨论|待核验|待解|缺实证|待拍板|已解决)\*\*$/u.exec(line);
  if(vote && action.test(vote[1]) && vote[2].trim()) return ['议',vote[1]+'|'+vote[2]+'|'+vote[3]];
}

export function discussionTail(text) {
  const lines=text.trimEnd().split(/\r?\n/);
  const fields=new Map();
  let end=lines.length;
  while(end) {
    const line=lines[end-1].trimEnd();
    if(!line) {end--;continue;}
    const signal=signalLine(line);
    if(!signal) break;
    const [key,value]=signal;
    fields.set(key,fields.has(key)||line.length>256?'':value);
    end--;
  }
  if(!fields.size) return {body:text,fields};
  // A truncated reply may end in an example without its closing fence.
  let fence;
  for(let i=0;i<end;i++) {
    const mark=/^\s*(`{3,}|~{3,})/.exec(lines[i])?.[1];
    if(!mark) continue;
    if(!fence) fence=mark;
    else if(mark.startsWith(fence) && lines[i].trim()===mark) fence=null;
  }
  if(fence) return {body:text,fields:new Map()};
  return {body:lines.slice(0,end).join('\n'),fields};
}

function pairs(text) {
  const chars=Array.from(text.slice(0,4096).toLowerCase().replace(/\s/gu,''));
  const set=new Set();
  if(chars.length===1) set.add(chars[0]);
  for(let i=1;i<chars.length;i++) set.add(chars[i-1]+chars[i]);
  return set;
}

// Instantiate per replay. No cross-table scores. Only the final block of distinct
// markers is eligible. Never interpret user-supplied examples as member signals.
export function publicEvents() {
  const previous=new Map(), recent=[];
  return ({id,author,text},{seen,roster,incomplete=false}={})=>{
    const e={id,author,text,action:null,refs:[],anchors:[],status:null,reservation:null,
      suggest:null,invalid:0,novelty:0};
    const {body,fields}=author==='user'?{body:text,fields:new Map()}:discussionTail(text);
    for(const [key,value] of fields) {
      if(value===null) continue;
      const parts=value.split(/[|｜]/u).map(x=>x.trim());
      if(key==='建议下一席') {
        // A saved table's roster may have changed. Only accept the original
        // delivery-time mapping, never translate an old number via today's order.
        if(!roster) continue;
        const target=/^[1-9]\d*$/.test(value) && roster[Number(value)-1];
        if(target && target!==author) e.suggest=target;
        else e.invalid++;
      } else if(key==='留题') {
        if(parts.length===2 && anchor(parts[0]) && parts[0]!=='-' && parts[1]) e.reservation=parts[0];
        else e.invalid++;
      } else {
        const m=action.exec(parts[0]);
        const refs=m?.[2]?.match(/\d+/g)?.map(Number)??[];
        const anchors=parts[1]==='-'?[]:parts[1]?.split(/[,，、]/).map(x=>x.trim())??[];
        if(!m || parts.length!==3 || !status.test(parts[2]) || anchors.length>5 || !anchors.every(anchor) ||
          new Set(refs).size!==refs.length || refs.some(n=>n>=id || !previous.has(n)) ||
          (['质疑','修正','依赖','证伪'].includes(m[1]) && !refs.length) ||
          (m[1]==='合成' && refs.length<2)) {
          e.invalid++;
          continue;
        }
        if(refs.some(n=>previous.get(n)!==author && !seen?.has(n))) {
          // A lost delivery list cannot validate an edge or select a speaker.
          // It also cannot prove that every objection has been answered.
          if(incomplete && attacks({action:m[1]})) e.uncertainChallenge=true;
          e.invalid++;
          continue;
        }
        Object.assign(e,{action:m[1],refs,anchors:[...new Set(anchors)],status:parts[2]==='-'?null:parts[2]});
      }
    }
    if(fields.get('留题')===null && e.anchors.length===1) e.reservation=e.anchors[0];
    const words=pairs(body);
    let added=0;
    for(const x of words) if(!recent.some(set=>set.has(x))) added++;
    e.novelty=words.size?added/words.size:0;
    e.hasBody=words.size>0;
    recent.push(words);
    if(recent.length>3) recent.shift();
    previous.set(id,author);
    return e;
  };
}

const stop=reason=>({stop:reason});
const compare=(a,b)=>{
  for(let i=0;i<a.length;i++) if(a[i]!==b[i]) return b[i]-a[i];
  return 0;
};

// Only explicit, consecutive confirmations can end a topic here. A correction
// must address the challenge itself. Sharing a keyword with it is insufficient.
function resolved(events,byId,stats) {
  const a=events.at(-2),b=events.at(-1);
  const valid=e=>stats.has(e.author) && e.hasBody && e.invalid===0 && e.action &&
    !e.private && !e.withdrawn && e.public!==false;
  if(!a || a.author===b.author || ![a,b].every(e=>e.status==='已解决' && valid(e) && !attacks(e))) return false;
  // Explicitly different references outweigh a shared, possibly generic tag.
  const shared=a.refs.filter(n=>b.refs.includes(n));
  if(!b.refs.includes(a.id) && !shared.some(n=>byId.get(n)?.author!=='user')) {
    if(a.refs.length && b.refs.length && !shared.length) return false;
    // The user's question can contain multiple independent decisions.
    if(!a.anchors.some(tag=>b.anchors.includes(tag))) return false;
  }
  const pending=new Set();
  for(const e of events) {
    if(attacks(e) || (e.uncertainChallenge && e.hasBody)) pending.add(e.id);
    else if(valid(e) && e.status==='已解决' && ['修正','补充','合成'].includes(e.action)) {
      for(const n of e.refs) if(byId.get(n)?.author!==e.author) pending.delete(n);
    }
  }
  return !pending.size;
}

// Choose a job first. Hard exclusions are never traded for a higher score.
// Test switches remove a single source of information, never a budget check.
export function advise(view,{links=true,novelty=true,recency=true,reservations=true,balanced=false,resume=false}={}) {
  if(view.stopped) return stop('用户已停止本轮。');
  if(view.remaining<=0) return stop('本轮次数已用完。');
  const events=view.events;
  const turns=events.filter(e=>e.author!=='user');
  const last=turns.at(-1);
  const eligible=view.seats.filter(s=>s.available && s.remaining>0 && s.unread>0);
  if(!eligible.length) return stop('没有可接话且仍有次数的席位。');
  if(view.requested) return eligible.some(s=>s.id===view.requested)?
    {seat:view.requested,task:'respond',reason:'用户明确指定了下一席。'}:stop('指定席位不可用，请重新选择。');
  const pool=eligible.length>1?eligible.filter(s=>s.id!==last?.author):eligible;
  const stats=new Map(view.seats.map(s=>[s.id,{n:0,last:0,tags:new Set(s.anchors)}]));
  const byId=new Map(events.map(e=>[e.id,e]));
  const roots=new Map(), branches=[], questions=new Map();
  for(const e of turns) {
    const row=stats.get(e.author);
    if(!row) continue;
    row.n++;
    row.last=e.id;
    for(const a of e.anchors) row.tags.add(a);
    if(e.reservation) row.watch={tag:e.reservation,id:e.id};
    if(!links) continue;
    // Rewording / revising an old claim doesn't erase the previous challenges.
    const parent=e.refs[0];
    const root=parent && (attacks(e) || byId.get(parent)?.author!=='user') ? roots.get(parent)??parent : e.id;
    roots.set(e.id,root);
    if(e.action==='提案') branches.push(e.id);
    if(e.action==='合成') branches.length=0;
    if(attacks(e)) {
      const q=questions.get(root)??{root,authors:new Set(),count:0};
      q.authors.add(e.author);
      q.count++;
      questions.set(root,q);
    }
  }
  const fresh=pool.filter(s=>!stats.get(s.id).n);
  const triggered=row=>reservations && row.watch && last && last.id>row.watch.id &&
    last.id-row.watch.id<=view.seats.length+1 && last.anchors.includes(row.watch.tag);
  const choose=(list,task,reason,rank=()=>[])=>{
    const score=s=>{
      const row=stats.get(s.id);
      return [...rank(s,row),+!row.n,+!!triggered(row),+(s.id===last?.suggest),-row.n,recency?-row.last:0,recency?s.unread:0];
    };
    // Stable tie break in roster order. A tied seat is not a prediction of expertise.
    const seat=list.map(s=>({s,key:score(s)})).sort((a,b)=>compare(a.key,b.key))[0].s.id;
    if(balanced && view.remaining===1 && view.mode!=='chat' && !stats.get(seat).n &&
        last && events.at(-1).author!=='user')
      return {seat,task:'review',reason:'仅余一次，这一席本轮首次发言，直接核对现有方案。'};
    if(!reason) {
      const row=stats.get(seat);
      if(!row.n) reason='这一席在本轮还没发言，先听听新观点。';
      else if(triggered(row)) reason='最新发言命中了这一席先前的留题。';
      else if(last.suggest===seat) reason='上一席建议由这位成员接话。';
      else reason='按本轮发言次数和等待时间安排接话。';
    }
    return {seat,task,reason};
  };
  const tail=turns.slice(-2);
  const paired=tail.length===2 && (!balanced || events.at(-2)?.author!=='user');
  if(!last || events.at(-1).author==='user') return choose(pool,'respond','先回应用户最新问题。');
  // A confirmed extension may reopen a content stop for the first choice.
  // User stops, exhausted budgets and receipt eligibility were checked above.
  if(!resume && paired && tail[0].author!==last.author) {
    if(tail.every(e=>e.status==='缺实证') && !fresh.length)
      return stop('不同席位都提出缺实证，建议先核验事实。');
    if(tail.every(e=>e.status==='待拍板'))
      return stop('不同席位都提出待拍板，请用户决定。');
    if(balanced && links && resolved(events,byId,stats))
      return stop('两席连续标明同一问题已解决，未发现待回应的质疑。');
  }
  const q=questions.get(roots.get(last.id));
  if(q && attacks(last)) {
    const focus=byId.get(q.root);
    const tags=new Set([...last.anchors,...(focus?.anchors??[])]);
    const match=(_,row)=>[...tags].filter(x=>row.tags.has(x)).length;
    // A tag match alone cannot grant the same speaker another check while
    // an uninvolved member is still waiting for a first turn.
    const outside=(fresh.length?fresh:pool).filter(s=>!q.authors.has(s.id) && s.id!==focus?.author);
    if(q.count>=2 && outside.length) {
      const near=outside.filter(s=>match(s,stats.get(s.id)));
      if(near.length) return choose(near,'challenge','同一前提受到反复质疑，请有关联的第三方检查。',(s,r)=>[match(s,r)]);
      if(view.remaining>=2) return choose(outside,'explore','同一前提反复出现，换个角度并留一次汇合机会。');
      return choose(outside,'challenge','仅余一次，请其他成员直接核对争议，暂不另开话题。');
    }
    const owner=balanced ? byId.get(last.refs[0])?.author : focus?.author;
    if(q.count<=2) return choose(pool,'resolve','先回应未决质疑。',(s,r)=>[+(s.id===owner),match(s,r)]);
    if(!resume && paired && !outside.length && tail.every(attacks) && tail.every(e=>roots.get(e.id)===q.root))
      return stop('同一前提重复交锋，暂无其他席位可核对。请提供新证据或决定是否继续。');
  }
  if(links && view.mode==='brainstorm' && branches.length>=3)
    return choose(pool,'synthesize','已有多个独立提案，先比较并合成。');
  if(links && view.mode==='topic' && !questions.size && turns.length>=3 && paired &&
      tail.every(e=>e.action==='支持') && !turns.slice(0,-2).some(e=>e.action==='支持'))
    return choose(fresh.length?fresh:pool,'audit','连续支持尚未遇到质疑，试查一次共同前提。');
  if(links && paired && ['依赖','修正'].includes(last.action) && last.refs.includes(tail[0].id)) {
    // A reply to a challenge does not automatically oblige the challenger to
    // speak again. Allow one return along a dependency, bounded by the room
    // needed for untried seats and a response to their contributions.
    if(balanced && fresh.length) {
      if(last.action==='修正') return choose(fresh,'respond','已收录修正，先听未发言成员的看法。');
      if(view.remaining<=fresh.length+1)
        return choose(fresh,'respond','先请未发言的成员接话，尽量留一次回应机会。');
      if(events.at(-3)?.author===last.author)
        return choose(fresh,'respond','两席已连续往返，先听未发言成员的看法。');
    }
    return choose(pool,'develop','上一席沿着最新一步推进，继续核对下一步。',s=>[+(s.id===tail[0].author)]);
  }
  // Silence is weak evidence. Don't stop while a missing seat might return
  // or a participant still hasn't had a chance to react to the latest change.
  const repeat=e=>e.hasBody && (!e.action || e.action==='支持') && !(reservations && e.reservation) && e.novelty===0;
  const change=turns.findLast(e=>!repeat(e));
  if(!resume && novelty && !fresh.length && paired && tail[0].author!==last.author && tail.every(repeat) &&
     view.seats.every(s=>s.remaining<=0 || (s.available && stats.get(s.id).last>=(change?.id??0))))
    return stop('两席连续重复已有措辞，建议暂停。文字重复不能证明已达成共识。');
  if(view.remaining===1 && view.mode!=='chat' && !fresh.length)
    return choose(pool,'close','只余一次且可选成员都已发过言，整理未决事项。');
  return choose(pool,'respond');
}

export function materialIds(view,decision,unread) {
  if(!decision.seat) return [];
  const {events}=view;
  const wanted=new Set(events.filter(e=>e.author==='user').map(e=>e.id));
  const last=events.at(-1);
  if(decision.task==='synthesize') {
    for(const e of events) if(e.action==='提案') wanted.add(e.id);
  } else if(decision.task==='audit') {
    const claim=events.find(e=>e.action==='提案');
    if(claim) wanted.add(claim.id);
  } else if(decision.task!=='explore' && last) {
    for(const id of last.refs) wanted.add(id);
    for(const e of events.slice(decision.task==='close'?0:-2)) wanted.add(e.id);
  }
  const allowed=events.filter(e=>e.author!==decision.seat && unread.has(e.id));
  // No second send of a previously seen message, even for review.
  return allowed.filter(e=>wanted.has(e.id)).map(e=>e.id);
}

export function observation(view,waiting,blocked,choice) {
  const decision=blocked?stop(blocked):choice??advise(view);
  const signals=view.events.filter(e=>e.action || e.reservation || e.suggest).length;
  return {seat:view.seats.find(s=>s.id===decision.seat)?.label??null,stop:!!decision.stop,
    reason:decision.stop??decision.reason,task:names[decision.task]??'暂停',
    materials:materialIds(view,decision,waiting.get(decision.seat)),
    calls:view.calls,signals,invalid:view.events.reduce((n,e)=>n+e.invalid,0)};
}
