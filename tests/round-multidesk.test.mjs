import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate as tick} from 'node:timers/promises';
import {Rounds} from '../src/core/rounds.mjs';
import {identity} from '../src/core/session-wire.mjs';
import {TaskNotices} from '../src/core/task-notices.mjs';

// Native turns finish at explicit gates. A delivered result, completion of the
// transport, and the receipt that advances a queued pin are distinct events.
function fixture(t,configure=()=>{}) {
  const root=path.resolve(import.meta.dirname,'../artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'multidesk-'));
  const items=['codex','agy','codex','agy'].map((harness,i)=>{
    const cwd=path.join(dir,'work-'+i),file=path.join(dir,'log-'+i);
    fs.mkdirSync(cwd);
    fs.writeFileSync(file,'');
    return {id:randomUUID(),harness,source:harness,cwd,file,title:'同名会话'};
  });
  configure(items);
  const keys=items.map(identity),calls=[],checks=[],events=[];
  const versions=new Map(),external=new Set();
  const pin=item=>({writer:identity(item)===keys[2],version:versions.get(identity(item))??0});
  function hold(bag,job,signal,deliver) {
    const gate=Promise.withResolvers();
    const call={job,signal,deliver,fail:gate.reject,release:gate.resolve,
      finish(text) {
        versions.set(identity(job.item),job.pin.version+1);
        deliver(text);
        gate.resolve();
      }};
    bag.push(call);
    signal.addEventListener('abort',()=>gate.reject(Error('取消')),{once:true});
    return gate.promise;
  }
  const wire={connected:true,close(){},checkQueue(){},blocked:()=>false,
    list:()=>({items,errors:[]}),pin,
    probe:item=>external.has(identity(item))?{busy:true}:{busy:false,pin:pin(item)},
    seal(job) {
      const current=pin(job.item);
      if(current.version!==job.pin.version+1) throw Error('原窗口已插话');
      return current;
    },
    send:(job,signal,phase,deliver)=>hold(calls,job,signal,deliver),
    recover:(job,signal,deliver)=>hold(checks,job,signal,deliver)};
  let db,round;
  const cmd=(op,args)=>round.command({op:'round.'+op,peer:round.table?.peer,...args});
  const state=()=>cmd('status');
  const inspect=peer=>JSON.parse(db.prepare('SELECT data FROM session_tables WHERE peer=?').get(peer).data);
  const restart=()=>{
    round?.close();
    db?.close();
    db=new DatabaseSync(path.join(dir,'rounds.sqlite'));
    round=new Rounds(db,dir,peer=>events.push(peer),wire);
    cmd('list');
  };
  const create=(title,indices=[0,1])=>cmd('create',{title,seats:indices.map(i=>identity(items[i]))}).peer;
  const open=peer=>cmd('open',{peer});
  const send=plan=>cmd('send',{token:cmd('preview',plan).token,acceptWork:true,acceptQueue:true,acceptAuto:true});
  const ask=(text,order=[0],extra)=>send({text,order:order.map(i=>identity(items[i])),...extra});
  const task=i=>send({work:{kind:'task',goal:'私下任务'+i,scope:'读取',acceptance:'结果',to:keys[i]}});
  const cancel=id=>cmd('stop',{messageId:id,waitingOnly:true});
  t.after(()=>{
    round?.close();
    db?.close();
    if(path.dirname(dir)===root) fs.rmSync(dir,{recursive:true,maxRetries:4});
  });
  restart();
  return {cmd,create,open,ask,send,task,cancel,state,restart,inspect,items,keys,wire,versions,external,calls,checks,events,
    sql:statement=>db.exec(statement)};
}

function workspace(t) {
  const f=fixture(t),{cmd,create,keys}=f;
  const peer=create('施工',[0,1,2]);
  cmd('mode',{mode:'execute'});
  const preview=(text,...indices)=>cmd('sidePreview',{text,targets:indices.map(i=>keys[i])});
  const confirm=review=>cmd('sideSend',{token:review.token,confirmed:true});
  const talk=(text,...indices)=>confirm(preview(text,...indices));
  const pause=paused=>cmd('dispatchPause',{confirmed:true,paused});
  return {...f,peer,preview,confirm,talk,pause};
}

test('全部暂停 · 钩子尚在登记时，先暂停又立刻恢复也不能发出旧任务',async t=>{
  const {cmd,wire,calls,keys,ask,state,task,pause}=workspace(t);
  cmd('mode',{mode:'topic'});
  ask('预算内讨论',[0],{strategy:'dynamic',limit:2});
  calls[0].finish('回复');await tick();
  cmd('mode',{mode:'execute'});
  const gate=Promise.withResolvers();
  wire.access={hook:()=>({revision:'test',installed:true})};
  t.mock.method(TaskNotices.prototype,'start',()=>gate.promise);
  task(1);
  assert.equal(state().executions.length,1);
  pause(true);
  pause(false);
  gate.resolve();await tick();
  assert.equal(calls.length,1);
  assert.equal(state().budget.used,1);
  assert.equal(state().pending,false);
  assert.ok(state().budget.paused);
  assert.equal(cmd('work').reports.length,0);
});

test('执行聊天 · 切模式再切回不再认可旧名单，未确认或错桌都不能投递',t=>{
  const {cmd,preview,confirm,calls}=workspace(t);
  const old=preview('未发问题');
  cmd('mode',{mode:'chat'});cmd('mode',{mode:'execute'});
  assert.throws(()=>confirm(old),/失效/);
  const current=preview('新问题');
  assert.throws(()=>cmd('sideSend',{token:current.token,confirmed:false}),/失效/);
  assert.throws(()=>cmd('sideSend',{peer:'wrong',token:preview('再次核对').token,confirmed:true}),/核对/);
  assert.equal(calls.length,0);
});

test('执行聊天 · 空闲席每人一次，只给本条，先回的答复不能改变其他席的材料',async t=>{
  const {task,preview,confirm,calls,keys,state,cmd,inspect,peer}=workspace(t);
  task(0);
  const offer=preview('界面怎么摆？');
  assert.deepEqual(offer.targets.map(x=>x.key),[keys[1],keys[2]]);
  assert.deepEqual(offer.skipped.map(x=>x.key),[keys[0]]);
  assert.equal(calls.length,1);
  const result=confirm(offer);
  assert.equal(result.executions.length,1);
  assert.equal(result.sideChats.length,2);
  assert.equal(result.posts.length,2);
  assert.equal(result.posts[1].batchId,offer.batchId);
  for(const {job} of calls.slice(1)) {
    assert.match(job.prompt,/执行中闲聊/);
    assert.ok(!job.prompt.includes(job.messageId) && job.prompt.includes('界面怎么摆？'));
    assert.doesNotMatch(job.prompt,/私下任务|验收|另一席回答/);
    assert.deepEqual(job.included,[2]);
  }
  assert.throws(()=>confirm(offer),/失效/);
  calls[2].finish('另一席回答');await tick();
  calls[0].finish('私有任务回报');await tick();
  calls[1].finish('我的回答\n【询问】不能中断执行');await tick();
  assert.equal(state().card,undefined);
  assert.equal(state().active,false);
  assert.ok(!state().budget);
  assert.deepEqual(state().posts.slice(2).map(p=>p.replyTo),[2,1,2]);
  assert.deepEqual(cmd('work').reports.map(r=>r.reply),['私有任务回报']);
  assert.equal(inspect(peer).executions,undefined);
  cmd('mode',{mode:'topic'});
  const publicView=cmd('preview',{order:[keys[0]],text:'接着讨论'});
  assert.match(JSON.stringify(publicView.targets[0].materials),/界面怎么摆/);
  assert.doesNotMatch(JSON.stringify(publicView.targets[0].materials),/私下任务|私有任务回报/);
});

test('执行聊天 · 点名本桌忙席按问答排队，空闲席先回，执行回报不附带到闲聊',async t=>{
  const {task,talk,calls,keys,state}=workspace(t);
  task(0);
  const next=talk('点名同一个问题',0,1);
  assert.equal(next.waiting[0].key,keys[0]);
  assert.equal(next.waiting[0].kind,'chat');
  assert.equal(next.waiting[0].batchId,next.posts[1].batchId);
  assert.equal(calls.length,2);
  calls[1].finish('先行回应');await tick();
  assert.equal(state().executions.length,1);
  assert.equal(state().waiting.length,1);
  calls[0].finish('任务机密');await tick();
  assert.equal(calls.length,3,state().phase);
  assert.equal(calls[2].job.pin.version,1);
  assert.equal(calls[2].job.inputNumber,2);
  assert.doesNotMatch(calls[2].job.prompt,/先行回应|任务机密/);
  calls[2].finish('随后回应');await tick();
  assert.equal(state().posts.filter(p=>p.text==='点名同一个问题').length,1);
  assert.equal(state().posts.at(-1).replyTo,2);
  assert.equal(state().sideChats.length,0);
});

test('执行聊天 · 取消、原生私聊或权限变更不接力，外部忙碌不被自动邀请',async t=>{
  const {preview,confirm,calls,keys,state,external,task,talk,cancel,versions}=workspace(t);
  external.add(keys[1]);
  const offer=preview('只给核对的人');
  assert.deepEqual(offer.targets.map(x=>x.key),[keys[0],keys[2]]);
  external.delete(keys[1]);
  versions.set(keys[2],3);
  assert.throws(()=>confirm(offer),/变化/);
  assert.equal(calls.length,0);
  task(0);
  const wait=talk('仅排队',0);
  assert.equal(wait.posts.length,1);
  cancel(wait.waiting[0].id);await tick();
  assert.ok(!calls[0].signal.aborted);
  talk('不能接外来水位',0);
  versions.set(keys[0],2);
  calls[0].deliver('真实回复');calls[0].release();await tick();
  assert.equal(calls.length,1);
  assert.equal(state().waiting.length,0);
  assert.equal(state().posts.length,2);
});

test('执行聊天 · 共享一个问题时，单席放弃不能撤回别人的问题，重启只核对原票',async t=>{
  const {talk,peer,cmd,calls,state,restart,checks,open}=workspace(t);
  const jobs=talk('同一问题',0,2).sideChats;
  for(const call of calls) call.fail(Error('中断'));
  await tick();
  assert.equal(state().pending,true);
  restart();open(peer);
  assert.equal(state().sideChats.length,2);
  assert.deepEqual(cmd('recent')[0].issues.filter(i=>i.kind==='execution').map(i=>i.messageId),jobs.map(j=>j.messageId));
  assert.throws(()=>cmd('inspect'),/多条/);
  cmd('dismiss',{messageId:jobs[0].messageId,checked:jobs[0].messageId});
  assert.ok(!state().posts[0].withdrawn);
  cmd('recover',{messageId:jobs[1].messageId});
  checks[0].finish('已核对');await tick();
  assert.equal(state().posts.at(-1).replyTo,1);
  assert.ok(!state().pending);
  assert.equal(calls.length,2);
});

test('全部暂停 · 仅本桌撤销未发项，已投递可核对，重启不恢复授权或队列',async t=>{
  const {task,pause,talk,cmd,preview,calls,state,confirm,keys,create,ask,restart,open,peer}=workspace(t);
  task(0);
  talk('等待投递',0);
  const old=preview('等待确认',1);
  assert.throws(()=>cmd('dispatchPause',{paused:true}),/核对/);
  pause(true);await tick();
  assert.ok(state().dispatchPaused);
  assert.equal(state().waiting.length,0);
  assert.ok(!calls[0].signal.aborted);
  assert.throws(()=>task(1),/暂停/);
  assert.throws(()=>talk('不应发送',1),/暂停/);
  assert.throws(()=>cmd('mode',{mode:'chat'}),/暂停/);
  create('独立桌',[0,1]);ask('别桌明确允许',[0]);
  calls[0].finish('工作结束');await tick();
  assert.equal(calls.length,2);
  assert.equal(calls[1].job.item.id,calls[0].job.item.id);
  calls[1].finish('另一桌收妥');await tick();
  open(peer);
  assert.ok(state().dispatchPaused);
  assert.throws(()=>confirm(old),/暂停/);
  restart();open(peer);
  assert.equal(state().waiting.length,0);
  assert.ok(state().dispatchPaused);
  pause(false);
  assert.throws(()=>confirm(old),/失效/);
  assert.equal(calls.length,2);
  assert.equal(state().posts.length,2);
});

test('多桌 · 已收到原生答复但写回失败，保留原票据且禁止下一桌接力',async t=>{
  const {sql,cmd,create,open,ask,inspect,calls,checks}=fixture(t);
  const a=create('写回故障');
  ask('甲',[1]);
  const b=create('等候回复');
  ask('乙',[1]);
  sql(`CREATE TRIGGER fail_receipt BEFORE UPDATE ON session_tables
    WHEN json_array_length(new.data,'$.posts')=2 BEGIN SELECT raise(ABORT,'write failure'); END`);
  assert.throws(()=>calls[0].finish('已送达'),/write failure/);
  calls[0].fail(Error('收录失败'));
  await tick();
  assert.equal(calls.length,1);
  assert.equal(inspect(a).pending.messageId,calls[0].job.messageId);
  assert.equal(inspect(b).posts.length,0);
  assert.throws(()=>ask('不得重发',[1]),/核对/);
  sql('DROP TRIGGER fail_receipt');
  open(a);
  cmd('recover');
  checks[0].finish('核实原答复');
  await tick();
  assert.equal(inspect(a).posts.at(-1).text,'核实原答复');
  assert.equal(calls.length,1);
});

test('多桌 · 切换只改变视图，异席并发的进度、原话、通知和预算各归原桌',async t=>{
  const {cmd,create,ask,state,open,inspect,calls,events}=fixture(t);
  const a=create('甲桌');
  ask('甲问题');
  const b=create('乙桌');
  assert.ok(!state().active && state().anyActive);
  ask('乙问题',[1]);
  assert.deepEqual(calls.map(c=>c.job.peer),[a,b]);
  assert.notEqual(calls[0].job.messageId,calls[1].job.messageId);
  for(const [i,title] of ['甲桌','乙桌'].entries()) {
    const {prompt,messageId}=calls[i].job;
    assert.ok(prompt.startsWith('【圆桌 · '+title+'｜议题讨论 1/1】'));
    assert(!prompt.includes(messageId));
  }
  assert.throws(()=>cmd('stop',{peer:a}),/没有|改变/);
  assert.ok(open(a).active);
  events.length=0;
  calls[1].finish('乙答复');await tick();
  assert.ok(events.includes(b));
  assert.ok(state().active && state().pending);
  assert.deepEqual(state().posts.map(p=>p.text),['甲问题']);
  assert.deepEqual(inspect(b).posts.map(p=>p.text),['乙问题','乙答复']);
  assert.ok(open(b).anyActive && !state().active);
  calls[0].finish('甲答复');await tick();
  assert.ok(!state().anyActive);
  assert.equal(state().budget.used,1);
  assert.deepEqual(open(a).posts.map(p=>p.text),['甲问题','甲答复']);
  assert.equal(state().budget.used,1);
});

test('计划任务跨桌排队不扣次，轮到前改验收节点即作废旧预览',async t=>{
  const {cmd,create,ask,send,state,calls,keys}=fixture(t);
  create('占用');
  ask('另一桌');
  create('执行');
  cmd('mode',{mode:'execute'});
  const view=()=>cmd('coop.view');
  const act=(op,args={})=>cmd('coop.'+op,{stamp:view().stamp,confirmed:true,...args});
  const spec={goal:'总目标',scope:'纯文字',total:1,minutes:0,leader:keys[0],
    members:keys.slice(0,2).map(key=>({key,bias:'正常',cap:1})),
    steps:[{no:1,to:keys[0],goal:'测试',scope:'只读',acceptance:'回报',after:[],locked:true,gate:false,review:false,repo:'',edit:''}]};
  act('approve',{token:act('preview',{spec}).token});
  const dispatch=()=>send({work:{kind:'task',to:keys[0],stepNo:1,projectId:view().id,version:view().revision}});
  dispatch();
  assert.equal(state().waiting.length,1);
  assert.equal(view().info.used,0);
  act('gate',{no:1});
  calls[0].finish('回报');await tick();
  assert.equal(calls.length,1);
  assert.equal(view().info.used,0);
  assert.equal(state().waiting.length,0);
  dispatch();
  assert.equal(calls.length,2);
  calls[1].finish('测试');await tick();
  assert.equal(view().info.used,1);
  assert.equal(view().info.waiting,1);
});

test('多桌 · 自动开场优先空闲成员，全忙时仍排队且不能扩大参与名单',async t=>{
  const {cmd,create,ask,calls,keys,state,cancel}=fixture(t);
  create('甲桌');
  ask('第一席忙');
  create('乙桌',[0,1,2]);
  const plan={strategy:'auto',autoLead:true,text:'新话题',order:keys.slice(0,2)};
  const free=cmd('preview',plan);
  assert.deepEqual(free.order,[keys[1],keys[0]]);
  assert.equal(free.targets[0].waitHint,undefined);
  assert.match(free.targets[1].waitHint,/排队/);
  ask('第二席忙',[1]);
  create('丙桌',[0,1,3]);
  const held=cmd('preview',plan);
  assert.deepEqual(held.order,plan.order);
  assert.match(held.openingReason,/排队/);
  cmd('send',{token:held.token,acceptAuto:true,acceptQueue:true});
  assert.equal(calls.length,2);
  assert.equal(state().waiting[0].key,keys[0]);
  assert.ok(!state().budget?.used);
  cancel(state().waiting[0].id);
  calls[0].finish('第一席完成');calls[1].finish('第二席完成');await tick();
  assert.equal(calls.length,2);
});

test('多桌 · 同一席三桌先到先发，排队不落发言、不扣次，接力只继承水位',async t=>{
  const {cmd,create,ask,state,open,calls,keys,inspect,cancel}=fixture(t);
  const a=create('甲桌');
  ask('甲问题');
  const b=create('乙桌');
  ask('乙问题');
  const [second]=state().waiting;
  assert.ok(second.id && second.label && second.kind);
  assert.equal(second.key,keys[0]);
  assert.equal(second.position,1);
  const c=create('丙桌');
  ask('丙问题');
  assert.equal(state().waiting[0].position,2);
  assert.equal(cmd('recent').find(r=>r.peer===b).status,'排队中');
  assert.equal(calls.length,1);
  for(const peer of [b,c]) {
    const queued=inspect(peer);
    assert.ok(!queued.pending && !queued.budget?.used);
    assert.deepEqual(queued.posts,[]);
  }
  calls[0].finish('甲答复');await tick();
  assert.equal(state().waiting[0].position,1);
  assert.equal(calls[1].job.peer,b);
  assert.equal(open(b).budget.used,1);
  assert.throws(()=>cancel(second.id),/排队|状态/);
  assert.ok(!calls[1].signal.aborted);
  calls[1].finish('乙答复');await tick();
  assert.equal(calls[2].job.peer,c);
  assert.deepEqual(calls.map(c=>c.job.pin.version),[0,1,2]);
  assert.doesNotMatch(calls[1].job.prompt,/甲问题|甲答复/);
  assert.doesNotMatch(calls[2].job.prompt,/甲问题|甲答复|乙问题|乙答复/);
  calls[2].finish('丙答复');await tick();
  for(const peer of [a,b,c]) assert.equal(inspect(peer).budget.used,1);
});

test('多桌 · 已写回复仍等原生通道结束，取消队首只让下一张桌前移',async t=>{
  const {create,ask,state,open,calls,cancel,versions,keys,cmd}=fixture(t);
  create('持有者');
  ask('正在生成',[1]);
  const b=create('取消');
  ask('应取消',[1]);
  const id=state().waiting[0].id;
  const c=create('保留');
  ask('等待接手',[1]);
  assert.equal(open(b).waiting[0].id,id);
  assert.throws(()=>cancel(randomUUID()),/状态|排队/);
  cancel(id);await tick();
  assert.ok(!state().active && !state().pending && !state().budget?.used);
  assert.match(state().phase,/已取消排队/);
  assert.ok(!cmd('recent').find(row=>row.peer===b).issues.some(issue=>issue.kind==='interrupted'));
  assert.equal(open(c).waiting[0].position,1);
  versions.set(keys[1],1);
  calls[0].deliver('已写回');
  await tick();
  assert.equal(calls.length,1);
  calls[0].release();await tick();
  assert.deepEqual(calls.slice(1).map(c=>c.job.peer),[c]);
  calls[1].finish('收到');await tick();
  assert.ok(!state().anyActive);
});

test('多桌 · 同编号不同来源可同时发，同来源换目录或切分段不能绕过占用',async t=>{
  const {cmd,create,ask,calls,items}=fixture(t,items=>{
    items[2].id=items[0].id;
    items[2].source='another-source';
    items[2].cwd=items[0].cwd;
    items[0].originFile=items[0].file;
  });
  create('第一来源');
  ask('问题一');
  create('第二来源',[2,3]);
  ask('问题二',[2]);
  assert.deepEqual(calls.map(c=>c.job.route),['exec','queue']);
  const original=items[0];
  for(const replacement of [{cwd:items[1].cwd},{file:items[1].file}]) {
    items[0]={...original,...replacement};
    cmd('list',{peer:undefined});
    create('同一会话');
    assert.throws(()=>ask('绕过占用'),/分段|会话|核对/);
    assert.equal(calls.length,2);
  }
  items[0]=original;
  calls.forEach(c=>c.finish('完成'));
  await tick();
});

test('多桌 · 上一桌回执不明即停止接力，核对只入原桌，迟到回调不能重放排队项',async t=>{
  const {cmd,create,ask,calls,checks,open,state}=fixture(t);
  const a=create('持有者');
  ask('已交给原窗口');
  const b=create('等待者');
  ask('未投递');
  calls[0].fail(Error('连接中断'));await tick();
  assert.ok(!state().active && !state().pending && !state().budget?.used);
  assert.match(state().phase,/核对|停止/);
  assert.throws(()=>ask('旧占用仍在'),/核对/);
  assert.ok(open(a).pending);
  cmd('recover',{messageId:calls[0].job.messageId});
  open(b);
  assert.throws(()=>ask('核对期间也不发'),/核对/);
  checks[0].finish('迟到但已核实');await tick();
  assert.throws(()=>calls[0].deliver('外来消息'),/失效|abort/i);
  assert.equal(calls.length,1);
  assert.deepEqual(state().posts,[]);
  assert.equal(open(a).posts.at(-1).text,'迟到但已核实');
  open(b);
  ask('重新核对后发送');
  assert.equal(calls[1].job.pin.version,1);
  calls[1].finish('完成');await tick();
});

test('多桌 · 重启只保留已发回执和未发提示，不恢复排队授权',async t=>{
  const {cmd,create,ask,calls,checks,restart,open,state}=fixture(t);
  const a=create('处理中');
  ask('已投递');
  const b=create('排队中');
  ask('尚未投递');
  assert.equal(state().waiting.length,1);
  restart();await tick();
  assert.ok(calls[0].signal.aborted);
  assert.equal(calls.length,1);
  assert.ok(!open(b).anyActive && !state().pending && !state().budget?.used);
  assert.deepEqual(state().waiting,[]);
  assert.ok(cmd('recent').find(row=>row.peer===b).issues.some(issue=>issue.kind==='interrupted'));
  assert.throws(()=>ask('占用未释放'),/核对/);
  assert.ok(open(a).pending);
  cmd('recover');
  checks[0].finish('核实成功');await tick();
  restart();await tick();
  assert.equal(calls.length,1);
  assert.equal(open(a).posts.at(-1).text,'核实成功');
  assert.deepEqual(open(b).posts,[]);
});

test('多桌 · 原窗口私聊只等到空闲，仍要重新预览，不借用上轮权限',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const {create,ask,state,keys,versions,external,calls}=fixture(t);
  create('私聊占用');
  external.add(keys[0]);
  assert.throws(()=>ask('旧问题'),/正忙|等待空闲/);
  assert.match(state().phase,/等待空闲/);
  t.mock.timers.tick(2000);
  external.clear();
  versions.set(keys[0],1);
  t.mock.timers.tick(2000);
  assert.match(state().phase,/重新核对/);
  assert.ok(!state().active && !state().pending && !state().budget?.used);
  assert.equal(calls.length,0);
  ask('新问题');
  assert.equal(calls[0].job.pin.version,1);
  assert.doesNotMatch(calls[0].job.prompt,/旧问题/);
  calls[0].finish('已收到');await tick();
});

test('多桌 · 等待首问时预览过期即撤销，之后原席归还也不重发',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const {create,ask,state,calls}=fixture(t);
  create('长任务');
  ask('尚未结束');
  create('短授权');
  ask('等待者');
  t.mock.timers.tick(120000-1);
  assert.equal(state().waiting.length,1);
  t.mock.timers.tick(1);await tick();
  assert.ok(!state().active && !state().pending && !state().budget?.used);
  assert.match(state().phase,/超时|过期/);
  assert.ok(!calls[0].signal.aborted);
  calls[0].finish('已结束');await tick();
  assert.equal(calls.length,1);
});

test('多桌 · 交接时私聊插入、权限变化或分段切换，保留原答复但拒绝旧预览',async t=>{
  for(const fault of ['external','scope','segment','afterSeal']) {
    const {create,ask,state,calls,wire,versions,keys,items,inspect}=fixture(t);
    const a=create('前桌');
    ask('旧轮');
    create('下一桌');
    ask('旧授权');
    const seal=wire.seal;
    wire.seal=job=>{
      if(fault==='external') throw Error('原窗口已插话');
      const pin=seal(job);
      if(fault==='scope') return {...pin,model:'另一模型'};
      if(fault==='afterSeal') versions.set(keys[0],pin.version+1);
      return pin;
    };
    if(fault==='segment') items[0]={...items[0],originFile:items[0].file,file:items[1].file};
    calls[0].finish('已收录');await tick();
    assert.equal(inspect(a).posts.at(-1).text,'已收录',fault);
    assert.equal(calls.length,1,fault);
    assert.ok(!state().active && !state().pending && !state().budget?.used,fault);
    assert.match(state().phase,/未投递|重新|核对/,fault);
  }
});

test('多桌 · 轮到共用席才排队，固定顺序逐席释放，两桌交叉返回不互等',async t=>{
  const {create,ask,state,calls,inspect,keys}=fixture(t);
  const a=create('正序');
  ask('甲问题',[0,1,0]);
  const b=create('倒序');
  ask('乙问题',[1,0]);
  assert.deepEqual(calls.map(c=>c.job.peer),[a,b]);
  calls[1].finish('乙一');await tick();
  assert.equal(state().waiting[0].key,keys[0]);
  assert.equal(state().budget.used,1);
  assert.equal(calls.length,2);
  calls[0].finish('甲一');await tick();
  const nextA=calls.slice(2).find(c=>c.job.peer===a);
  const nextB=calls.slice(2).find(c=>c.job.peer===b);
  assert.equal(nextA.job.pin.version,1);
  assert.equal(nextB.job.pin.version,1);
  assert.doesNotMatch(nextA.job.prompt,/乙问题|乙一/);
  assert.doesNotMatch(nextB.job.prompt,/甲问题|甲一/);
  nextA.finish('甲二');await tick();
  assert.equal(calls.length,4);
  assert.equal(inspect(a).budget.used,2);
  nextB.finish('乙二');await tick();
  assert.equal(calls[4].job.peer,a);
  assert.equal(calls[4].job.pin.version,2);
  assert.doesNotMatch(calls[4].job.prompt,/乙问题|乙一|乙二/);
  calls[4].finish('甲收尾');await tick();
  assert.equal(inspect(a).budget.used,3);
  assert.equal(inspect(b).budget.used,2);
  assert.ok(!state().anyActive);
});

test('多桌 · 闲聊插话只跟随原桌下一席，排队期间保留草稿编号，未投递不进消息流',async t=>{
  const {cmd,create,ask,calls,keys,send,state,inspect}=fixture(t);
  const other=create('其他桌');
  ask('等待原答复',[1]);
  create('闲聊桌');
  cmd('mode',{mode:'chat'});
  const chat=[{id:'1'.repeat(32),text:'仅本桌补充'}];
  send({chat:[{id:'0'.repeat(32),text:'闲聊开头'}],order:keys.slice(0,2)});
  const {budget,chatQueue}=state();
  const change={chat,continueId:budget.id,messageId:chatQueue.messageId};
  assert.throws(()=>cmd('chatQueue',{...change,peer:other}),/结束|暂停|机会/);
  cmd('chatQueue',change);
  calls[1].finish('闲聊第一席');await tick();
  const [wait]=state().waiting;
  assert.deepEqual(wait.chatIds,[chat[0].id]);
  assert.equal(state().budget.used,1);
  assert.deepEqual(state().posts.map(p=>p.text),['闲聊开头','闲聊第一席']);
  calls[0].finish('外桌答案');await tick();
  assert.equal(state().posts.at(-1).queueId,wait.id);
  assert.match(calls[2].job.prompt,/仅本桌补充/);
  assert.doesNotMatch(calls[2].job.prompt,/外桌答案/);
  calls[2].finish('闲聊第二席');await tick();
  assert.equal(state().budget.used,2);
  assert.deepEqual(inspect(other).posts.map(p=>p.text),['等待原答复','外桌答案']);
});

test('多桌 · 暂停只影响原桌后续轮次，恢复时重新取已前进的水位',async t=>{
  const {cmd,create,open,ask,state,calls}=fixture(t);
  const a=create('待暂停桌');
  ask('原题',[0,1,0]);
  create('接手桌');
  ask('接手原席');
  open(a);
  cmd('pause');
  calls[0].finish('原桌第一席');await tick();
  assert.ok(!state().active && state().anyActive);
  assert.equal(state().budget.used,1);
  assert.ok(state().budget.paused);
  calls[1].finish('外桌答复');await tick();
  const {id}=state().budget;
  ask('用户决定调整',[0],{continueId:id,close:false});
  assert.equal(calls[2].job.pin.version,2);
  assert.match(calls[2].job.prompt,/用户决定调整/);
  assert.doesNotMatch(calls[2].job.prompt,/外桌答复|接手原席/);
  calls[2].finish('新方向');await tick();
  assert.equal(state().budget.id,id);
  assert.equal(state().budget.used,2);
});

test('多桌 · 自动接话也只占当前一问，已选的下一席忙碌时遵守同一队列',async t=>{
  const {create,ask,calls,keys,state}=fixture(t);
  create('另一桌');
  ask('外桌消息',[1]);
  create('自动讨论');
  ask('讨论',[0,1],{strategy:'auto',limit:2});
  assert.equal(calls.length,2);
  calls[1].finish('我的提案');await tick();
  assert.equal(state().waiting[0].key,keys[1]);
  assert.equal(state().budget.used,1);
  calls[0].finish('外桌答复');await tick();
  assert.equal(calls[2].job.pin.version,1);
  assert.doesNotMatch(calls[2].job.prompt,/外桌消息|外桌答复/);
  calls[2].finish('补充');await tick();
  assert.equal(state().budget.used,2);
  assert.ok(!state().anyActive);
});

test('多桌 · 后台排队期间禁止跨桌换绑，取消后只允许为新席重新核对',async t=>{
  const {cmd,create,open,ask,calls,keys:[a,,,d],cancel,state}=fixture(t);
  const first=create('占用者');
  // The first desk keeps its temporary seat. Only the second desk is bound.
  const second=create('关联桌');
  const register=cmd('members.preview',{action:'register',key:a,name:'同事'});
  cmd('members.apply',{token:register.token,confirmed:true});
  const replace=()=>cmd('members.preview',{action:'replace',key:a,target:d,global:true});
  open(first);ask('占用');
  open(second);ask('取消前不应送给其他会话');
  const {id}=state().waiting[0];
  cmd('list',{peer:undefined});
  assert.throws(replace,/运行|排队/);
  open(second);cancel(id);await tick();
  calls[0].finish('占用结束');await tick();
  cmd('members.apply',{token:replace().token,confirmed:true});
  assert.equal(state().selected[0].key,d);
  assert.equal(calls.length,1);
  ask('仅发新问题',[3]);
  assert.equal(identity(calls[1].job.item),d);
  assert.doesNotMatch(calls[1].job.prompt,/取消前/);
  calls[1].finish('答复');await tick();
});

test('多桌 · 讨论与执行共用单次问答锁，其他任务可并发并先行写回',async t=>{
  const {create,cmd,ask,task,calls,state,inspect,keys}=fixture(t);
  const a=create('讨论桌');
  ask('讨论问题',[1]);
  const b=create('执行桌',[1,2]);
  cmd('mode',{mode:'execute'});
  task(1);
  assert.equal(state().waiting[0].key,keys[1]);
  assert.equal(state().waiting[0].kind,'task');
  assert.deepEqual(state().executions,[]);
  assert.throws(()=>task(1),/执行|排队|收尾/);
  task(2);
  assert.equal(calls[1].job.route,'queue');
  calls[1].finish('独立结果');await tick();
  assert.equal(state().waiting.length,1);
  assert.equal(cmd('work').reports[0].reply,'独立结果');
  calls[0].finish('讨论结果');await tick();
  assert.equal(calls[2].job.peer,b);
  assert.equal(calls[2].job.inputNumber,3);
  assert.equal(calls[2].job.pin.version,1);
  assert.doesNotMatch(calls[2].job.prompt,/独立结果|讨论问题|讨论结果/);
  calls[2].finish('排队结果');await tick();
  assert.deepEqual(cmd('work').reports.map(x=>x.reply),['独立结果','排队结果']);
  assert.deepEqual(inspect(a).posts.map(p=>p.text),['讨论问题','讨论结果']);
  assert.ok(!state().anyActive);
});

test('多桌 · 可写任务跨桌仍须通过工作区冲突检查，无关目录可同时执行',async t=>{
  const {create,cmd,task,calls,open}=fixture(t,items=>{items[2].cwd=items[1].cwd;});
  const a=create('写入者');
  cmd('mode',{mode:'execute'});task(1);
  create('并行者',[2,3]);
  cmd('mode',{mode:'execute'});
  assert.throws(()=>task(2),/工作区/);
  task(3);
  assert.equal(calls.length,2);
  calls[0].finish('交接');await tick();
  task(2);
  assert.equal(calls[2].job.route,'queue');
  calls[1].finish('独立结果');calls[2].finish('接力');await tick();
  assert.ok(!open(a).anyActive);
});

test('多桌 · 写入排队记录失败时移除等待者，后来的桌仍能按序接手',async t=>{
  const {sql,create,ask,state,inspect,calls}=fixture(t);
  create('持有者');
  ask('占用');
  const failed=create('等待登记故障');
  sql(`CREATE TEMP TRIGGER fail_queue BEFORE UPDATE ON session_tables
    WHEN json_array_length(new.data,'$.queuedTurns')>0 BEGIN SELECT raise(ABORT,'queue write failure'); END`);
  ask('不应投递');await tick();
  sql('DROP TRIGGER fail_queue');
  assert.ok(!state().active && !state().pending && !state().budget?.used);
  assert.deepEqual(state().waiting,[]);
  assert.ok(!inspect(failed).queuedTurns?.length);
  const next=create('下一桌');
  ask('允许接手');
  assert.equal(state().waiting[0].position,1);
  calls[0].finish('已归还');await tick();
  assert.deepEqual(calls.slice(1).map(c=>c.job.peer),[next]);
  assert.equal(calls[1].job.pin.version,1);
  assert.deepEqual(inspect(failed).posts,[]);
  calls[1].finish('接手成功');await tick();
  assert.ok(!state().anyActive);
});

test('多桌 · 没有其他桌等候时，同桌再用原席也不能把外来活动认作本次回执',async t=>{
  for(const first of ['第一席的答复','【询问】如何继续？ | 甲 | 乙']) {
    const {create,ask,state,calls,versions,keys}=fixture(t);
    create('同桌接力');
    ask('请再回应一次',[0,1,0]);
    versions.set(keys[0],1);
    calls[0].deliver(first);
    // The first answer was committed, but the native transport is still open.
    versions.set(keys[0],2);
    calls[0].release();await tick();
    assert.equal(calls.length,1);
    assert.equal(state().posts.at(-1).text,first);
    assert.equal(state().budget.used,1);
    assert.ok(!state().pending && !state().active);
    if(first.startsWith('【询问】')) {
      assert.equal(state().card.kind,'ask');
      assert.equal(state().card.resume,undefined);
    }
  }
});

test('多桌 · 复制正在等回答的桌，按原桌号仍能打开原卡，续议只写原桌',async t=>{
  const {create,cmd,ask,calls,state,open,inspect}=fixture(t);
  const a=create('等待回答');
  ask('原桌问题',[0,1]);
  calls[0].finish('【询问】选一个 | 甲 | 乙');await tick();
  const {card}=state();
  assert.equal(card.resume.calls,1);
  const b=cmd('copy',{title:'独立副本'}).peer;
  assert.notEqual(a,b);
  assert.equal(state().card,undefined);
  assert.deepEqual(state().posts,[]);
  assert.equal(open(a).peer,a);
  assert.equal(state().card.id,card.id);
  cmd('card',{cardId:card.id,action:'submit',answers:[{picks:[1]}],advance:true});
  assert.equal(calls[1].job.peer,a);
  calls[1].finish('按乙继续');await tick();
  assert.equal(inspect(a).posts.at(-1).text,'按乙继续');
  assert.deepEqual(open(b).posts,[]);
});

test('多桌 · 暂停轮仅剩一次，排队任务用掉余额后另一席的旧预览不能再发',async t=>{
  const {create,cmd,ask,open,task,state,calls,keys}=fixture(t);
  const a=create('暂停轮');
  ask('暂停后分工',[0],{strategy:'dynamic',limit:2});
  calls[0].finish('先讨论到这里');await tick();
  assert.ok(state().budget.paused);
  cmd('mode',{mode:'execute'});
  create('其他桌');
  ask('占用第一位执行者',[1]);
  open(a);
  task(1);
  assert.equal(state().waiting.length,1);
  assert.equal(state().budget.used,1);
  const {token}=cmd('preview',{work:{kind:'task',goal:'另一份任务',scope:'读取',acceptance:'结果',to:keys[0]}});
  calls[1].finish('让出原席');await tick();
  assert.equal(calls[2].job.peer,a);
  assert.equal(state().budget.used,2);
  assert.ok(state().budget.ended);
  assert.throws(()=>cmd('send',{token,acceptWork:true}),/核对|次数|预算|预览|结束/);
  assert.equal(calls.length,3);
  calls[2].finish('最后一次');await tick();
  assert.equal(state().budget.used,2);
  assert.deepEqual(state().budget.counts,{[keys[0]]:1,[keys[1]]:1});
});
