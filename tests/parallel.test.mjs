import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate as tick} from 'node:timers/promises';
import {Rounds} from '../src/core/rounds.mjs';
import {identity} from '../src/core/session-wire.mjs';

// Each call has its own completion gate. No timer ordering is assumed.
function desk(t,{roots=['a','b','c','d']}={}) {
  const root=path.resolve(import.meta.dirname,'../artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'parallel-'));
  const items=['codex','agy','codex','agy'].map((harness,i)=>{
    const cwd=path.join(dir,roots[i]);
    fs.mkdirSync(cwd,{recursive:true});
    const file=path.join(dir,'record-'+i);
    fs.writeFileSync(file,'');
    return {id:randomUUID(),source:harness,harness,cwd,file,title:'席位'+i};
  });
  const seats=items.map(identity),calls=[],checks=[],blocked=new Set();
  const hold=(job,signal,stage,deliver,bag)=>{
    const gate=Promise.withResolvers();
    const entry={job,signal,stage,deliver,fail:gate.reject,
      finish(text){deliver(text);gate.resolve();}};
    bag.push(entry);
    signal.addEventListener('abort',()=>gate.reject(Error('取消')),{once:true});
    return gate.promise;
  };
  const wire={connected:true,close(){},list:()=>({items,errors:[]}),checkQueue(){},
    pin:s=>({writer:s.id===items[2].id,version:1}),blocked:s=>blocked.has(s.id),
    send:(...args)=>hold(...args,calls),
    recover:(job,signal,deliver)=>hold(job,signal,null,deliver,checks)};
  let db,round,peer;
  const cmd=(op,args)=>round.command({op:'round.'+op,peer,...args});
  const restart=(edit=null)=>{
    round?.close();
    db?.close();
    db=new DatabaseSync(path.join(dir,'tables.sqlite'));
    if(edit) {
      const data=JSON.parse(db.prepare('SELECT data FROM session_tables WHERE peer=?').get(peer).data);
      edit(data);
      db.prepare('UPDATE session_tables SET data=? WHERE peer=?').run(JSON.stringify(data),peer);
    }
    round=new Rounds(db,dir,()=>{},wire);
    cmd('list');
    if(peer) return cmd('open');
    peer=cmd('create',{title:'并行验收',seats}).peer;
    cmd('mode',{mode:'execute'});
  };
  const task=i=>({kind:'task',to:seats[i],goal:'内部任务'+i,scope:'读取',acceptance:'结果'+i});
  const preview=(i,work=task(i))=>cmd('preview',{work});
  const send=({token})=>cmd('send',{token,acceptWork:true,acceptQueue:true});
  const start=i=>send(preview(i));
  const state=()=>cmd('status');
  t.after(()=>{
    round?.close();
    db?.close();
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
  });
  restart();
  return {dir,items,seats,calls,checks,cmd,peer,restart,task,preview,send,start,state,blocked};
}

test('审批不阻塞另两席，逐次授权，乱序回报按任务归属，私有内容不进入讨论',async t=>{
  const {calls,cmd,start,preview,send,state,seats}=desk(t);
  start(0);
  calls[0].stage('等待原窗口审批');
  const b=preview(1);
  assert.throws(()=>cmd('send',{token:b.token}),/确认/);
  assert.throws(()=>send(b),/核对/);
  assert.equal(calls.length,1);
  start(1);
  start(2);
  const ids=calls.map(c=>c.job.messageId);
  assert.equal(new Set(ids).size,3);
  assert.equal(cmd('recent')[0].status,'执行中');
  assert.deepEqual(cmd('recent')[0].issues.map(r=>[r.kind,r.number]),[['running',1],['running',2],['running',3]]);
  assert.deepEqual(state().executions.map(r=>r.inputNumber),[1,2,3]);
  assert.match(state().executions[0].phase,/审批/);
  assert.throws(()=>cmd('mode',{mode:'topic'}),/执行/);
  assert.throws(()=>cmd('list'),/执行/);
  assert.throws(()=>cmd('stop'),/指定/);
  assert.throws(()=>cmd('recover',{messageId:ids[0]}),/仍在运行/);
  assert.throws(()=>cmd('dismiss',{checked:ids[1]}),/核对/);
  assert.throws(()=>preview(1),/正在执行/);
  const other=preview(3);
  calls[2].finish('答复2');await tick();
  assert.equal(state().active,true);
  assert.deepEqual(cmd('work').reports.map(r=>r.pending),[true,true,false]);
  send(other); // A reply arrived during preview; the new input is post #5.
  assert.equal(calls[3].job.inputNumber,5);
  assert.deepEqual(state().executions.map(r=>r.key),[seats[0],seats[1],seats[3]]);
  for(const i of [3,1,0]) calls[i].finish('答复'+i);
  await tick();
  assert.deepEqual(state().posts.filter(p=>p.replyTo).map(p=>p.replyTo),[3,5,2,1]);
  assert.deepEqual(cmd('work').reports.map(r=>r.reply),['答复0','答复1','答复2','答复3']);
  assert(!state().active && !state().pending);
  assert.throws(()=>calls[1].deliver('重复答复'),/失效/);
  assert.doesNotMatch(JSON.stringify(cmd('minutes')),/内部任务|答复[0-3]/);
  cmd('mode',{mode:'topic'});
  send(cmd('preview',{text:'公开问题',order:[seats[0]]}));
  assert.doesNotMatch(calls.at(-1).job.prompt,/内部任务|答复[0-3]/);
  calls.at(-1).finish('公共答复');
  await tick();
});

test('只停止指定席位，拒绝过期命令，放弃回执只撤回对应输入，其他席位继续可用',async t=>{
  const {calls,cmd,start,state,restart}=desk(t);
  start(2);start(0);
  const [a,b]=calls, messageId=a.job.messageId;
  a.stage('排队中',{turn:'turn-a',queueId:'queue-a'});
  assert.throws(()=>cmd('stop',{messageId:randomUUID()}),/变化/);
  assert.throws(()=>cmd('stop',{messageId,peer:'other'}),/没有/);
  cmd('stop',{messageId});
  await tick();
  assert.ok(a.signal.aborted && !b.signal.aborted);
  assert.throws(()=>a.deliver('迟到'),/abort/i);
  assert.equal(cmd('inspect',{messageId}).queueId,'queue-a');
  assert.throws(()=>cmd('dismiss',{messageId,checked:b.job.messageId}),/核对/);
  cmd('dismiss',{checked:messageId});
  assert.equal(state().posts[0].withdrawn,true);
  assert(!state().posts[1].withdrawn);
  start(2);
  assert.throws(()=>cmd('stop',{messageId}),/变化/);
  assert(!calls[2].signal.aborted);
  b.finish('仍然有效');calls[2].finish('新答复');
  await tick();
  assert(!restart().pending);
  assert.deepEqual(cmd('work').reports.map(r=>r.reply),['仍然有效','新答复']);
});

test('多笔中断后分别核对，跨桌锁继续生效，核对失败和迟到回报不重发',async t=>{
  const {cmd,peer,start,state,restart,calls,checks,preview}=desk(t);
  start(0);start(2);
  const [a,b]=calls.map(x=>x.job.messageId);
  calls[1].stage('已排队',{queueId:'q',turn:'t'});
  const restored=restart();
  await tick();
  assert.ok(!restored.active && restored.pending);
  assert.equal(restored.executions.length,2);
  assert.deepEqual(cmd('recent')[0].issues.map(r=>[r.kind,r.number]),[['execution',1],['execution',2]]);
  assert.equal(cmd('recent')[0].status,'待核对');
  assert.equal(cmd('inspect',{messageId:b}).turn,'t');
  assert.throws(()=>cmd('recover'),/指定/);
  const copy=cmd('copy',{title:'副桌'}).peer;
  cmd('mode',{peer:copy,mode:'execute'});
  assert.throws(()=>cmd('preview',{peer:copy,work:calls[0].job.work}),/另一张桌/);
  cmd('open',{peer});
  cmd('recover',{messageId:b});
  cmd('recover',{messageId:a});
  assert.throws(()=>cmd('recover',{messageId:b}),/核对中/);
  checks[1].fail(Error('原窗口尚未结束'));checks[0].finish('二号核实');
  await tick();
  assert.throws(()=>preview(0),/核对/);
  assert.ok(!state().active && state().pending);
  assert.equal(state().executions[0].id,a);
  assert.match(state().executions[0].phase,/尚未结束/);
  assert.deepEqual(cmd('work').reports.map(r=>r.reply),[null,'二号核实']);
  cmd('recover',{messageId:a});
  checks[2].finish('一号核实');
  await tick();
  assert.equal(calls.length,2);
  assert.equal(checks.length,3);
  assert.ok(!restart().pending);
  assert.deepEqual(cmd('work').reports.map(r=>r.reply),['一号核实','二号核实']);
});

test('旧版单笔待核对可与新任务共存，重开时拒绝错配任务原文',async t=>{
  const {start,restart,cmd,checks,calls}=desk(t);
  start(0);
  const id=calls[0].job.messageId;
  const old=restart(data=>{
    data.pending=data.executions[0];
    delete data.executions;
    delete data.posts[0].messageId;
  });
  assert.equal(old.executions[0].id,id);
  start(1);
  calls[1].finish('新任务');
  await tick();
  cmd('recover');
  checks[0].finish('旧任务');
  await tick();
  assert.deepEqual(cmd('work').reports.map(r=>r.reply),['旧任务','新任务']);
  start(0);
  assert.throws(()=>restart(data=>{data.executions[0].inputNumber=1;}),/不匹配/);
});

test('同目录和嵌套目录拦截第二个潜在写入，独立只读和其他目录仍可并行',async t=>{
  const {start,preview,calls}=desk(t,{roots:['same','same','same','same/nested']});
  start(1);
  assert.throws(()=>preview(2),/工作区/);
  assert.throws(()=>preview(3),/工作区/);
  start(0);
  assert.equal(calls[1].job.route,'exec');
  calls[0].finish('第一席完成');
  await tick();
  start(3);
  assert.throws(()=>preview(2),/工作区/);
  for(const call of calls.slice(1)) call.finish('已完成');
  await tick();
});

test('两个编号请求交错派发，单独锁定额度、交付及阻塞，不共享回报',async t=>{
  const {cmd,task,preview,send,calls,items}=desk(t);
  for(const [n,i] of [1,2].entries()) {
    cmd('request.create',{...task(i),from:'user',limit:2});
    const requestId='R-00'+(n+1);
    const p=preview(i,{kind:'dispatch',requestId});
    // First withhold work consent, then withhold Codex queue consent.
    assert.throws(()=>cmd('send',{token:p.token,acceptWork:i===2}),/确认/);
    send(preview(i,{kind:'dispatch',requestId}));
    assert.throws(()=>preview(i,{kind:'dispatch',requestId}),/核对/);
  }
  assert.throws(()=>cmd('request.cancel',{requestId:'R-001'}),/执行/);
  fs.writeFileSync(path.join(items[2].cwd,'out.txt'),'second');
  calls[1].finish('submit R-002 v1 out.txt | 验证通过');
  calls[0].finish('blocked R-001 缺少输入');
  await tick();
  const {requests,reports}=cmd('work');
  assert.deepEqual(requests.map(r=>[r.status,r.used]),[['blocked',1],['submitted',1]]);
  assert.equal(requests[1].versions[0].path,'out.txt');
  assert.match(reports[0].reply,/R-001/);
  assert.match(reports[1].reply,/R-002/);
});

test('两席共用暂停轮的次数和截止时间，恢复不多扣额度',async t=>{
  const {cmd,start,state,send,calls,checks,seats}=desk(t);
  cmd('mode',{mode:'topic'});
  send(cmd('preview',{text:'上下文',order:[seats[0]],strategy:'dynamic',limit:3}));
  calls[0].finish('发言');
  await tick();
  const base=state().budget;
  cmd('mode',{mode:'execute'});
  start(0);start(2);
  assert.equal(state().budget.deadline,base.deadline);
  assert.equal(state().budget.used,3);
  assert.ok(state().budget.ended);
  calls[1].fail(Error('中断'));calls[2].finish('答复2');
  await tick();
  cmd('recover');
  checks[0].finish('答复1');
  await tick();
  assert.equal(state().budget.used,3);
  assert.equal(calls.length,3);
});

test('固定顺序每席重新计十分钟，超时停转后仅核对回执，不重发或扣次数',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const {cmd,calls,checks,send,state,seats}=desk(t);
  cmd('mode',{mode:'topic'});
  send(cmd('preview',{text:'长讨论',order:[seats[1],seats[0],seats[1]],strategy:'fixed',roundMinutes:60}));
  const deadline=Date.now()+60*60000;
  t.mock.timers.tick(9*60000);
  calls[0].finish('第一席');await tick();
  assert.equal(state().budget.deadline,deadline);
  t.mock.timers.tick(600000-1);
  assert.equal(calls[1].signal.aborted,false);
  t.mock.timers.tick(1);await tick();
  assert.ok(calls[1].signal.aborted && !state().active && state().pending);
  assert.throws(()=>calls[1].deliver('迟到的回答'));
  cmd('recover');
  t.mock.timers.tick(600000-1);
  assert.equal(checks[0].signal.aborted,false);
  t.mock.timers.tick(1);await tick();
  assert.ok(checks[0].signal.aborted && state().pending);
  cmd('recover');
  checks[1].finish('已核实的第二席');await tick();
  assert.ok(!state().pending && !state().active);
  assert.equal(state().budget.used,2);
  assert.equal(state().budget.deadline,deadline);
  assert.equal(calls.length,2);
});
test('不限整轮仍限制单席等待，暂停时插入任务取十分钟与剩余时间较短者',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  for(const {roundMinutes,wait,work,finish} of [
    {roundMinutes:0,wait:600000,work:false},
    {roundMinutes:0,wait:600000,work:true},
    {roundMinutes:30,wait:60000,work:true},
    {roundMinutes:30,wait:60000,work:false},
    {roundMinutes:30,wait:600000,work:true,finish:true}
  ]) {
    const {cmd,calls,send,start,state,seats}=desk(t);
    cmd('mode',{mode:'topic'});
    send(cmd('preview',{text:'两席',order:[seats[1],seats[0]],strategy:'dynamic',roundMinutes}));
    calls[0].finish('第一席');await tick();
    const {id,deadline}=state().budget;
    t.mock.timers.tick(29*60000);
    if(work) {
      if(finish) cmd('finish',{continueId:id});
      cmd('mode',{mode:'execute'});
      start(0);
    } else send(cmd('preview',{continueId:id}));
    t.mock.timers.tick(wait-1);
    assert.equal(calls[1].signal.aborted,false);
    t.mock.timers.tick(1);await tick();
    assert.ok(calls[1].signal.aborted && state().pending && !state().active);
    assert.equal(state().budget.deadline,deadline);
    assert.equal(state().budget.used,finish?1:2);
    assert.equal(calls.length,2);
  }
});
test('核对和放弃后迟到的旧回调不能串入新任务，单席异常在回报中可追溯',async t=>{
  const {start,calls,cmd,checks,state}=desk(t);
  start(0);start(1);
  calls[0].fail(Error('连接中断'));
  calls[1].fail(Error('投递前连接已断开'));
  await tick();
  assert.equal(state().executions.length,1);
  assert.match(cmd('work').reports[1].note,/投递前连接已断开/);
  cmd('recover');
  assert.throws(()=>calls[0].deliver('迟到的答复'),/失效/);
  checks[0].fail(Error('暂时没有答复'));
  await tick();
  cmd('dismiss',{checked:calls[0].job.messageId});
  start(0);
  assert.throws(()=>checks[0].deliver('上轮的核对结果'),/失效/);
  calls[2].finish('新任务有效答复');
  await tick();
  assert.deepEqual(cmd('work').reports.map(r=>r.reply),[null,'新任务有效答复']);
  assert.match(cmd('work').reports[0].note,/投递前连接已断开/);
  assert.equal(state().pending,false);
});
