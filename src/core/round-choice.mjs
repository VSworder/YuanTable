// Choice only. The caller assembles a public, receipt-checked view and retains
// responsibility for budget enforcement, consent, material selection and delivery.
import { advise } from './round-advisor.mjs';

const key = v => typeof v === 'string' && v.trim().length > 0;
const positive = n => Number.isSafeInteger(n) && n > 0;

function adjacent(view, prev) {
  return !!prev && key(view.tableId) && view.tableId===prev.tableId &&
    positive(view.roundIndex) && positive(prev.roundIndex) && prev.roundIndex+1===view.roundIndex;
}

// Sorting changes the original advisor's final roster-order tie only.
// Both the task and eligibility are recomputed against the same public view.
function prefer(view, ids) {
  const preferred=[], remaining=[];
  for (const seat of view.seats) (ids.has(seat.id) ? preferred : remaining).push(seat);
  return {...view,seats:preferred.concat(remaining)};
}

function matches(view, last) {
  const prev = view.previous;
  const result = new Set();
  if (!adjacent(view,prev) || !Array.isArray(prev.watches) || !last.anchors.length) return result;
  const spoken = new Set(view.events.map(e => e.author));
  for (const {id, tag} of prev.watches) {
    if (!spoken.has(id) && last.anchors.includes(tag)) result.add(id);
  }
  return result;
}

// A one-step alternative, tested separately. The nominee and a watch owner
// differed. After the owner explicitly lacked evidence, let the untried
// nominee break a remaining tie. Never buy a turn, override a stop, or infer
// a historical seat number from the current roster.
function alternative(view, last) {
  const prior = view.events.at(-2);
  if (last.status !== '缺实证' || last.suggest || !prior?.suggest ||
      prior.author === 'user' || prior.suggest === last.author ||
      !prior.anchors.some(a => last.anchors.includes(a)) ||
      view.events.some(e => e.author === prior.suggest)) return;
  const before = {...view,events:view.events.slice(0,-1)};
  const shared = prior.anchors.filter(a => last.anchors.includes(a));
  if (matches(before,{anchors:shared}).has(last.author) && !matches(before,prior).has(prior.suggest))
    return prior.suggest;
}

// A hint is a soft tie-break. Hard gates, current-round watchpoints and the
// choice of task are owned by the original advisor. Reorder only its last tie.
export function adviseV1(view, {hints='supported', carry=true, second=false, balanced=false, resume=false} = {}) {
  if (!['all','supported','off'].includes(hints)) throw new RangeError('Unknown hint policy');
  const policy={balanced,resume};
  const last = view.events.at(-1);
  if (!last || last.author === 'user' || view.stopped || view.remaining <= 0 || view.requested)
    return advise(view,policy);
  const hit = carry ? matches(view,last) : new Set();
  const target = last.suggest;
  const supported = target && (hit.has(target) ||
    view.events.some(e => e.id < last.id && e.author === target && last.refs.includes(e.id)));
  const ignore = target && (hints === 'off' || (hints === 'supported' && !supported));
  const v = ignore ? {...view,events:view.events.with(-1,{...last,suggest:null})} : view;
  const base = advise(v,policy);
  if (base.stop || hit.has(base.seat)) return base;
  const other = !hit.size && second && carry && hints !== 'off' &&
    base.task === 'respond' && alternative(view,last);
  if (other) hit.add(other);
  if (!hit.size) return base;
  const next = advise(prefer(v,hit),policy);
  if (next.task !== base.task || !hit.has(next.seat)) return base;
  const reason = other ? '留题席刚表示缺实证，另一位被推荐的成员仍未发言。' :
    '同等条件下，这一席上轮的公开留题命中了本轮关键词。';
  return {...next,reason:next.reason+' '+reason};
}

const contributions = new Set(['提案','补充','依赖','合成','修正']);
const adoption = new Set(['依赖','合成']);

// receipts.get(k) is the set delivered to the author before post k, never
// the recipient's current cursor or a model's own claim about what it read.
function candidates(view, last, untagged, sourceTag) {
  const prev=view.previous;
  if (!adjacent(view,prev) || !Array.isArray(prev.events) || !Array.isArray(prev.seats) ||
      !(prev.receipts instanceof Map)) return;
  const roster=new Set(prev.seats.map(s=>s.id).filter(key));
  const visible=new Map();
  for (const p of prev.events) {
    if (p.public!==true || p.private || p.withdrawn || p.author==='user' || !roster.has(p.author)) continue;
    if (!positive(p.id) || visible.has(p.id)) return;
    if (p.invalid!==0 || !Array.isArray(p.anchors) || !Array.isArray(p.refs)) continue;
    visible.set(p.id,p);
  }
  const verified=p=>{
    const seen=prev.receipts.get(p.id);
    const min=p.action==='合成'?2:['依赖','修正','质疑','证伪'].includes(p.action)?1:0;
    return p.refs.length>=min && p.refs.length<=3 && new Set(p.refs).size===p.refs.length &&
      p.refs.every(n=>n<p.id && visible.has(n) &&
        (visible.get(n).author===p.author || (seen instanceof Set && seen.has(n))));
  };
  const blocked=new Set(), direct=new Set(), inferred=new Map();
  for (const p of visible.values()) {
    if (!verified(p)) continue;
    if (p.action==='质疑' || p.action==='证伪') {
      for (const n of p.refs) if (visible.get(n).author!==p.author) blocked.add(n);
      continue;
    }
    if (!adoption.has(p.action) || !p.hasBody || p.status==='缺实证' || !p.anchors.length) continue;
    const common=p.anchors.filter(a=>last.anchors.includes(a));
    if (!common.length && !sourceTag) continue;
    for (const n of p.refs) {
      const source=visible.get(n);
      if (source.author===p.author || !source.hasBody || source.status==='缺实证' || !verified(source)) continue;
      if (contributions.has(source.action) && common.some(a=>source.anchors.includes(a))) direct.add(n);
      // Test use under a different heading. Only the original, unambiguous
      // topic can return. Never assign the citing author's topic to the source.
      if (sourceTag && contributions.has(source.action) && source.anchors.length===1 &&
          last.anchors.includes(source.anchors[0])) direct.add(n);
      // Untagged source: require two distinct members to explicitly build
      // on this single post with the same single tag. Count each member once.
      if (untagged && source.action===null && !source.anchors.length &&
          p.action==='依赖' && p.refs.length===1 && p.anchors.length===1 && common.length===1) {
        if (!inferred.has(n)) inferred.set(n,new Map());
        const byTag=inferred.get(n);
        if (!byTag.has(common[0])) byTag.set(common[0],new Set());
        byTag.get(common[0]).add(p.author);
      }
    }
  }
  const spoken=new Set(view.events.map(e=>e.author));
  const result=new Map();
  for (const [n,p] of visible) {
    if (blocked.has(n) || spoken.has(p.author)) continue;
    if (direct.has(n)) result.set(p.author,'direct');
    else if (!result.has(p.author) && inferred.has(n) &&
             [...inferred.get(n).values()].some(authors=>authors.size>=2)) result.set(p.author,'indirect');
  }
  return result;
}

// Keep the original V1 ranking reproducible with balanced:false. On a user
// extension the caller may override content stops for the first choice only.
export function adviseNatural(view,{untagged=true,sourceTag=false,balanced=true,resume=false}={}) {
  const policy={balanced,resume};
  const base=adviseV1(view,policy);
  const last=view.events.at(-1);
  if (base.stop || view.requested || !last || last.author==='user' || last.invalid!==0 || !last.hasBody ||
      last.private || last.withdrawn || last.public===false ||
      !last.anchors.length || !view.seats.some(s=>s.id===last.author)) return base;
  const hits=candidates(view,last,untagged,sourceTag);
  if (!hits?.size || hits.has(base.seat)) return base;
  // Stable partition only. V1 still enforces its own task, explicit watches,
  // user requests, availability, unread materials and budgets.
  const next=adviseV1(prefer(view,hits),policy);
  if (next.task!==base.task || !hits.has(next.seat)) return base;
  const why=hits.get(next.seat)==='direct' ?
    '上轮这一席对该主题的发言被其他成员用于后续讨论。' :
    '上轮至少两位成员在同一主题下引用了这一席的同一条发言。';
  return {...next,reason:next.reason+' '+why};
}
