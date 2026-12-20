import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EditLedger } from '../src/core/edit-ledger.mjs';
import { checkBatchReady } from '../src/core/batch-evidence.mjs';
import { identity } from '../src/core/session-wire.mjs';

// In-memory desktop records only. No filesystem or Git operations.
const root=path.resolve('artifacts','fixture','A'),other=root+'-other';
const oid=n=>n.toString(16).padStart(40,'0');
const commit=(n,...files)=>({id:oid(n),files});
function fixture(test) {
  const db=new DatabaseSync(':memory:');
  test.after(()=>db.close());
  new EditLedger(db,()=>{});
  db.exec('CREATE TABLE session_tables(peer TEXT PRIMARY KEY,data TEXT NOT NULL)');
  const seats=[root,other].map((cwd,i)=>({harness:'codex',id:String(i),cwd}));
  const t={peer:'here',seats,posts:[]};
  const batch={id:'active',peer:t.peer,root,writerStamp:'dir',stamp:'git',
    base:oid(0),taskBranch:'refs/heads/codex/yt-task-active'};
  const unresolved=new Map(),running=new Map();
  const rows=db.prepare('INSERT INTO edit_groups VALUES(?,?,?,?)');
  let next=0;
  const group=(files,evidence,patch={})=>{
    const g={id:String(++next),peer:t.peer,root,batchId:batch.id,done:true,
      base:{stamp:batch.stamp,branch:batch.taskBranch,head:batch.base},
      files,evidence,commits:evidence.map(c=>c.id),...patch};
    rows.run(g.id,g.peer,Number(g.done),JSON.stringify(g));
  };
  const save=desk=>db.prepare('INSERT OR REPLACE INTO session_tables VALUES(?,?)')
    .run(desk.peer,JSON.stringify(desk));
  const check=(action='start',commits=[])=>checkBatchReady(db,t,batch,action,{commits},unresolved,running);
  return {t,batch,unresolved,running,group,save,check};
}

test('every commit and every released file must be covered, even after many checkpoints and a split handover',t=>{
  const {group,check}=fixture(t);
  const commits=Array.from({length:45},(_,i)=>commit(i+1,'甲'));
  commits.push(commit(46,'甲','文件 B'),commit(47,'文件 B'));
  for(let i=0;i<44;i++) group(['甲'],[commits[i]]);
  group(['甲'],commits.slice(44,46));
  group(['文件 B'],[],{batchId:'old'});
  assert.throws(()=>check('finish',commits),/未核实交接/);
  group(['文件 B'],commits.slice(45));
  assert.equal(check('finish',commits),undefined);
  assert.throws(()=>check('finish',[commit(99,'私下存档'),...commits]),/未核实交接/);
  assert.throws(()=>check('finish',commits.slice(1)),/交接记录/);
  assert.throws(()=>check('cancel'),/交接记录/);
});

test('an edit row outside the batch cannot authorize a commit and an unrelated row does not block it',t=>{
  const {group,check}=fixture(t),a=commit(1,'x');
  group(['x'],[a],{batchId:'earlier'});
  group(['x'],[a],{batchId:undefined});
  assert.throws(()=>check('finish',[a]),/未核实交接/);
  group(['x'],[a]);
  check('finish',[a]);
  assert.throws(()=>check('finish',[{...a,files:['x','y']}]),/未核实交接/);
  assert.throws(()=>check('finish',[a,commit(2)]),/空提交/);
});

test('validate repository, desk, branch, start revision and evidence against the full commit range',t=>{
  const a=commit(1,'x');
  for(const patch of [{root:other},{peer:'copied'},{commits:[]},{evidence:[]},
    {base:{stamp:'git',branch:'refs/heads/main',head:oid(0)}},
    {base:{stamp:'different',branch:'refs/heads/codex/yt-task-active',head:oid(0)}},
    {base:{stamp:'git',branch:'refs/heads/codex/yt-task-active',head:a.id}}]) {
    const {group,check}=fixture(t);
    group(['x'],[a],patch);
    assert.throws(()=>check('finish',[a]),/交接记录/);
  }
});

test('guard all branch transitions against live writers, interrupted receipts and unreleased grants across desks',t=>{
  const {check,unresolved,running,save,group}=fixture(t);
  const ticket={item:{cwd:other},writer:{root}};
  const expectBlocked=()=>{
    for(const op of ['start','finish','cancel','cleanup']) assert.throws(()=>check(op),/回执/);
  };
  unresolved.set('seat',{ticket});
  expectBlocked();
  unresolved.clear();
  running.set('m',{hooks:{job:ticket}});
  expectBlocked();
  running.clear();
  save({peer:'other',executions:[ticket]});
  expectBlocked();
  save({peer:'other',pending:{item:{cwd:path.join(root,'nested')}}});
  expectBlocked();
  save({peer:'other',executions:[{item:{cwd:root},writer:{root:other}}]});
  group(['x'],[],{root:other,done:false,peer:'other'});
  check();
  group(['y'],[],{done:false,peer:'other'});
  assert.throws(()=>check('start'),/未交接/);
  assert.throws(()=>check('cleanup'),/未交接/);
});

test('open requests and submitted deliveries survive a failed wake, including a different desk',t=>{
  const {check,save}=fixture(t);
  const d={id:'D-1-1',from:2,to:3,state:'open',woken:{request:1}};
  const desk={peer:'other',boardBindings:{1:{root}},dependencies:[d]};
  save(desk);
  assert.throws(()=>check(),/另一张桌.*依赖/);
  d.state='submitted';
  save(desk);
  assert.throws(()=>check('cleanup'),/另一张桌.*依赖/);
  d.state='resolved';
  save(desk);
  check();
  d.state='open';
  desk.boardBindings[1].root=other;
  save(desk);
  check();
});

test('only dispatched R numbers affect a batch, using target paths and the requester instead of the seat alone',t=>{
  const {check,t:desk}=fixture(t);
  const [a,b]=desk.seats.map(identity);
  const r={id:'R-001',from:'user',to:a,toRoot:'dir',used:0,status:'open',versions:[]};
  desk.requests=[r];
  check();
  r.used=1;
  const work={kind:'dispatch',requestId:r.id,delivery:{root:other}};
  desk.posts.push({work});
  check();
  work.delivery={root};
  r.to=b;r.toRoot='other';
  assert.throws(()=>check(),/R-001/);
  r.status='cancelled';
  check();
  r.status='submitted';
  desk.posts=[];
  r.versions=[{root}];
  assert.throws(()=>check(),/R-001/);
  r.versions=[{root:other}];
  check();
  r.from=a;
  assert.throws(()=>check(),/R-001/);
  r.status='accepted';
  check();
});
