import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate as tick,setTimeout as delay} from 'node:timers/promises';
import {Rounds} from '../src/core/rounds.mjs';
import {identity} from '../src/core/session-wire.mjs';
import {pinCodex} from '../src/core/codex-session.mjs';
import {handleHook,marker,pipePath,turnProof} from '../src/core/task-hook.mjs';
import {TaskNotices} from '../src/core/task-notices.mjs';

const line=(payload,type='event_msg')=>JSON.stringify({type,payload})+'\n';
const instruction='暂停原检查，先列出风险';
const acknowledgement=/【指令回执】[a-f0-9]{20}$/;
async function until(check) {
  for(let n=0;n<250;n++) {
    const result=check();
    if(result) return result;
    await delay(10);
  }
  assert.fail('隔离任务或审批超时');
}

// Fake the native processes only. Exercise the actual approval cards,
// per-task steering pipe, prompt / transcript proof and SQLite snapshots.
function fixture(t) {
  const root=path.resolve(import.meta.dirname,'../artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'directives-')),db=new DatabaseSync(':memory:');
  const calls=[],items=['codex','agy','agy'].map((harness,i)=>{
    const id=randomUUID(),cwd=path.join(dir,'work'+i),file=path.join(dir,id+'.jsonl');
    fs.mkdirSync(cwd);
    fs.writeFileSync(file,line({id,cwd},'session_meta')+line({type:'task_complete'}));
    return {id,cwd,file,harness,home:dir,source:harness,title:'执行席'+i};
  });
  const keys=items.map(identity),hook={installed:true,approval:true,revision:'test'};
  const wire={connected:true,close(){},checkQueue(){},blocked:()=>false,
    access:{hook:()=>hook},list:()=>({items,errors:[]}),
    pin:item=>item.harness==='codex'?{...pinCodex(item),writer:true}:{version:1},
    recover(job,signal,deliver) {deliver(wire.recovered);},
    send(job,signal,stage,deliver,reviews) {
      const turn=randomUUID(),gate=Promise.withResolvers();
      if(job.route==='queue') fs.appendFileSync(job.item.file,
        line({type:'task_started',turn_id:turn,turn_attribution:{turn_trigger:'queue'}})+
        line({type:'item_completed',thread_id:job.item.id,turn_id:turn,item:{type:'UserMessage',content:[{text:job.prompt}]}}));
      signal.addEventListener('abort',()=>gate.reject(Error('已停止')),{once:true});
      calls.push({job,signal,reviews,turn,finish(reply='执行完毕') {
        if(job.route==='queue') fs.appendFileSync(job.item.file,line({type:'task_complete',turn_id:turn,last_agent_message:reply}));
        deliver(reply);
        gate.resolve();
      }});
      return gate.promise;
    }};
  let round;
  const cmd=(op,args)=>round.command({op:'round.'+op,peer:round.table?.peer,...args});
  const create=()=>{
    cmd('create',{title:'隔离测试',seats:keys});
    return cmd('mode',{mode:'execute'}).peer;
  };
  const restart=()=>{
    const peer=round?.table?.peer;
    round?.close();
    round=new Rounds(db,dir,()=>{},wire);
    cmd('list');
    return peer?cmd('open',{peer}):create();
  };
  const peer=restart();
  const state=()=>cmd('status');
  const start=async(i,nativeReview=false,work={kind:'task',to:keys[i],goal:'检查',scope:'只读',acceptance:'报告'})=>{
    const index=calls.length;
    const {token}=cmd('preview',{work,nativeReview});
    cmd('send',{token,acceptWork:true,acceptNativeReview:true,acceptQueue:true});
    return until(()=>calls[index]);
  };
  const preview=(targets=[],patch)=>cmd('directivePreview',{targets,text:instruction,...patch});
  const send=({token},patch)=>cmd('directiveSend',{token,confirmed:true,...patch});
  const invoke=({job:{item,prompt},turn},patch)=>handleHook(dir,item.harness,item.harness==='codex'?
    {hook_event_name:'PreToolUse',session_id:item.id,turn_id:turn,cwd:item.cwd,transcript_path:item.file,
      tool_name:'Bash',tool_input:{command:'Get-Date'},...patch}:
    {hookEventName:'PreToolUse',conversationId:item.id,rootConversationId:item.id,
      cwd:item.cwd,transcriptPath:item.file,workspacePaths:[item.cwd],lastUserInput:prompt,
      toolCall:{name:'run_command',args:{CommandLine:'Get-Date'}},...patch});
  const registration=()=>fs.readFileSync(path.join(dir,marker),'utf8');
  t.after(()=>{
    round.close();db.close();
    if(path.dirname(dir)===root) fs.rmSync(dir,{recursive:true,maxRetries:4});
  });
  return {calls,db,cmd,create,hook,invoke,keys,peer,preview,registration,restart,send,start,state,wire};
}

test('指令 · 广播预览列出缺少钩子的任务，钩子确认不等于响应，回执仅匹配原任务',async t=>{
  const {start,state,hook,preview,send,calls,invoke,keys,registration,cmd,restart}=fixture(t);
  const a=await start(0),b=await start(1);
  hook.installed=false;
  const c=await start(2);
  const first=preview();
  assert.equal(first.broadcast,true);
  assert.deepEqual(first.targets.map(r=>[r.key,r.number,r.available]),[[keys[0],1,true],[keys[1],2,true],[keys[2],3,false]]);
  assert.match(first.targets[2].reason,/钩子/);
  assert.equal(state().directives.length,0);
  assert.throws(()=>send(first,{confirmed:false}),/确认/);
  assert.throws(()=>send(first),/预览/);
  const before=state().posts;
  const [card]=send(preview()).directives;
  assert.equal(card.text,instruction);
  assert.equal(card.after,3);
  assert.deepEqual(card.targets.map(row=>row.status),['待递交','待递交','未触达']);
  assert.deepEqual(state().posts,before);
  assert.ok(!registration().includes(instruction));
  assert.deepEqual(await invoke(a,{turn_id:randomUUID()}),{});
  assert.deepEqual(await invoke(b,{lastUserInput:'别桌私聊'}),{});
  assert.deepEqual(await invoke(c),{});
  assert.equal(state().directives[0].targets[0].status,'待递交');
  const x=(await invoke(a)).hookSpecificOutput.permissionDecisionReason;
  const y=(await invoke(b)).reason;
  assert.ok(x.includes(instruction) && y.includes(instruction));
  assert.deepEqual(await invoke(a),{});
  const [ackA]=x.match(acknowledgement),[ackB]=y.match(acknowledgement);
  assert.notEqual(ackA,ackB);
  assert.ok(!JSON.stringify(state().directives).includes(ackA));
  assert.equal(state().directives[0].targets[0].status,'已交给钩子');
  assert.equal(state().directives[0].targets[1].status,'已交给钩子');
  a.finish('已列出风险\r\n'+ackA+'\r\n');
  b.finish('不是本人的标记\n'+ackA);
  c.finish();await tick();
  assert.equal(calls.length,3);
  assert.equal(cmd('work').reports[0].reply,'已列出风险');
  assert.equal(cmd('work').reports[1].reply,'不是本人的标记\n'+ackA);
  assert.deepEqual(restart().directives[0].targets.map(r=>r.status),['已响应','已交给钩子','未触达']);
  assert.ok(!JSON.stringify(cmd('minutes')).includes(instruction));
  assert.ok(!JSON.stringify(cmd('recent')).includes(instruction));
  cmd('mode',{mode:'topic'});
  const question=cmd('preview',{text:'普通讨论',order:[keys[2]]});
  cmd('send',{token:question.token});
  assert.ok(!calls[3].job.prompt.includes(instruction));
  calls[3].finish();await tick();
});

test('指令 · 只让选中任务的原审批失效，不代批、不扩权、不中断其他席位',async t=>{
  const {cmd,start,preview,send,invoke,keys,state,calls}=fixture(t);
  const a=await start(0,true),b=await start(1,true);
  const permission=invoke(a,{hook_event_name:'PermissionRequest'});
  const first=await until(()=>state().approvals[0]);
  const choice=b.reviews.offer({tool:'run_command',command:'Get-Date',cwd:b.job.item.cwd},
    {signal:b.signal,valid:()=>true});
  await until(()=>state().approvals.length===2);
  const messageId=a.job.messageId;
  assert.throws(()=>preview([keys[1]],{messageId}),/核对|预览/);
  const target=preview([],{messageId});
  assert.deepEqual(target.targets.map(r=>r.key),[keys[0]]);
  assert.ok(!target.broadcast);
  assert.equal(state().approvals.length,2);
  send(target);
  assert.deepEqual(await permission,{});
  assert.throws(()=>cmd('approvalDecide',{messageId,approvalId:first.id,confirmed:true,choice:'allow'}));
  const [remaining]=state().approvals;
  assert.equal(remaining.messageId,b.job.messageId);
  cmd('approvalDecide',{messageId:b.job.messageId,approvalId:remaining.id,confirmed:true,choice:'deny'});
  assert.equal(await choice,'deny');
  assert.deepEqual(await invoke(b),{});
  const answer=(await invoke(a)).hookSpecificOutput;
  assert.equal(answer.permissionDecision,'deny');
  assert.match(answer.permissionDecisionReason,/原任务授权范围不变/);
  a.finish('收到');b.finish();await tick();
  assert.equal(calls.length,2);
  assert.equal(state().directives[0].targets[0].status,'已交给钩子');
});

test('指令 · 点名保留没有任务的成员，不能把空目标、旧任务或错误输入改成广播',async t=>{
  const {cmd,preview,send,state,keys,start,registration,calls}=fixture(t);
  const b=await start(1);
  for(const targets of [null,'',[keys[0],keys[0]],[randomUUID()]])
    assert.throws(()=>preview(targets),/席位/);
  assert.throws(()=>send(preview([keys[0]])),/没有/);
  assert.throws(()=>cmd('directivePreview',{text:instruction}),/席位/);
  assert.throws(()=>preview([],{messageId:randomUUID()}),/预览/);
  for(const text of ['','多行\n指令','a\u200b','--task secret','<USER_REQUEST>','【指令回执】','长'.repeat(751)])
    assert.throws(()=>preview([keys[1]],{text}),/750/);
  const personal=preview([keys[0],keys[1]],{text:'长'.repeat(750)});
  assert.deepEqual(personal.targets.map(r=>r.available),[false,true]);
  assert.ok(!personal.broadcast && !personal.targets[0].messageId);
  assert.throws(()=>send(personal,{peer:'wrong'}));
  const selected=preview([keys[1]],{text:'长'.repeat(750)});
  send(selected);
  assert.throws(()=>send(selected),/预览/);
  assert.ok(!registration().includes('长'.repeat(100)));
  assert.equal(preview([keys[1]]).targets[0].available,false);
  b.finish('还没遇到工具事件');await tick();
  assert.equal(state().directives[0].targets[0].status,'未触达');
  assert.equal(calls.length,1);
});

test('指令 · 广播范围变化、切桌和过期授权都不得向新增任务或已确认子集静默递交',async t=>{
  const {cmd,preview,send,state,keys,start,peer,create,invoke}=fixture(t);
  const a=await start(0);
  const initial=preview();
  const b=await start(1);
  assert.throws(()=>send(initial),/预览/);
  assert.deepEqual(await invoke(a),{});
  const next=preview();
  b.finish();await tick();
  assert.throws(()=>send(next),/预览/);
  const old=preview([keys[0]]);
  create();
  assert.throws(()=>send(old),/预览/);
  cmd('open',{peer});
  assert.throws(()=>send(old),/预览/);
  const stale=preview();
  const now=Date.now();
  const clock=t.mock.method(Date,'now',()=>now+120001);
  assert.throws(()=>send(stale),/预览/);
  clock.mock.restore();
  assert.deepEqual(state().directives,[]);
  assert.deepEqual(await invoke(a),{});
  a.finish();await tick();
});

test('指令 · 编号交付保持原生末行格式，收尾不生成虚构的响应',async t=>{
  const {cmd,keys,start,preview,send,invoke,state}=fixture(t);
  cmd('request.create',{kind:'task',from:'user',to:keys[1],goal:'演练',scope:'只读',acceptance:'回报',limit:2});
  const c=await start(1,false,{kind:'dispatch',requestId:'R-001'});
  send(preview([keys[1]]));
  const result=await invoke(c);
  assert.ok(result.reason.endsWith(instruction));
  c.finish('blocked R-001 缺少输入');await tick();
  assert.equal(cmd('work').requests[0].status,'blocked');
  assert.equal(state().directives[0].targets[0].status,'已交给钩子');
});

test('指令 · 本地写入失败不通知钩子，重启只显示待核实状态，旧授权绝不重投',async t=>{
  const {cmd,preview,send,state,db,wire,restart,calls,start,invoke,registration}=fixture(t);
  const c=await start(1);
  db.exec("CREATE TEMP TRIGGER fail_directive BEFORE UPDATE ON session_tables WHEN json_array_length(new.data,'$.directives')>0 BEGIN SELECT raise(ABORT,'write failure'); END");
  assert.throws(()=>send(preview()),/write failure/);
  db.exec('DROP TRIGGER fail_directive');
  assert.deepEqual(state().directives,[]);
  assert.equal(JSON.parse(registration()).steering,undefined);
  assert.deepEqual(await invoke(c),{});
  const checked=preview();
  send(checked);
  assert.equal(state().directives[0].targets[0].status,'待递交');
  assert.equal(restart().directives[0].targets[0].status,'送达不明');
  assert.throws(()=>send(checked),/预览/);
  wire.recovered='普通答复';
  cmd('recover');await tick();
  assert.equal(state().directives[0].targets[0].status,'送达不明');
  assert.equal(calls.length,1);
});

test('指令 · 运行中闲聊不算可转向任务，排队执行明确列出且轮到后不补发',async t=>{
  const {cmd,create,peer,start,preview,send,keys,state,calls,invoke}=fixture(t);
  const first=await start(1);
  create();
  const second=await start(0);
  const task=cmd('preview',{work:{kind:'task',goal:'排队任务',scope:'只读',acceptance:'回报',to:keys[1]}});
  cmd('send',{token:task.token,acceptWork:true});
  const chat=cmd('sidePreview',{text:'桌内闲聊',targets:[keys[2]]});
  cmd('sideSend',{token:chat.token,confirmed:true});
  await until(()=>calls[2]);
  const proposal=preview();
  assert.deepEqual(proposal.targets.map(r=>r.key),keys.slice(0,2));
  assert.equal(proposal.targets[1].number,null);
  assert.match(proposal.targets[1].reason,/排队/);
  assert.throws(()=>preview([],{messageId:calls[2].job.messageId}),/预览/);
  const card=send(preview()).directives[0];
  assert.deepEqual(card.targets.map(r=>r.status),['待递交','未触达']);
  assert.deepEqual(await invoke(first),{});
  assert.ok((await invoke(second)).hookSpecificOutput.permissionDecisionReason.includes(instruction));
  first.finish();
  const next=await until(()=>calls[3]);
  assert.deepEqual(await invoke(next),{});
  assert.ok(!next.job.prompt.includes(instruction));
  assert.ok(!calls[2].job.prompt.includes(instruction));
  second.finish();next.finish();calls[2].finish();await tick();
  assert.equal(calls.length,4);
  assert.equal(state().directives[0].targets[1].status,'未触达');
  assert.deepEqual(cmd('open',{peer}).directives,[]);
});

test('指令 · 一席登记失败不冒称送达，也不向其他席重试；关闭旧审批仅限已登记的任务',async t=>{
  const {cmd,keys,preview,send,state,start,invoke,calls}=fixture(t);
  const a=await start(1,true),b=await start(2);
  const old=a.reviews.offer({tool:'run_command',command:'Get-Date',cwd:a.job.item.cwd},
    {signal:a.signal,valid:()=>true});
  const approval=await until(()=>state().approvals[0]);
  const steer=TaskNotices.prototype.steer;
  t.mock.method(TaskNotices.prototype,'steer',function(text) {
    if(this.job===a.job) throw Error('不可转发的诊断输出');
    return steer.call(this,text);
  });
  const result=send(preview([keys[1],keys[2]]));
  assert.ok(!JSON.stringify(result).includes('不可转发的诊断输出'));
  assert.deepEqual(result.directives[0].targets.map(r=>r.status),['未触达','待递交']);
  assert.equal(result.approvals[0].id,approval.id);
  cmd('approvalDecide',{messageId:a.job.messageId,approvalId:approval.id,choice:'deny',confirmed:true});
  assert.equal(await old,'deny');
  assert.deepEqual(await invoke(a),{});
  assert.ok((await invoke(b)).reason.includes(instruction));
  assert.deepEqual(await invoke(b),{});
  a.finish();b.finish();await tick();
  assert.equal(calls.length,2);
});

test('指令 · 钩子取走指令但没有回执，显示送达不明并禁止自动重发',async t=>{
  const {start,preview,send,state,registration,invoke,calls}=fixture(t);
  const task=await start(0);
  send(preview());
  const {token,steering}=JSON.parse(registration());
  const [seat]=Object.keys(steering);
  const socket=net.createConnection(pipePath(token));
  t.after(()=>socket.destroy());
  await once(socket,'connect');
  socket.write(JSON.stringify({seat,proof:turnProof(task.turn),steer:steering[seat]})+'\n');
  const [packet]=await once(socket,'data');
  assert.ok(packet.toString().includes(instruction));
  socket.destroy();
  await until(()=>state().directives[0].targets[0].status==='送达不明');
  assert.deepEqual(await invoke(task),{});
  assert.equal(preview().targets[0].available,false);
  task.finish();await tick();
  assert.equal(state().directives[0].targets[0].status,'送达不明');
  assert.equal(calls.length,1);
});

test('指令 · 连续两条分别记录，重启核对只移除确有正文且完整匹配的末行回执',async t=>{
  const {cmd,start,preview,send,calls,invoke,state,restart,wire}=fixture(t);
  const task=await start(1);
  send(preview());
  const first=(await invoke(task)).reason.match(acknowledgement)[0];
  send(preview([],{text:'第二条指令'}));
  const second=(await invoke(task)).reason.match(acknowledgement)[0];
  assert.notEqual(first,second);
  restart();
  wire.recovered='原文中的 '+first+'\n正文继续\n'+second;
  cmd('recover');await tick();
  assert.equal(calls.length,1);
  assert.equal(cmd('work').reports[0].reply,'原文中的 '+first+'\n正文继续');
  assert.deepEqual(state().directives.map(c=>c.targets[0].status),['已交给钩子','已响应']);
  const next=await start(1);
  send(preview());
  const bare=(await invoke(next)).reason.match(acknowledgement)[0];
  next.finish(bare);await tick();
  assert.equal(cmd('work').reports.at(-1).reply,bare);
  assert.equal(state().directives.at(-1).targets[0].status,'已交给钩子');
});
