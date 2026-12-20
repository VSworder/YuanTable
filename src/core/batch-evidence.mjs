import path from 'node:path';
import { check } from './errors.mjs';
import { contains } from './round-executions.mjs';
import { identity } from './session-wire.mjs';

// A seat's original directory can differ from the task's approved target.
// Prefer the recorded writer/delivery. Legacy records only have the seat.
function checkDesk(t, touches, own) {
  const cwd=key=>t.seats?.find(s=>identity(s)===key)?.cwd;
  const binding=n=>{
    const p=t.posts?.[n-1];
    return t.boardBindings?.[n] ?? p?.work?.delivery ?? {root:cwd(p?.to)};
  };
  for(const d of t.dependencies??[]) {
    if(d.state==='resolved') continue;
    // A reserved wake replaces an endpoint before the new task binds.
    // The previous endpoint remains evidence even after a failed wake.
    const tasks=[d.from,d.to,d.woken?.request,d.woken?.delivery];
    check(!tasks.some(n=>n && touches(binding(n))),own?
      d.id+' 仍有依赖或待唤醒事项，请先核对交付并结束等待。':'另一张桌在此仓库还有未结依赖，请回原桌核对。');
  }

  const requests=(t.requests??[]).filter(r=>r.status!=='accepted' && r.status!=='cancelled');
  if(!requests.length) return;
  const dispatched=new Map();
  for(const p of t.posts??[]) {
    const w=p.work;
    if(w?.kind!=='dispatch') continue;
    if(!dispatched.has(w.requestId)) dispatched.set(w.requestId,[]);
    dispatched.get(w.requestId).push(w.delivery);
  }
  for(const r of requests) {
    const attempts=dispatched.get(r.id)??[],versions=r.versions??[];
    // Merely drafting a request does not bind a delivery repository.
    if(!r.used && !attempts.length && !versions.length) continue;
    const original={root:cwd(r.to),stamp:r.toRoot};
    const source=attempts.some(d=>touches(d??original)) ||
      versions.some(v=>touches(v.root?v:original)) ||
      (!attempts.length && !versions.length && touches(original));
    const receiver=r.from!=='user' && touches({root:cwd(r.from),stamp:r.fromRoot});
    check(!source && !receiver,own?
      r.id+' 尚未结清，请先验收或取消协作请求。':'另一张桌在此仓库还有未结协作请求，请回原桌核对。');
  }
}

function checkHistory(db,batch,commits) {
  // Do not use the 40 recent rows shown on the board. A checkpoint can
  // affect several paths, which may then be handed over on different rows.
  const timeline=new Map([[batch.base,0]]);
  const remaining=new Map();
  for(const c of commits) {
    check(!timeline.has(c.id) && c.files.length,'存在重复或空提交，无法核对编辑归属。');
    timeline.set(c.id,timeline.size);
    remaining.set(c.id,new Set(c.files));
  }
  const rows=db.prepare("SELECT peer,data FROM edit_groups WHERE done=1 AND json_extract(data,'$.batchId')=?");
  const invalid='本批次的交接记录与仓库、分支或提交历史不符，请先核对。';
  for(const row of rows.iterate(batch.id)) {
    const g=JSON.parse(row.data);
    check(g.done && row.peer===batch.peer && g.peer===batch.peer && g.root===batch.root &&
      g.base?.branch===batch.taskBranch && g.base.stamp===batch.stamp && timeline.has(g.base.head) &&
      Array.isArray(g.files) && Array.isArray(g.evidence) && g.evidence.length===g.commits?.length,invalid);
    const released=new Set(g.files);
    let position=timeline.get(g.base.head);
    for(const [i,e] of g.evidence.entries()) {
      const paths=remaining.get(e.id);
      check(g.commits[i]===e.id && paths && timeline.get(e.id)>position && Array.isArray(e.files),invalid);
      position=timeline.get(e.id);
      // An A+B commit is present in both partial handovers. Each row
      // proves only its own released paths, never the whole commit.
      const covered=e.files.filter(f=>released.has(f));
      check(covered.length && covered.every(f=>paths.delete(f)),invalid);
    }
  }
  for(const [id,paths] of remaining)
    check(!paths.size,'提交 '+id.slice(0,12)+' 含本批次未核实交接的文件。请检查是否混入了其他提交。');
}

export function checkBatchReady(db,t,batch,action,snapshot,unresolved,running) {
  check(t.peer===batch.peer,'请回原桌核对协作批次。');
  const touches=target=>{
    if(batch.writerStamp && target?.stamp===batch.writerStamp) return true;
    const root=target?.root;
    return typeof root==='string' && path.isAbsolute(root) &&
      (contains(batch.root,root) || contains(root,batch.root));
  };
  const checkTicket=ticket=>{
    if(ticket) check(!touches(ticket.writer??ticket.work?.delivery??{root:ticket.item?.cwd}),
      '该仓库仍有执行任务或待核对回执，请先收尾。');
  };
  for(const {ticket} of unresolved.values()) checkTicket(ticket);
  for(const run of running.values()) checkTicket(run.pending??run.hooks?.job);
  for(const {data} of db.prepare('SELECT data FROM edit_groups WHERE done=0').iterate())
    check(!touches(JSON.parse(data)),'该仓库仍有未交接的编辑权，请回原桌核对文件与提交。');

  // Check persisted records as well. Wake suggestions and request IDs
  // are local to a desk, but changing branches affects every desk.
  const inspect=desk=>{
    checkTicket(desk.pending);
    for(const ticket of desk.executions??[]) checkTicket(ticket);
    checkDesk(desk,touches,desk.peer===batch.peer);
  };
  inspect(t);
  for(const {data} of db.prepare(`SELECT data FROM session_tables WHERE
      json_extract(data,'$.pending') IS NOT NULL OR json_array_length(data,'$.executions')>0 OR
      json_array_length(data,'$.dependencies')>0 OR json_array_length(data,'$.requests')>0`).iterate())
    inspect(JSON.parse(data));
  if(action==='finish' || action==='cancel') checkHistory(db,batch,snapshot.commits);
}
