// A report is private by default. Coordination can forward only a bound
// delivery line, never the body, raw tool output or a file.
import {check} from './errors.mjs';
import {digest} from './session-wire.mjs';
import {nextRequestId} from './round-requests.mjs';
import {git,requireEditRepo,editHistory} from './edit-git.mjs';

export const currentCall=(p,no)=>p.calls.findLast(c=>c.step===no && !c.invalid);
export const owner=(p,no)=>p.spec.steps.find(s=>s.no===no);
export const currentCard=p=>p?.outcomes?.at(-1);
export const currentPacket=(p,no)=>currentCall(p,no)?.packet;
export const members=p=>p.spec.members.filter(m=>m.cap>0);
export const numberFor=(p,no)=>p.numbers?.[no];
export const versionFor=(p,no)=>p.calls.filter(c=>c.step===no && c.input>(p.retiredThrough?.[no]??0)).length+1;
export const latestFeedback=(p,no)=>p.feedback?.[no]??'';
export function allocateNumbers(t,p) {
  p.numbers??={};
  for(const step of p.spec.steps) p.numbers[step.no]??=nextRequestId(t);
}

export function logChange(p,text) {
  p.events.push({at:Date.now(),text});
  p.revision++;
}

export function invalidate(p,ids) {
  const affected=new Set(ids);
  for(let n=0;n<p.spec.steps.length;n++)
    for(const step of p.spec.steps) if(step.after.some(k=>affected.has(k))) affected.add(step.no);
  for(const call of p.calls) {
    if(affected.has(call.step) || affected.has(call.coord?.source) || affected.has(call.coord?.consumer)) call.invalid=true;
  }
  if(p.externalChecks)p.externalChecks=p.externalChecks.filter(r=>!affected.has(r.source)&&!affected.has(r.consumer));
  if(affected.size) supersede(p);
  return affected;
}

export function supersede(p) {
  const card=currentCard(p);
  if(card && !['repair','superseded'].includes(card.state)) {
    card.previousState=card.state;
    card.state='superseded';
  }
}

export function reviewFor(p,source,consumer) {
  const c=currentCall(p,source);
  if(!c?.packet || c.to===owner(p,consumer)?.to)return;
  return p.calls.findLast(j=>!j.invalid && j.coord?.role==='check' && j.coord.source===source &&
    j.coord.consumer===consumer && j.coord.input===c.input);
}

// This protocol is deliberately narrower than a native session message.
// Multi-line, ambiguous, unversioned or credentials-bearing fields stop here.
export function safeField(str,limit=600) {
  return typeof str==='string' && !!str.trim() && str.length<=limit &&
    str.isWellFormed() &&
    !/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069|｜]|【|】|--task\b|<\/?(?:USER_REQUEST|SYSTEM_MESSAGE|ADDITIONAL_METADATA)>/iu.test(str) &&
    !/[a-f\d]{64}|\b(?:bearer\s+|sk-[\w-]{12,}|gh[pousr]_[\w-]+)|(?:password|token|api[-_]?key|secret)\s*[=:]\s*\S/i.test(str);
}
function record(text) {
  const lines=text.trimEnd().split(/\r?\n/);
  const last=lines.at(-1).trim();
  if(lines.slice(0,-1).some(line=>/^\s*【(?:交付|阻塞|核验|改派|拆分|增补|先后|沿用)】/.test(line)))return;
  const tag=/^【(交付|阻塞|核验)】\s*(.+)$/.exec(last);
  if(!tag)return;
  const parts=tag[2].split(/[|｜]/).map(s=>s.trim());
  if(parts.some(s=>!safeField(s))) return;
  return {type:tag[1],parts};
}

export function packetLabel(packet) {
  return packet.id+' v'+packet.version;
}
export function packetText(packet) {
  return [packetLabel(packet),'成果　'+packet.product,'验证　'+packet.verification,'未解决　'+packet.open].join('\n');
}
export function reviewNeeded(p,s,dependencies=s.after) {
  for(const no of dependencies) {
    if(s.sequence?.includes(no))continue;
    const source=currentCall(p,no);
    if(!source?.packet || source.to===s.to)continue;
    if(p.externalChecks?.some(r=>r.source===no && r.consumer===s.no && r.input===source.input))continue;
    const r=reviewFor(p,no,s.no);
    if(!r?.passed)return {no,source,review:r};
  }
}

// Called inside the receipt transaction, after the adapter verified both the
// target and the exact text. A malformed report remains available to the user.
export function readDelivery(p,call,text,warning) {
  const {coord}=call,tag=record(text);
  if(warning)call.block=warning;
  else if(tag?.type==='阻塞' && tag.parts.length===1)call.block=tag.parts[0];
  else if(coord.role==='produce') {
    const [label,product,verification,open]=tag?.parts??[];
    if(tag?.type!=='交付'||tag.parts.length!==4||label!==packetLabel(coord))
      call.block='交付编号、版本或格式不符，未自动转发。';
    else {
      call.packet={id:coord.id,version:coord.version,product,verification,open};
      if(p.feedback)delete p.feedback[call.step];
    }
  } else if(coord.role==='check') {
    const [label,decision,reason]=tag?.parts??[];
    const source=currentCall(p,coord.source);
    if(!source?.packet || source.input!==coord.input || packetLabel(source.packet)!==packetLabel(coord) ||
      call.to!==owner(p,coord.consumer)?.to || tag?.type!=='核验' || tag.parts.length!==3 ||
      label!==packetLabel(coord) || !['通过','返修'].includes(decision))
      call.block='核验未明确对应本版或格式有误，等你核对。';
    else {
      call.reason=reason;
      if(decision==='通过')call.passed=Date.now();
      else if((p.reworks?.[coord.source]??0)>=1)call.block='同一项再次要求返修，请用户处理。'+reason;
      else {
        call.repair=Date.now();
        (p.reworks??={})[coord.source]=1;
        (p.feedback??={})[coord.source]=reason;
        invalidate(p,[coord.source]);
      }
    }
  }
  const outcome=call.block?'暂停 · '+call.block:call.passed?'需求方核验通过 · '+call.reason:
    call.repair?'需求方要求返修 · '+call.reason:'已登记交付';
  logChange(p,packetLabel(coord)+' · '+outcome);
}

export function reportFor(t,c) {
  return t.posts.findLast(post=>post.private && !post.withdrawn && post.kind==='report' &&
    post.replyTo===c.input && post.author===c.to);
}

const reviewable=card=>card && ['due','shelved','passed'].includes(card.state);
const oid=/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const incomplete='交接文件或提交证据不完整，请单独核对各笔提交。';

// Version metadata is reconstructed on demand, never written into the saved
// card. A superseded delivery can contribute a commit, never an approval.
function deliveredEdits(d) {
  return d.db.prepare('SELECT data FROM edit_groups WHERE peer=? AND done=1 ORDER BY rowid')
    .all(d.table.peer).map(row=>JSON.parse(row.data));
}
function revisions(t,p,part,edits) {
  const result=[];
  const end=t.posts[part.input-1]?.work;
  const packet=part.id??numberFor(p,part.no);
  for(const call of p.calls.toReversed()) {
    if(call.step!==part.no || !call.input || call.input>part.input)continue;
    if(call.input<=(p.retiredThrough?.[part.no]??0))break;
    const current=call.input===part.input,post=t.posts[call.input-1],work=post?.work;
    if(work?.coopId!==p.id || work.stepNo!==part.no || work.to!==call.to || post.messageId!==call.token)break;
    // Old archives lack explicit deletion boundaries. Do not splice two
    // different task definitions together just because the number matches.
    if(!current && ['goal','scope','acceptance'].some(k=>work[k]!==end?.[k]))break;
    if(!current && (!reportFor(t,call) || call.block || (call.coord &&
      (call.coord.role!=='produce' || !call.packet || call.packet.id!==packet))))continue;
    const groups=edits.filter(g=>g.task===call.token && g.inputNumber===call.input);
    // A demand-side review can request repairs before any card exists. For
    // user-requested repairs, also retain the earlier snapshot as evidence.
    const saved=current?part:p.outcomes?.flatMap(card=>card.parts).find(r=>r.no===part.no && r.input===call.input);
    const commits=saved?.commits??[...new Set(groups.flatMap(g=>g.commits??[]))];
    if(commits.length)result.push({input:call.input,version:call.version??1,commits,groups,saved});
  }
  return result.reverse();
}

export function outcomeView(d,p) {
  const card=currentCard(p);
  if(!reviewable(card))return card;
  const edits=deliveredEdits(d);
  return {...card,parts:card.parts.map(part=>({...part,
    revisions:revisions(d.table,p,part,edits).map(({input,version,commits})=>({input,version,commits}))
  }))};
}
export function archivedPlan(t,c) {
  const p=t.coopHistory?.find(h=>h.id===c.archive),card=currentCard(p);
  check(reviewable(card) && card.plan===p.id && card.stamp===c.card && card.version===c.version,
    '没有找到对应的已结束计划和最终成果，请重新打开。');
  return p;
}

// A task can release files out of commit order. Determine the actual range
// from the commit graph, then prove every touched path on the first-parent
// chain. Even a reverted third-party change must not enter the comparison.
function netRange(root,changes) {
  const ids=[...changes.keys()];
  check(ids.length>0 && ids.length<=512,'累计差异需要 1 至 512 笔已核实的提交，请逐笔查看。');
  const message='无法核实连续的提交历史，请逐笔查看。';
  const first=ids.length===1?ids[0]:git(root,['merge-base','--octopus',...ids],{message}).trimEnd();
  const last=ids.length===1?ids[0]:git(root,['merge-base','--independent',...ids],{message}).trimEnd();
  check(changes.has(first) && changes.has(last),message);
  const base=git(root,['rev-parse','--verify',first+'^'],{message}).trimEnd();
  const files=new Set([...changes.values()].flatMap(s=>[...s]));
  const names=new Set([...files].map(f=>f.toLowerCase()));
  // Git also matches descendants of a literal path that became a directory.
  const parents=file=>file.split('/').slice(0,-1).map((_,i,parts)=>parts.slice(0,i+1).join('/'));
  const dirs=new Set([...names].flatMap(parents));
  const overlaps=file=>{
    const name=file.toLowerCase();
    return names.has(name) || dirs.has(name) || parents(name).some(dir=>names.has(dir));
  };
  const seen=new Set();
  for(const row of editHistory(root,base,last)) {
    const expected=changes.get(row.id);
    if(expected) {
      check(expected.size===row.files.length && row.files.every(f=>expected.has(f)),incomplete);
      seen.add(row.id);
    } else check(!row.files.some(overlaps),
      '期间有其他提交改过同一文件，无法单独计算本任务的累计差异，请逐笔查看。');
  }
  check(seen.size===ids.length,message);
  return {from:base,to:last,files:[...files]};
}

// The caller selects a card, task and optional delivery. Only ledger data
// supplies paths and object IDs. Neither patches nor worktree bytes are saved.
export function outcomeDiff(d,c) {
  const t=d.table,p=c.archive!=null?archivedPlan(t,c):t.coop,card=currentCard(p);
  check(reviewable(card) && c.card===card.stamp && card.version===c.version,
    '只能查看当前成果版本的差异。');
  const part=card.parts.find(r=>r.no===c.no),call=currentCall(p,c.no);
  check(part && call && call.input===part.input && !call.invalid,'此提交不属于本版交付。');
  const all=c.cumulative===true,changes=new Map();
  check(!all || (c.commit==null && c.input==null),'累计差异不能指定单笔提交。');
  check(!all || part.commits?.length,'本版没有可核实的提交，只能逐笔查看此前交付。');
  let repo;
  for(const rev of revisions(t,p,part,deliveredEdits(d))) {
    if(!all && rev.input!==(c.input??part.input))continue;
    for(const id of rev.commits) {
      if(!all && id!==c.commit)continue;
      check(oid.test(id),incomplete);
      const files=new Set();
      for(const g of rev.groups.filter(g=>g.commits?.includes(id))) {
        repo??=g;
        check(g.root===repo.root && g.base?.stamp && g.base.stamp===repo.base.stamp &&
          g.base.branch===repo.base.branch,'交付来自不同仓库或分支，请逐笔查看。');
        const evidence=g.evidence?.find(e=>e.id===id);
        check(evidence?.files?.length,incomplete);
        for(const f of g.files)if(evidence.files.includes(f))files.add(f);
      }
      check(files.size && !changes.has(id),incomplete);
      if(rev.saved) {
        const expected=rev.saved.changes?.find(r=>r.id===id)?.files;
        check(expected?.length===files.size && expected.every(f=>rev.saved.files.includes(f)&&files.has(f)),incomplete);
      }
      changes.set(id,files);
    }
  }
  check(repo && changes.size,'此提交不属于本版交付。');
  const {root}=repo;
  check(requireEditRepo(root).stamp===repo.base.stamp,'仓库或交接记录已变化。');
  const [id]=changes.keys();
  const {from,to,files}=all?netRange(root,changes):{from:id+'^',to:id,files:[...changes.get(id)]};
  const diff=git(root,['-c','core.quotePath=false','diff','--no-ext-diff','--no-textconv','--no-renames',
    from,to,'--',...files.map(f=>':(literal)'+f)],{message:'无法读取对应提交，可能已清理或差异过大。'});
  check(diff.length<=200000,'差异超过 20 万字，请在原仓库查看。');
  check(all || diff,'没有可显示的文本差异，请在原仓库查看。');
  return {diff:diff||'首交至本版的改动已相互抵消，无净变化。',id:to};
}

export function cardParts(d,p) {
  const t=d.table;
  const edits=d.db.prepare('SELECT data FROM edit_groups WHERE peer=? ORDER BY rowid').all(t.peer)
    .map(row=>JSON.parse(row.data));
  return p.spec.steps.map(s=>{
    const c=currentCall(p,s.no),reply=reportFor(t,c);
    const linked=edits.filter(g=>g.task===c.token && g.inputNumber===c.input);
    const files=[...new Set(linked.flatMap(g=>g.files))];
    const commits=[...new Set(linked.flatMap(g=>g.commits??[]))];
    return {no:s.no,by:t.names[s.to],goal:s.goal,input:c.input,version:c.packet?.version??c.version??1,
      id:c.packet?.id,product:c.packet?.product??reply?.text??'请核对原回报',
      verification:c.packet?.verification??'未单列验证结果，请核对原回报。',
      open:c.packet?.open??c.block??reply?.commandNotice??'未单列',files,commits,
      changes:commits.map(id=>({id,files:[...new Set(linked.flatMap(g=>g.files.filter(f=>
        g.evidence?.some(e=>e.id===id && e.files.includes(f))))) ]})),
      approved:c.accepted,reviewedBy:p.calls.filter(r=>!r.invalid&&r.passed&&r.coord?.input===c.input)
        .map(r=>t.names[r.to])};
  });
}

// Delivery is a local snapshot. It has no effect on Git, manual requests,
// outstanding locks, the initial approval, or any native authorization.
export function produceCard(d,p,rows) {
  if(!p||p.stage!=='active'||!rows.length||rows.some(r=>!r.complete) || d.table.executions?.length)return;
  const t=d.table;
  const tasks=new Set(p.calls.map(c=>c.token));
  if(d.edits.open().some(g=>g.peer===t.peer&&tasks.has(g.task)))
    return '还有未交接的文件，请核对编辑权后生成成果。';
  if(t.dependencies?.some(x=>!['resolved','cancelled'].includes(x.state) &&
    p.calls.some(c=>c.input && [x.from,x.to].includes(c.input))))
    return '仍有未结束的任务依赖，请核对后再交付。';
  const parts=cardParts(d,p);
  const stamp=digest([p.id,p.spec.goal,p.spec.leader,parts]);
  if(currentCard(p)?.stamp===stamp && !['repair','superseded'].includes(currentCard(p).state))return;
  const card={stamp,plan:p.id,goal:p.spec.goal,leader:t.names[p.spec.leader],after:t.posts.length,
    version:(p.outcomes?.length??0)+1,state:'due',time:Date.now(),parts};
  (p.outcomes??=[]).push(card);
  logChange(p,'成果 v'+card.version+' · 等你最终验收');
}

export function settleOutcome(p,c) {
  const card=currentCard(p);
  check(card && c.card===card.stamp && c.version===card.version && ['due','shelved'].includes(card.state),
    '成果版本或状态已变化，请重新核对。');
  check(['pass','shelve','repair'].includes(c.action),'请选择通过、搁置或返修。');
  if(c.action==='repair') {
    check(card.parts.some(part=>part.no===c.no) && safeField(c.feedback,500),'请选择返修项并填写一行不超过 500 字的意见。');
    (p.feedback??={})[c.no]=c.feedback.trim();
    card.repair={no:c.no,feedback:c.feedback.trim()};
    card.state='repair';
    invalidate(p,[c.no]);
  } else {
    check(c.action!=='shelve' || card.state==='due','本版已搁置。');
    card.state=c.action==='pass'?'passed':'shelved';
  }
  card.decided=Date.now();
  logChange(p,'成果 v'+card.version+' · '+(c.action==='pass'?'用户最终验收通过，未执行合并':
    c.action==='repair'?'用户要求返修任务 '+c.no+'，下游重新核对':'用户暂时搁置'));
}
