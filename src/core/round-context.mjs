import { check } from './errors.mjs';

// Public message numbers are one-based. Posts are append-only, including withdrawn rows.
export function sharedInput(table,command) {
  const prior=command.continueId==null?null:table.budget;
  const history=command.history??prior?.history??(prior?'current':'all');
  check(['all','recent','closing','current','focused','selected'].includes(history),'未知的补收范围。');
  const quotes=command.quotes??(command.quote==null?[]:[command.quote]);
  check(Array.isArray(quotes) && quotes.length<=8 && new Set(quotes).size===quotes.length &&
    quotes.every(n=>publicSource(table,n)),'最多引用 8 条本桌公开原话，不能重复、已撤回或来自定向投递。');
  // Repeated turns must not fetch the next page of older messages behind the preview.
  const recent=history==='recent'?structuredClone(prior?.recent??{}):undefined;
  // A user can explicitly narrow a paused discussion to just a new question
  // and its selected quotes. Earlier replies stay unread, even in this round.
  return {history,quote:quotes[0]??null,quotes,previous:prior && history!=='selected'?prior.id-1:table.posts.length,recent,
    through:table.posts.length,selection:{}};
}

export function publicSource(t,n) {
  const p=Number.isSafeInteger(n) && n>0 && t.posts[n-1];
  return !!p && !p.withdrawn && !p.private;
}

function cursor(t,key) {
  return Math.max(t.read[key]??0,t.skipped[key]??0);
}
function unread(t,key) {
  const past=new Set([...(t.received?.[key]??[]),...(t.ignored?.[key]??[])]);
  const numbers=[];
  for(let i=cursor(t,key);i<t.posts.length;i++) {
    const p=t.posts[i];
    if(!p.withdrawn && !p.private && p.author!==key && !past.has(i+1)) numbers.push(i+1);
  }
  return numbers;
}

// Choose entire public posts, never a lossy summary. Freeze this preview's
// selection. More text received during fixed-order forwarding must fit in full.
function focus(t,key,scope,waiting) {
  if(!scope.selection[key]) {
    const chosen=new Set();
    let room=t.mode==='chat'?3000:8000;
    const take=(n,required=false)=>{
      if(chosen.has(n)) return;
      const cost=t.posts[n-1].text.length+32;
      if(!required && cost>room) return;
      room-=cost;
      chosen.add(n);
    };
    // Pausing to approve the next speaker must not turn this round's
    // replies into optional history. Apply the soft budget to older posts.
    const newest=waiting.filter(n=>n<=scope.previous).reverse();
    for(const n of waiting) {
      if(n<=scope.previous) continue;
      take(n,true);
      const p=t.posts[n-1];
      if(p.author==='user') {
        for(const q of p.quotes??(p.quote?[p.quote]:[])) if(q<n && publicSource(t,q)) take(q,true);
      }
    }
    for(const kind of ['decision','closing']) for(const n of newest) {
      if(t.posts[n-1].kind===kind) take(n);
    }
    for(const n of newest) take(n);
    scope.selection[key]=chosen;
  }
  return waiting.filter(n=>n>scope.through || scope.selection[key].has(n));
}

export function contextFor(t,key,scope) {
  const waiting=unread(t,key);
  if(scope.only) {
    const n=scope.only.at(-1);
    check(scope.only.every(i=>publicSource(t,i)) && t.posts[n-1].kind==='decision' &&
      t.posts[n-1].author==='user','决定或引用已变化，请重新核对传达内容。');
    return materialRows(t,waiting,new Set(scope.only));
  }
  const history=waiting.filter(n=>n<=scope.previous);
  if(scope.history==='recent') scope.recent[key]??=history.slice(-8);
  const selected=scope.history==='all'?history:
    scope.history==='recent'?history.filter(n=>scope.recent[key].includes(n)):
    scope.history==='closing'?history.filter(n=>t.posts[n-1].kind==='closing'):[];
  const included=new Set(scope.history==='focused'?focus(t,key,scope,waiting):
    [...selected,...waiting.filter(n=>n>scope.previous)]);
  // Each unread user question in this round carries its own explicit quote.
  // Do not expand quotes recursively, or repeat one after its question was received.
  for(const n of waiting) {
    if(n<=scope.previous) continue;
    const p=t.posts[n-1];
    if(p.author==='user' && included.has(n)) for(const q of p.quotes??(p.quote?[p.quote]:[]))
      if(q<n && publicSource(t,q)) included.add(q);
  }
  return materialRows(t,waiting,included);
}

function materialRows(t,waiting,included) {
  const materials=[...included].sort((a,b)=>a-b).map(number=>{
    const p=t.posts[number-1];
    return {number,来源:p.kind==='decision'?'用户决定':p.author==='user'?'用户':p.originalSpeaker??t.names[p.author],
      正文:p.text,quote:p.quote,quotes:p.quotes,sources:p.sources};
  });
  return {materials,deferred:waiting.filter(n=>!included.has(n))};
}

export function recordReceipt(t,key,pending,accepted) {
  // Old pending envelopes always included all outstanding posts.
  if(!pending.included) {
    if(accepted) t.read[key]=t.posts.length;
    else t.skipped[key]=t.posts.length;
    return;
  }
  const start=cursor(t,key);
  const received=new Set(t.received?.[key]??[]);
  const ignored=new Set(t.ignored?.[key]??[]);
  for(const n of pending.included) {
    if(n>start && !received.has(n) && !ignored.has(n)) (accepted?received:ignored).add(n);
  }
  // Do not jump over a deferred message. Remember later receipts separately.
  let through=start;
  while(through<t.posts.length) {
    const p=t.posts[through];
    if(!p.withdrawn && !p.private && p.author!==key && !received.has(through+1) && !ignored.has(through+1)) break;
    through++;
  }
  if(accepted) t.read[key]=through;
  (t.received??={})[key]=[...received].filter(n=>n>t.read[key]);
  (t.ignored??={})[key]=[...ignored];
}

export function minutes(t) {
  const groups=[];
  let group;
  for(const [i,p] of t.posts.entries()) {
    if(p.withdrawn || p.private) continue;
    if(p.kind==='meetingQuestion' || p.author==='user' && (!['interjection','decision'].includes(p.kind) || p.announced && !group)) {
      const source=p.kind==='meetingQuestion'?(p.originalSpeaker??t.names[p.author])+' · 短会提问\n':'';
      group={number:i+1,question:source+p.text,entries:[]};
      groups.push(group);
      continue;
    }
    if(!group) continue;
    const speaker=p.author==='user'?'用户':p.originalSpeaker??t.names[p.author];
    const label={proposal:'提案',response:'回应',closing:'收尾',interjection:'补充',followup:'追问',decision:'用户决定',
      meetingReply:'短会意见',decisionReply:'决定回应',chat:'闲聊'}[p.kind]??'发言';
    // Keep exact snippets and their source. Unstructured replies stay unclassified.
    const sections=p.kind==='closing'?[...p.text.matchAll(/^【(共识|分歧|待办|待定)】[ \t]*/gm)]:[];
    const add=(label,text)=>group.entries.push({number:i+1,speaker,label,text:text.trim()});
    if(!sections.length) add(label,p.text);
    else {
      if(sections[0].index>0) add(label,p.text.slice(0,sections[0].index));
      sections.forEach((m,j)=>add(m[1],p.text.slice(m.index+m[0].length,sections[j+1]?.index)));
    }
  }
  return groups;
}
