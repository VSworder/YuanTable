import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID,randomBytes} from 'node:crypto';
import {setImmediate as tick,setTimeout as delay} from 'node:timers/promises';
import {Rounds} from '../src/core/rounds.mjs';
import {identity} from '../src/core/session-wire.mjs';
import {pinCodex} from '../src/core/codex-session.mjs';
import {handleHook} from '../src/core/task-hook.mjs';
import {RoundApprovals,taskTimer} from '../src/core/round-approvals.mjs';

const line=(payload,type='event_msg')=>JSON.stringify({type,payload})+'\n';
async function until(fn) {
  for(let n=0;n<250;n++) {
    const value=fn();
    if(value) return value;
    await delay(10);
  }
  assert.fail('等候隔离审批超时');
}

// Fake both native transports. The Codex side still uses the actual task
// pipe, transcript/turn checks and PermissionRequest JSON response.
function desk(t) {
  const root=path.resolve(import.meta.dirname,'../artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const home=fs.mkdtempSync(path.join(root,'approval-'));
  const db=new DatabaseSync(':memory:');
  const items=['codex','agy','agy'].map((harness,i)=>{
    const id=randomUUID(),cwd=path.join(home,'work'+i),file=path.join(home,id+'.jsonl');
    fs.mkdirSync(cwd);
    fs.writeFileSync(file,line({id,cwd},'session_meta')+line({type:'task_complete'}));
    return {id,harness,cwd,file,home,source:harness==='agy'?'desktop':'cli',title:'原会话'+i};
  });
  const calls=[],seats=items.map(identity);
  const hook={installed:true,guarded:true,approval:true,revision:'v1'};
  const wire={list:()=>({items,errors:[]}),access:{hook:id=>id==='codex'?hook:undefined},
    connected:true,blocked:()=>false,checkQueue(){},close(){},queue:true,
    pin:s=>s.harness==='codex'?{...pinCodex(s),writer:wire.queue}:{step:1},
    recover(job,signal,deliver){deliver('旧回执');},
    send(job,signal,stage,deliver,reviews) {
      const c={job,reviews,signal,turn:randomUUID()};
      if(job.route==='queue') fs.appendFileSync(job.item.file,
        line({type:'task_started',turn_id:c.turn,turn_attribution:{turn_trigger:'queue'}})+
        line({type:'item_completed',thread_id:job.item.id,turn_id:c.turn,item:{type:'UserMessage',content:[{text:job.prompt}]}}));
      calls.push(c);
      return new Promise((resolve,reject)=>{
        signal.addEventListener('abort',()=>reject(Error('已停止')),{once:true});
        c.finish=(answer='已答复')=>{
          if(job.route==='queue') fs.appendFileSync(job.item.file,line({type:'task_complete',turn_id:c.turn,last_agent_message:answer}));
          deliver(answer);resolve();
        };
      });
    }};
  let round,peer;
  const cmd=(op,opts)=>round.command({peer,op:'round.'+op,...opts});
  const restart=()=>{
    round?.close();
    round=new Rounds(db,home,()=>{},wire);
    cmd('list');
    if(peer) return cmd('open');
    peer=cmd('create',{seats,title:'双席审批'}).peer;
    cmd('mode',{mode:'execute'});
  };
  t.after(()=>{
    round?.close();db.close();
    assert.equal(path.dirname(fs.realpathSync.native(home)),fs.realpathSync.native(root));
    fs.rmSync(home,{recursive:true,force:true,maxRetries:3});
  });
  restart();
  const preview=(i,nativeReview=true)=>cmd('preview',{nativeReview,
    work:{kind:'task',to:seats[i],goal:'测试',scope:'单文件',acceptance:'核验'}});
  const send=(p,confirm=true)=>cmd('send',{token:p.token,acceptQueue:true,acceptWork:true,acceptNativeReview:confirm});
  const start=async(i,enabled=true)=>{
    const old=calls.length;
    send(preview(i,enabled),enabled);
    return until(()=>calls[old]);
  };
  const cards=()=>cmd('status').approvals;
  const pending=()=>db.prepare('SELECT data FROM session_tables').get().data;
  const submit=(c,opts)=>cmd('approvalDecide',{messageId:c.messageId,approvalId:c.id,choice:'allow',confirmed:true,...opts});
  const permission=(c,command='Get-Date',turn=c.turn)=>handleHook(home,'codex',{
    hook_event_name:'PermissionRequest',session_id:c.job.item.id,turn_id:turn,
    cwd:c.job.item.cwd,transcript_path:c.job.item.file,tool_name:'Bash',tool_input:{command}});
  const offer=(c,valid=()=>true,signal=c.signal)=>c.reviews.offer(
    {tool:'run_command',command:'private-approval',cwd:c.job.item.cwd},{signal,valid});
  return {restart,hook,wire,items,calls,cmd,start,preview,send,cards,pending,submit,permission,offer};
}

test('10 计划自动派发时两席的原生审批与成果验收逐项独立，过期卡不能串桌或恢复',async t=>{
  const d=desk(t),keys=d.items.slice(0,2).map(identity);
  const view=()=>d.cmd('coop.view');
  const act=(name,fields={})=>d.cmd('coop.'+name,{stamp:view().stamp,confirmed:true,...fields});
  const spec={goal:'验收本地提醒',scope:'仅隔离样本',leader:keys[0],total:4,minutes:0,
    members:d.items.map(identity).map((key,i)=>({key,cap:i<2?2:0,bias:'正常'})),
    steps:keys.map((to,i)=>({no:i+1,to,goal:'独立核对 '+(i+1),scope:'仅本项',acceptance:'说明结果',
      locked:true,gate:i===0,after:[],edit:'',repo:'',review:true}))};
  act('approve',{token:act('preview',{spec}).token});
  const start=act('runPreview',{parallel:true,organize:false});
  assert.equal(d.calls.length,0);
  assert.equal(start.detail.split('圆桌审批').length-1,2);
  act('start',{token:start.token});
  await until(()=>d.calls.length===2);
  const [a,b]=keys.map(key=>d.calls.find(x=>identity(x.job.item)===key));
  const first=d.permission(a,'Get-Item private-codex'),second=d.offer(b);
  await until(()=>d.cards().length===2);
  const [ca,cb]=[a,b].map(c=>d.cards().find(card=>card.messageId===c.job.messageId));
  const inbox=()=>d.cmd('recent',{forInbox:true})[0];
  assert.equal(view().info.used,2);
  assert.equal(inbox().coordinating,true);
  assert.deepEqual(inbox().issues.map(i=>i.ticket).sort(),[ca.ticket,cb.ticket].sort());
  assert.doesNotMatch(JSON.stringify(inbox())+d.pending(),/private-codex|private-approval/);
  assert.throws(()=>d.submit(ca,{approvalId:cb.id}),/审批/);
  assert.throws(()=>d.submit(cb,{peer:randomUUID()}));
  d.submit(cb,{choice:'deny'});
  assert.equal(await second,'deny');
  b.finish('【阻塞】原生操作被拒绝');
  await tick();
  assert.deepEqual(d.cards(),[ca]);
  d.submit(ca);
  assert.equal((await first).hookSpecificOutput.decision.behavior,'allow');
  assert.throws(()=>d.submit(cb),/审批/);
  a.finish('【交付】'+a.job.work.coord.id+' v1 | 微光 | 已核实 | 无');
  await until(()=>!view().info.live);
  assert.equal(view().info.waiting,2);
  assert.equal(view().rows[1].blocked,'原生操作被拒绝');
  assert.equal(inbox().issues.filter(i=>i.kind==='cooperation').length,2);
  assert.ok(!inbox().issues.some(i=>i.kind==='approval'));
  assert.ok(!view().outcome);
  d.restart();
  assert.equal(d.cards().length,0);
  assert.throws(()=>d.submit(ca),/审批/);
  assert.equal(view().info.waiting,2);
  assert.equal(view().info.used,2);
  assert.equal(d.calls.length,2);
});

test('文件卡定位只认本桌本任务且不能夹带选择，命令审批与定位不能互换',async t=>{
  const d=desk(t), c=await d.start(1);
  const filePath=path.join(c.job.item.cwd,'sample.txt');
  const result=c.reviews.native({tool:'edit_file',filePath},{signal:c.signal,valid:()=>true});
  const [card]=d.cards();
  assert.equal(card.filePath,filePath);
  const [summary]=d.cmd('recent');
  assert.deepEqual(summary.issues,[{kind:'approval',label:'等待审批',number:card.inputNumber}]);
  for(const value of [card.messageId,card.id,filePath]) assert(!JSON.stringify(summary).includes(value));
  const overview=()=>d.cmd('recent',{forInbox:true})[0].issues;
  assert.match(card.ticket,/^[a-f0-9]{64}$/);
  assert.equal(overview()[0].ticket,card.ticket);
  for(const value of [card.messageId,card.id,filePath]) assert(!JSON.stringify(overview()).includes(value));
  assert.ok(card.nativeOnly && card.canLocate);
  const args={messageId:card.messageId,approvalId:card.id,confirmed:true};
  const locate=opts=>d.cmd('approvalLocate',{...args,...opts});
  for(const invalid of [{peer:'wrong'},{messageId:'wrong'},{confirmed:false},{choice:'allow'},{choice:'deny'}])
    assert.throws(()=>locate(invalid));
  assert.throws(()=>d.submit(card));
  assert.throws(()=>d.submit(card,{choice:'deny'}));
  locate();
  assert.equal(await result,'locate');
  assert.equal(d.cmd('recent')[0].issues[0].kind,'running');
  assert.throws(()=>locate());
  assert.ok(!d.pending().includes('sample.txt'));
  const answer=d.offer(c);
  const [command]=d.cards();
  assert.notEqual(overview()[0].ticket,card.ticket);
  assert.equal(overview()[0].ticket,command.ticket);
  assert.throws(()=>locate({approvalId:command.id}));
  d.submit(command,{choice:'deny'});
  assert.equal(await answer,'deny');
  c.finish();
});

test('执行转向预览逐次绑定原任务，撤销旧审批，下一次写前钩子拦截并只交给对应席位',async t=>{
  const d=desk(t);
  const a=await d.start(0),b=await d.start(1);
  const job=d.cmd('status').executions.find(x=>x.id===a.job.messageId);
  assert.ok(job.canSteer);
  const text='先别修改，改为核对这条单独指令';
  const args={messageId:job.id,to:job.key,text};
  assert.throws(()=>d.cmd('steerPreview',{...args,to:'not-the-same-seat'}),/席位/);
  assert.throws(()=>d.cmd('steerPreview',{...args,text:'多行\n命令'}),/单行/);
  const decision=d.permission(a);
  const first=await until(()=>d.cards()[0]);
  const other=d.offer(b);
  await until(()=>d.cards().length===2);
  const stale=d.cmd('steerPreview',args);
  assert.throws(()=>d.cmd('steer',stale),/重新/);
  const next=d.cmd('steerPreview',args);
  assert.equal(d.cards().length,2);
  d.cmd('steer',{...next,confirmed:true});
  assert.equal(d.cmd('status').executions.find(x=>x.id===job.id).steerStatus,'pending');
  assert.throws(()=>d.submit(first));
  assert.deepEqual(await decision,{});
  assert.equal(d.cards().length,1);
  d.submit(d.cards()[0],{choice:'deny'});
  assert.equal(await other,'deny');
  const {item}=a.job;
  const input={hook_event_name:'PreToolUse',session_id:item.id,turn_id:a.turn,cwd:item.cwd,
    transcript_path:item.file,tool_name:'Bash',tool_input:{command:'Get-Date'}};
  const received=await handleHook(item.home,'codex',input);
  assert.equal(received.hookSpecificOutput.permissionDecision,'deny');
  assert.ok(received.hookSpecificOutput.permissionDecisionReason.includes(text));
  assert.deepEqual(await handleHook(item.home,'codex',input),{});
  assert.equal(d.cmd('status').executions.find(x=>x.id===job.id).steerStatus,'sent');
  assert.throws(()=>d.cmd('steer',{...next,confirmed:true}));
  assert.equal(d.calls.length,2);
  const late=d.cmd('steerPreview',args);
  a.finish();b.finish();await tick();
  assert.throws(()=>d.cmd('steer',{...late,confirmed:true}));
  assert(!d.pending().includes(text));
  assert.deepEqual(d.restart().executions,[]);
});

test('逐次勾选、预览和确认，旧登记或只读路径不接审批',async t=>{
  const d=desk(t);
  d.wire.queue=false;
  assert.throws(()=>d.preview(0),/只读/);
  d.wire.queue=true;
  d.hook.approval=false;
  assert.throws(()=>d.preview(0),/PermissionRequest/);
  d.hook.approval=true;
  const preview=d.preview(0);
  assert.ok(preview.nativeReview);
  assert.match(preview.targets[0].hookNote,/PermissionRequest/);
  assert.throws(()=>d.send(preview,false),/确认/);
  const stale=d.preview(0);
  d.hook.approval=false;
  assert.throws(()=>d.send(stale),/配置/);
  assert.equal(d.calls.length,0);
  const a=await d.start(0,false);
  assert.deepEqual(await d.permission(a),{});
  const b=await d.start(1,false);
  assert.equal(b.reviews,undefined);
  assert.deepEqual(d.cards(),[]);
  a.finish();b.finish();await tick();
  d.cmd('mode',{mode:'topic'});
  assert.throws(()=>d.cmd('preview',{text:'讨论',nativeReview:true}),/仅执行/);
});

test('桌面版沙箱外审批保留原命令与独立标记，拒绝后不影响普通申请',async t=>{
  const d=desk(t),call=await d.start(0),{item}=call.job;
  const decision=handleHook(item.home,'codex',{
    hook_event_name:'PermissionRequest',session_id:item.id,turn_id:call.turn,
    cwd:item.cwd,transcript_path:item.file,tool_name:'Bash',
    tool_input:{command:'Get-Date',description:'token=private-test',sandbox_permissions:'require_escalated'}});
  const first=await until(()=>d.cards()[0]);
  assert.equal(first.escalated,true);
  assert.equal(first.command,'Get-Date');
  assert.equal(first.reason,undefined);
  assert.doesNotMatch(d.pending(),/Get-Date|private-test|require_escalated/);
  d.submit(first,{choice:'deny'});
  assert.equal((await decision).hookSpecificOutput.decision.behavior,'deny');
  const other=d.permission(call);
  const second=await until(()=>d.cards()[0]);
  assert(!second.escalated);
  assert.throws(()=>d.submit(first),/审批/);
  d.submit(second,{choice:'deny'});
  await other;
  call.finish();await tick();
});

test('双席同时待批，核验轮次，跨任务、旧卡和未确认均不能批准，命令不入记录',async t=>{
  const d=desk(t);
  const a=await d.start(0),b=await d.start(1);
  assert.deepEqual(await d.permission(a,'Get-Date',randomUUID()),{});
  const allow=d.permission(a,'Get-Item private-codex');
  const deny=d.offer(b);
  await until(()=>d.cards().length===2);
  const [first,second]=d.cards();
  assert.equal(first.sessionId,a.job.item.id);
  assert.equal(second.label,'Antigravity App 1');
  assert.equal(first.command,'Get-Item private-codex');
  assert.equal(second.inputNumber,2);
  assert.deepEqual(d.cmd('recent',{forInbox:true})[0].issues.map(i=>i.ticket),[first.ticket,second.ticket]);
  assert.doesNotMatch(d.pending()+JSON.stringify(d.cmd('work'))+JSON.stringify(d.cmd('minutes')),/private-|run_command/);
  for(const patch of [{peer:'wrong'},{messageId:second.messageId},{approvalId:second.id},{confirmed:false},{choice:'always'}])
    assert.throws(()=>d.submit(first,patch),/审批/);
  d.submit(second,{choice:'deny'});
  assert.equal(await deny,'deny');
  assert.throws(()=>d.submit(second),/审批/);
  assert.deepEqual(d.cards(),[first]);
  d.submit(first);
  assert.equal((await allow).hookSpecificOutput.decision.behavior,'allow');
  assert.deepEqual(d.cards(),[]);
  assert.equal(d.cmd('status').executions.length,2);
  a.finish();b.finish();await tick();
  assert.doesNotMatch(d.pending(),/private-/);
  assert.equal((await d.start(1,false)).reviews,undefined);
});

test('换卡、信号中断、原生完成、终止与重开都作废审批且不重投',async t=>{
  const d=desk(t), a=await d.start(1), b=await d.start(2);
  let valid=true;
  const result=d.offer(a,()=>valid),old=d.cards()[0];
  valid=false;
  assert.throws(()=>d.submit(old),/原请求/);
  assert.equal(await result,null);
  const ctrl=new AbortController(), next=d.offer(a,()=>true,ctrl.signal);
  assert.throws(()=>d.submit(old),/审批/);
  ctrl.abort();
  assert.equal(await next,null);
  const last=d.offer(a), other=d.offer(b),[ca,cb]=d.cards();
  a.finish();await tick();
  assert.equal(await last,null);
  assert.throws(()=>d.submit(ca),/审批/);
  d.wire.blocked=s=>s.id===b.job.item.id;
  d.cmd('stop',{messageId:cb.messageId});
  assert.equal(await other,null);
  await tick();
  d.restart();
  assert.deepEqual(d.cards(),[]);
  assert.throws(()=>d.submit(cb),/审批/);
  d.cmd('recover',{messageId:cb.messageId});
  await tick();
  assert.equal(d.calls.length,2);
  assert.equal(d.cmd('status').pending,false);
});

test('只有当前任务前缀允许掩码，未知敏感命令或不可见字符交回原窗口',async t=>{
  const d=desk(t), job=(await d.start(1)).job;
  const ctrl=new AbortController(), token=randomBytes(32).toString('hex');
  const prefix="& 'node' 'yt.mjs' --task "+token;
  const session=new RoundApprovals(job,'席位',{token,rule:'说明\n'+prefix+'\n其他'},
    {until:Infinity,waiting(){}},ctrl.signal,()=>{});
  const offer=command=>session.offer({command,cwd:job.item.cwd,reason:token,tool:'run_command'},
    {valid:()=>true,signal:ctrl.signal});
  for(const cmd of ['echo '+token,'echo --task invalid','echo \u202efoo','echo\nformat','a'.repeat(4097),
    prefix+' submit '+token,'echo Bearer secret']) assert.equal(await offer(cmd),null);
  const answer=offer(prefix+' locks');
  const [card]=session.rows();
  assert.ok(card.command.endsWith(' locks'));
  assert.ok(!JSON.stringify(card).includes(token));
  ctrl.abort();
  assert.equal(await answer,null);
});

test('等待只补本席实际耗时，两张卡共享两分钟上限，超时不作决定，续议不延长',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const run={controller:new AbortController()},other={controller:new AbortController()};
  const clock=taskTimer(run,601000,true), fixed=taskTimer(other,601000,false);
  const job={item:{id:'x',harness:'agy'}};
  const session=new RoundApprovals(job,'席位',null,clock,run.controller.signal,()=>{});
  const offer=()=>session.offer({tool:'run_command',command:'Get-Date',cwd:process.cwd()},
    {signal:run.controller.signal,valid:()=>true});
  const a=offer();fixed.waiting(true);
  t.mock.timers.tick(30000);
  const b=offer();
  t.mock.timers.tick(90000);
  assert.equal(await a,null);
  assert.equal(session.rows().length,1);
  t.mock.timers.tick(30000);
  assert.equal(await b,null);
  assert.equal(clock.until,721000);
  assert.equal(fixed.until,601000);
  t.mock.timers.tick(450000);
  assert.ok(other.controller.signal.aborted && !run.controller.signal.aborted);
  t.mock.timers.tick(120000);
  assert.ok(run.controller.signal.aborted);
  clock.close();fixed.close();
});
