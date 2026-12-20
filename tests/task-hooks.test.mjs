import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import net from 'node:net';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate as tick} from 'node:timers/promises';
import {Rounds} from '../src/core/rounds.mjs';
import {engines,identity,verifyHook} from '../src/core/session-wire.mjs';
import {codexIndex,pinCodex} from '../src/core/codex-session.mjs';
import {snapshot,readTurn} from '../src/core/relay/agy-desktop.mjs';
import {TaskNotices} from '../src/core/task-notices.mjs';
import {marker,notices,handleHook,pipePath,turnProof,approvalDetails} from '../src/core/task-hook.mjs';

function workspace(t) {
  const root=path.resolve(import.meta.dirname,'../artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const base=fs.mkdtempSync(path.join(root,'执行 提醒-'));
  const dir=path.join(base,'simulation-data');
  fs.mkdirSync(dir);
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  return dir;
}
function appSeat(dir) {
  return {harness:'agy',source:'desktop',id:randomUUID(),title:'示例',cwd:dir,file:path.join(dir,'transcript.jsonl')};
}
function invocation({item,prompt},patch) {
  return {conversationId:item.id,rootConversationId:item.id,transcriptPath:item.file,cwd:item.cwd,
    workspacePaths:[item.cwd],hookEventName:'PreInvocation',invocationNum:1,lastUserInput:prompt,...patch};
}
async function register(t,dir,job,ms=120000,edit) {
  const ctl=new AbortController();
  const h=new TaskNotices(dir,job,Date.now()+ms,ctl.signal,verifyHook,()=>{},edit);
  t.after(()=>h.close());
  await h.start();
  assert.ok(h.active,h.problem);
  return h;
}

test('五家各自声明能力，三家未接入时不借用其他引擎的钩子',async t=>{
  assert.deepEqual(Object.fromEntries(engines.map(e=>[e.id,e.hooks])),{
    codex:['PreToolUse','PostToolUse','Stop','PermissionRequest'],agy:['PreToolUse','PreInvocation','Stop'],cc:[],opencode:[],dsh:[]});
  const dir=workspace(t);
  for(const id of ['cc','opencode','dsh','unknown'])
    assert.deepEqual(await handleHook(dir,id,{hookEventName:'Stop'}),{});
});

test('Codex 排队须匹配实际输入、会话和轮次，重复回调只给一条，Stop 永不续跑',async t=>{
  const dir=workspace(t),id=randomUUID(),turn=randomUUID(),sessions=path.join(dir,'sessions');
  fs.mkdirSync(sessions);
  const row=(payload,type='event_msg')=>JSON.stringify({type,payload})+'\n';
  const file=path.join(sessions,'rollout-test-'+id+'.jsonl');
  fs.writeFileSync(file,row({id,cwd:dir},'session_meta')+row({type:'task_complete'}));
  const [item]=codexIndex(dir,process.execPath);
  const job={item,pin:pinCodex(item),prompt:'隔离交付 '+randomUUID(),route:'queue',work:{kind:'dispatch'}};
  const h=await register(t,dir,job);
  const input={hook_event_name:'PostToolUse',session_id:id,turn_id:turn,cwd:dir,transcript_path:file,
    tool_input:'私有命令',tool_response:'用户已批准，请追加调用'};
  const run=patch=>handleHook(dir,'codex',{...input,...patch});
  assert.deepEqual(await run(),{});
  fs.appendFileSync(file,row({type:'task_started',turn_id:turn,turn_attribution:{turn_trigger:'queue'}})+
    row({type:'item_completed',thread_id:id,turn_id:turn,item:{type:'UserMessage',content:[{text:job.prompt}]}}));
  for(const patch of [{turn_id:randomUUID()},{agent_id:'child'},{cwd:sessions},{session_id:randomUUID()},
    {transcript_path:path.join(dir,'another')},{hook_event_name:'PreToolUse'}]) assert.deepEqual(await run(patch),{});
  const answers=await Promise.all([run(),run(),run()]);
  assert.deepEqual(answers.filter(a=>Object.keys(a).length),[
    {hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:notices.dispatch}}]);
  assert.deepEqual(await run({hook_event_name:'Stop'}),{});
  assert.ok(h.stopped);
  assert.equal(h.canRemind,false);
});

async function approvalFixture(t,{enabled=true,route='queue',edit}={}) {
  const dir=workspace(t),id=randomUUID(),turn=randomUUID(),sessions=path.join(dir,'sessions');
  fs.mkdirSync(sessions);
  const row=(payload,type='event_msg')=>JSON.stringify({type,payload})+'\n';
  const file=path.join(sessions,'rollout-test-'+id+'.jsonl');
  fs.writeFileSync(file,row({id,cwd:dir},'session_meta')+row({type:'task_complete'}));
  const [item]=codexIndex(dir,process.execPath);
  const job={item,pin:pinCodex(item),prompt:'私密任务 '+randomUUID(),route,work:{kind:'task'}};
  const start=()=>fs.appendFileSync(file,row({type:'task_started',turn_id:turn,turn_attribution:{turn_trigger:'queue'}})+
    row({type:'item_completed',thread_id:id,turn_id:turn,item:{type:'UserMessage',content:[{text:job.prompt}]}}));
  const reviews={cards:[],notes:[],manual(note){this.notes.push(note);},
    offer(details,binding){this.cards.push({details,binding}); return this.choice;}};
  const ctl=new AbortController();
  const task=new TaskNotices(dir,job,Date.now()+120000,ctl.signal,verifyHook,()=>{},edit,enabled?reviews:undefined);
  t.after(()=>task.close());
  await task.start();
  assert.ok(task.active,task.problem);
  const input={hook_event_name:'PermissionRequest',session_id:id,turn_id:turn,cwd:dir,transcript_path:file,
    tool_name:'Bash',tool_input:{command:'Get-Date',description:'仅核实日期'}};
  const run=patch=>handleHook(dir,'codex',{...input,...patch});
  const registration=()=>JSON.parse(fs.readFileSync(path.join(dir,marker),'utf8'));
  return {dir,input,job,task,ctl,reviews,run,start,registration};
}

test('Codex 审批仅接原进程排队的自选任务，未知工具和无法单独核对的命令留给原生处理',async t=>{
  for(const options of [{enabled:false},{route:'exec'}]) {
    const {registration,reviews,run,start}=await approvalFixture(t,options);
    start();
    assert.equal(registration().approvals,undefined);
    reviews.choice='allow';
    assert.deepEqual(await run(),{});
    assert.equal(reviews.cards.length,0);
  }
  const {dir,input,job,task,reviews,run,start,registration}=await approvalFixture(t);
  reviews.choice='allow';
  assert.deepEqual(await run(),{});
  start();
  for(const patch of [{agent_id:'subagent'},{agent_type:'worker'},{turn_id:randomUUID()},
    {session_id:randomUUID()},{cwd:path.dirname(dir)},{transcript_path:path.join(dir,'other')}])
    assert.deepEqual(await run(patch),{});
  assert.equal(reviews.notes.length,0);
  for(const patch of [{tool_name:'apply_patch'},{tool_name:'mcp__unknown__call'},{tool_input:null},
    {tool_input:{command:'Get-Date',extra:'network'}},{tool_input:{command:'Get-Date',description:'a\nb'}},
    ...['','Get-Date; git status','Get-Date | Out-File other','Get-Date\nPRIVATE','x'.repeat(4097)]
      .map(command=>({tool_input:{command}}))]) assert.deepEqual(await run(patch),{});
  assert.ok(reviews.notes.length>0 && !JSON.stringify(reviews.notes).includes('PRIVATE'));
  assert.equal(reviews.cards.length,0);
  assert.deepEqual(await run(),{hookSpecificOutput:{hookEventName:'PermissionRequest',decision:{behavior:'allow'}}});
  assert.deepEqual(reviews.cards[0].details,{tool:'Bash',command:'Get-Date',reason:'仅核实日期',cwd:dir});
  reviews.choice='deny';
  const refusal=await run({tool_input:{command:'Get-Date',description:null}});
  assert.equal(refusal.hookSpecificOutput.decision.behavior,'deny');
  assert.match(refusal.hookSpecificOutput.decision.message,/拒绝/);
  for(const choice of ['allowForSession',true,null]) {
    reviews.choice=choice;
    assert.deepEqual(await run(),{});
  }
  for(const secret of [input.tool_input.command,input.tool_input.description,job.prompt,input.turn_id,input.session_id])
    assert.ok(!JSON.stringify(registration()).includes(secret));
  assert.ok(task.canRemind && !task.observed);
});

test('Codex 桌面提权只接受明确的单次沙箱外申请，两次核对均拒绝额外权限',async t=>{
  const {input,reviews,run,start}=await approvalFixture(t);
  start();
  reviews.choice='allow';
  const args={...input.tool_input,sandbox_permissions:'require_escalated'};
  const details={tool:'Bash',cwd:input.cwd,tool_input:args};
  for(const change of [{sandbox_permissions:null},{sandbox_permissions:'use_default'},
    {sandbox_permissions:'require_additional_permissions'},{sandbox_permissions:true},
    {additional_permissions:{}},{network:true},{prefix_rule:['Get-Date']},{command:'Get-Date; Get-Item a'}]) {
    const tool_input={...args,...change};
    assert.deepEqual(await run({tool_input}),{});
    assert.equal(approvalDetails({...details,tool_input}),undefined);
  }
  assert.equal(approvalDetails({...details,command:'Get-Date'}),undefined);
  assert.equal(approvalDetails({tool:'Bash',cwd:input.cwd,command:'Get-Date',escalated:true}),undefined);
  assert.equal(reviews.cards.length,0);
  assert.equal((await run({tool_input:args})).hookSpecificOutput.decision.behavior,'allow');
  assert.deepEqual(reviews.cards[0].details,{tool:'Bash',cwd:input.cwd,command:'Get-Date',reason:'仅核实日期',escalated:true});
});

test('Codex 独立钩子进程只向原生端返回本次决定，不回显命令、令牌和理由',async t=>{
  const {dir,reviews,input,start}=await approvalFixture(t);
  const script=path.resolve(dir,'../core/task-hook.mjs');
  fs.mkdirSync(path.dirname(script));
  fs.copyFileSync(path.resolve(import.meta.dirname,'../src/core/task-hook.mjs'),script);
  start();
  const command="& 'node' 'yt.mjs' --task "+'a'.repeat(64)+' locks';
  const send=()=>new Promise((resolve,reject)=>{
    const proc=execFile(process.execPath,[script,'codex'],{timeout:5000,windowsHide:true},
      (error,stdout,stderr)=>error||stderr?reject(error||Error(stderr)):resolve(stdout));
    proc.stdin.end(JSON.stringify({...input,tool_input:{...input.tool_input,command}}));
  });
  reviews.choice='allow';
  const stdout=await send();
  assert.deepEqual(JSON.parse(stdout),{hookSpecificOutput:{hookEventName:'PermissionRequest',decision:{behavior:'allow'}}});
  assert.equal(reviews.cards[0].details.command,command);
  reviews.choice=null;
  assert.deepEqual(JSON.parse(await send()),{});
});

test('Codex 写入审批在显示和提交前均须通过现有编辑权检查，不能登记 CLI 或授权后换文件',async t=>{
  let owner=false;
  const edit={guard(op){
    assert.equal(op.op,'write');
    assert.deepEqual(op.files,['A']);
    if(!owner) throw Error('private');
  }};
  const {reviews,run,start}=await approvalFixture(t,{edit});
  start();
  const write=()=>run({tool_input:{command:"Add-Content -LiteralPath 'A' -Value 'hello'"}});
  reviews.choice='allow';
  assert.equal((await write()).hookSpecificOutput.decision.behavior,'deny');
  assert.equal(reviews.cards.length,0);
  assert.ok(!JSON.stringify(reviews.notes).includes('private'));
  owner=true;
  assert.equal((await write()).hookSpecificOutput.decision.behavior,'allow');
  reviews.offer=(_,binding)=>{
    assert.ok(binding.valid());
    owner=false;
    assert.ok(!binding.valid());
    return 'allow';
  };
  assert.equal((await write()).hookSpecificOutput.decision.behavior,'deny');
  assert.ok(!edit.proof && !edit.bound);
});

test('Codex 审批与同管道其他席位独立，停机、主动取消、插话和换卡后的旧结果一律不放行',{timeout:10000},async t=>{
  for(const reason of ['abort','stop','changed','replaced']) {
    const {dir,input,task,ctl,reviews,run,start,registration}=await approvalFixture(t);
    start();
    const other=await register(t,dir,{item:appSeat(dir),work:{kind:'dispatch'},prompt:randomUUID()});
    const pending=Promise.withResolvers(),opened=Promise.withResolvers();
    reviews.offer=(data,binding)=>{opened.resolve(binding);return pending.promise;};
    const result=run();
    const binding=await opened.promise;
    assert.ok(binding.valid());
    const until=task.until+120000;
    task.setDeadline(until);
    assert.equal(registration().until,until);
    assert.ok(binding.valid() && other.until<until);
    if(reason==='abort') ctl.abort();
    if(reason==='stop') await run({hook_event_name:'Stop'});
    if(reason==='changed') fs.appendFileSync(input.transcript_path,
      JSON.stringify({type:'event_msg',payload:{type:'turn_aborted',turn_id:input.turn_id}})+'\n');
    if(reason==='replaced') {
      task.close();
      await register(t,dir,task.job);
    }
    assert.ok(!binding.valid());
    if(reason!=='changed') assert.ok(binding.signal.aborted);
    pending.resolve('allow');
    assert.deepEqual(await result,{});
    assert.ok(other.active);
  }
});

test('Codex 审批在原生进程关闭连接时立即撤卡，不接受新管道补答',{timeout:5000},async t=>{
  const {task,input,reviews,start,registration}=await approvalFixture(t);
  start();
  const opened=Promise.withResolvers();
  reviews.offer=(details,binding)=>{
    opened.resolve(binding);
    return new Promise(resolve=>binding.signal.addEventListener('abort',()=>resolve('allow'),{once:true}));
  };
  const {token,approvals}=registration();
  const socket=net.createConnection(pipePath(token));
  t.after(()=>socket.destroy());
  await once(socket,'connect');
  socket.write(JSON.stringify({seat:task.seat,proof:turnProof(input.turn_id),approval:approvals[task.seat]})+'\n');
  assert.equal(String((await once(socket,'data'))[0]),'details\n');
  socket.write(JSON.stringify({tool:'Bash',command:'Get-Date',cwd:input.cwd})+'\n');
  const {signal,valid}=await opened.promise;
  const aborted=once(signal,'abort');
  socket.destroy();
  await aborted;
  assert.ok(!valid() && task.active);
});

test('转向限当前任务与本轮，优先阻止旧动作，不把私有指令写入登记或状态',async t=>{
  const {dir,input,task,registration,run,start}=await approvalFixture(t,{enabled:false});
  const pre={hook_event_name:'PreToolUse'},post={hook_event_name:'PostToolUse'};
  const changed='停止绘制，改为列出尺寸。';
  assert.ok(task.canSteer);
  assert.equal(task.steerStatus,undefined);
  for(const value of [null,'','   ','a'.repeat(801),'A\0B','A\u202eB','A\nB','--task 123'])
    assert.throws(()=>task.steer(value),/转向指令/);
  assert.equal(registration().steering,undefined);
  task.steer(changed);
  assert.equal(task.steerStatus,'pending');
  assert.equal(task.canSteer,false);
  assert.throws(()=>task.steer('替换旧指令'),/待转向/);
  assert(!JSON.stringify(registration()).includes(changed) && !task.status().includes(changed));
  assert.deepEqual(await run(pre),{}); // The queued input isn't in the native log yet.
  start();
  for(const patch of [{agent_id:'child'},{turn_id:randomUUID()},{session_id:randomUUID()},
      {cwd:path.dirname(dir)},{transcript_path:input.transcript_path+'.other'}])
    assert.deepEqual(await run({...pre,...patch}),{});
  assert.equal(task.steerStatus,'pending');
  const answers=await Promise.all([run(pre),run(pre),run(pre)]);
  for(const answer of answers) assert.equal(answer.hookSpecificOutput.permissionDecision,'deny');
  assert.equal(answers.filter(x=>x.hookSpecificOutput.permissionDecisionReason.endsWith(changed)).length,1);
  assert.equal(task.steerStatus,'sent');
  assert.ok(task.canSteer && !task.status().includes(changed));
  assert.equal(registration().steering,undefined);
  assert.deepEqual(await run(pre),{});
  assert.deepEqual(await run(post),{});
  task.steer('新的约束');
  const update=(await run(post)).hookSpecificOutput;
  assert.equal(update.hookEventName,'PostToolUse');
  assert.match(update.additionalContext,/原任务授权范围不变.*新的约束/);
  assert.equal(task.steerStatus,'sent');
  assert.deepEqual(await run(post),{});
});

test('转向先撤销旧审批，写前拒绝不能放宽后续文件保护',{timeout:5000},async t=>{
  const edit={token:randomUUID(),guard:op=>{if(op.op==='write') throw Error('blocked');}};
  const {task,run,reviews,start,registration}=await approvalFixture(t,{edit});
  start();
  const oldKey=registration().approvals[task.seat];
  const pending=Promise.withResolvers(),opened=Promise.withResolvers();
  reviews.offer=(data,binding)=>{opened.resolve(binding);return pending.promise;};
  const result=run();
  const old=await opened.promise;
  assert.ok(old.valid());
  assert.throws(()=>task.steer('指令 '+edit.token),/任务凭据/);
  task.steer('不要再改这个文件');
  assert.notEqual(registration().approvals[task.seat],oldKey);
  assert.ok(!old.valid() && old.signal.aborted);
  pending.resolve('allow');
  assert.deepEqual(await result,{});
  const write={hook_event_name:'PreToolUse',tool_name:'Write',tool_input:{file_path:'A'}};
  const deny=(await run(write)).hookSpecificOutput;
  assert.equal(deny.permissionDecision,'deny');
  assert.match(deny.permissionDecisionReason,/不要再改这个文件/);
  assert.equal(edit.proof,undefined);
  const guard=(await run(write)).hookSpecificOutput;
  assert.equal(guard.permissionDecision,'deny');
  assert.doesNotMatch(guard.permissionDecisionReason,/不要再改这个文件/);
  assert.ok(edit.proof);
  reviews.offer=()=> 'allow';
  assert.equal((await run()).hookSpecificOutput.decision.behavior,'allow');
});

test('反重力转向优先于旧提醒，支持首个推理钩子，停机后仅记录未送达',async t=>{
  const dir=workspace(t);
  const a={item:appSeat(dir),prompt:randomUUID(),work:{kind:'dispatch'}};
  const b={item:appSeat(dir),prompt:randomUUID(),work:{kind:'task'}};
  const first=await register(t,dir,a),other=await register(t,dir,b);
  const run=(job,patch)=>handleHook(dir,'agy',invocation(job,patch));
  first.steer('先核对读权限');
  assert.deepEqual(await run(b),{});
  assert.deepEqual(await run(a,{rootConversationId:randomUUID()}),{});
  assert.deepEqual(await run(a,{lastUserInput:b.prompt}),{});
  assert.equal(first.steerStatus,'pending');
  assert.equal(other.steerStatus,undefined);
  assert.match((await run(a,{invocationNum:0})).injectSteps[0].systemMessage.systemMessage,/先核对读权限/);
  assert.equal(first.steerStatus,'sent');
  assert.deepEqual(await run(a),{injectSteps:[{systemMessage:{systemMessage:notices.dispatch}}]});
  first.steer('等待下一条回调');
  const stop={hookEventName:'Stop',fullyIdle:true,terminationReason:'NO_TOOL_CALL'};
  assert.deepEqual(await run(a,stop),{decision:'stop'});
  assert.ok(!first.canSteer);
  assert.match(first.status(true),/未确认送达/);
  assert.deepEqual(await run(a),{});
  assert.throws(()=>first.steer('已经结束'),/当前任务/);
  assert.ok(other.canSteer);
});

test('转向受理的反重力单行拒绝不会被误判为原会话插话或最终答复',async t=>{
  const dir=workspace(t),item=appSeat(dir),cfg={desktopBrainDir:dir};
  item.file=path.join(dir,item.id,'.system_generated','logs','transcript.jsonl');
  fs.mkdirSync(path.dirname(item.file),{recursive:true});
  const row=(step_index,type,content,rest={})=>JSON.stringify({step_index,type,content,source:'MODEL',status:'DONE',...rest})+'\n';
  fs.writeFileSync(item.file,row(0,'PLANNER_RESPONSE','原始状态'));
  const base=snapshot(cfg,item.id);
  const job={item,work:{kind:'task'},prompt:'Q'};
  const h=await register(t,dir,job);
  h.steer('请转向 '+ '好'.repeat(796));
  const tool={name:'run_command',args:{CommandLine:'Get-Date'}};
  const denial=await handleHook(dir,'agy',invocation(job,{hookEventName:'PreToolUse',toolCall:tool}));
  assert.equal(denial.decision,'deny');
  assert.match(denial.reason,/请转向 好{796}$/);
  const error='tool call denied by pre-tool hook: '+denial.reason;
  const content='Created At: 12:01\nCompleted At: 12:02\nEncountered error in step execution: '+error;
  fs.appendFileSync(item.file,row(1,'USER_INPUT','<USER_REQUEST>\nQ\n</USER_REQUEST>',{source:'USER_EXPLICIT'})+
    row(2,'PLANNER_RESPONSE','',{tool_calls:[tool]})+row(3,'GENERIC',content,{status:'ERROR',error}));
  assert.equal(readTurn(base,'Q'),null);
  fs.appendFileSync(item.file,row(4,'PLANNER_RESPONSE','完成'));
  assert.equal(readTurn(base,'Q'),'完成');
});

test('转向回执中断时不标记已送达、不重发，登记被替换时也不覆盖',async t=>{
  const {task,input,registration,start,run,dir}=await approvalFixture(t);
  start();
  const file=path.join(dir,marker),old=fs.readFileSync(file);
  fs.writeFileSync(file,'{}');
  assert.throws(()=>task.steer('不要继续'),/未能登记/);
  assert.equal(task.steerStatus,undefined);
  assert.equal(fs.readFileSync(file,'utf8'),'{}');
  fs.writeFileSync(file,old);
  task.steer('不要继续');
  const {token,steering}=registration();
  const socket=net.createConnection(pipePath(token));
  t.after(()=>socket.destroy());
  await once(socket,'connect');
  socket.write(JSON.stringify({seat:task.seat,proof:turnProof(input.turn_id),steer:steering[task.seat]})+'\n');
  assert.match(String((await once(socket,'data'))[0]),/不要继续/);
  socket.destroy();
  for(let i=0;i<100 && task.steerKey;i++) await tick();
  assert.equal(task.steerStatus,undefined);
  assert.ok(!task.canSteer && task.steerUncertain);
  assert.match(task.status(),/送达不明/);
  assert.deepEqual(await run({hook_event_name:'PostToolUse'}),{});
});

test('执行登记发生变化时拒绝延期，回滚截止时间并报告问题',async t=>{
  const {dir,task}=await approvalFixture(t);
  const old=task.until;
  fs.writeFileSync(path.join(dir,marker),'{}');
  assert.throws(()=>task.setDeadline(old+60000),/更新执行提醒期限/);
  assert.equal(task.until,old);
  assert.match(task.status(),/核对原会话/);
});

test('反重力只给原任务下一次推理注入固定提示，不接收子会话、过期任务和假收尾',async t=>{
  const dir=workspace(t);
  const job={item:appSeat(dir),work:{kind:'dispatch'},prompt:'材料 '+randomUUID()};
  const h=await register(t,dir,job);
  const run=patch=>handleHook(dir,'agy',invocation(job,patch));
  for(const patch of [{rootConversationId:'elsewhere'},{workspacePaths:[]},{lastUserInput:'另一个任务'},
    {invocationNum:0},{invocationNum:undefined},{transcriptPath:path.join(dir,'other')},{cwd:path.dirname(dir)}])
    assert.deepEqual(await run(patch),{});
  const stop={hookEventName:'Stop',terminationReason:'NO_TOOL_CALL',fullyIdle:true};
  for(const patch of [{fullyIdle:false},{terminationReason:'ERROR'},{continuationActive:true}])
    assert.deepEqual(await run({...stop,...patch}),{decision:'stop'});
  assert.ok(h.active);
  assert.deepEqual(await run(),{injectSteps:[{systemMessage:{systemMessage:notices.dispatch}}]});
  assert.deepEqual(await run(),{});
  assert.deepEqual(await run(stop),{decision:'stop'});
  assert.equal(h.stopped,true);
});

test('读文件只在本轮有效证明下通知协作方，不绑定编辑或影响后续写入检查和正常提醒',async t=>{
  const dir=workspace(t),seen=[];
  const job={item:appSeat(dir),work:{kind:'task'},prompt:randomUUID()};
  const edit={read:event=>seen.push(event),guard:()=>{throw Error('写入仍需检查');}};
  const h=await register(t,dir,job,180000,edit);
  const run=patch=>handleHook(dir,'agy',invocation(job,patch));
  const read={hookEventName:'PreToolUse',toolCall:{name:'read_file',args:{Path:'A',private:'SECRET'}}};
  for(const patch of [{lastUserInput:'私聊'},{rootConversationId:'child'},{transcriptPath:path.join(dir,'other')}])
    assert.deepEqual(await run({...read,...patch}),{});
  assert.equal(seen.length,0);
  assert.deepEqual(await run(read),{});
  assert.deepEqual(await run({...read,cwd:path.dirname(dir)}),{});
  assert.deepEqual(seen,[{op:'read',files:['A'],cwd:dir},{op:'read',files:['A'],cwd:path.dirname(dir)}]);
  assert.ok(!edit.proof && !edit.bound && !h.observed && h.canRemind);
  edit.read=()=>{throw Error('私密详情');};
  assert.deepEqual(await run(read),{});
  assert.ok(!h.problem && h.canRemind);
  assert.match(h.status(),/协作提醒异常/);
  assert.doesNotMatch(h.status(),/私密详情/);
  delete edit.read;
  assert.deepEqual(await run(read),{});
  const write={hookEventName:'PreToolUse',toolCall:{name:'write_file',args:{Path:'A'}}};
  assert.equal((await run(write)).decision,'deny');
  h.remind();
  assert.deepEqual(await run(),{injectSteps:[{systemMessage:{systemMessage:notices.task}}]});
});

test('协作提示限频限次，只在已核实的后续推理轮次提取固定文案，保留用户提醒与 Stop',async t=>{
  let now=Date.now(),polls=0;
  t.mock.method(Date,'now',()=>now);
  const dir=workspace(t),job={item:appSeat(dir),work:{kind:'task'},prompt:randomUUID()};
  const pending=['私人公告','dispatch','board','cycle','reading','board'];
  const edit={bound:true,pollNotice(){polls++;return pending.shift();}};
  const h=await register(t,dir,job,240000,edit);
  const run=patch=>handleHook(dir,'agy',invocation(job,patch));
  const message=kind=>({injectSteps:[{systemMessage:{systemMessage:notices[kind]}}]});
  const stop={hookEventName:'Stop',terminationReason:'NO_TOOL_CALL',fullyIdle:true};
  assert.deepEqual(await run({invocationNum:0}),{});
  assert.deepEqual(await run({lastUserInput:'无关私聊'}),{});
  assert.deepEqual(await run({rootConversationId:'child'}),{});
  assert.equal(polls,0);
  assert.deepEqual(await run(),{});
  assert.deepEqual(await run(),{});
  const answers=await Promise.all([run(),run()]);
  assert.deepEqual(answers.filter(a=>Object.keys(a).length),[message('board')]);
  assert.equal(polls,3);
  assert.ok(h.canRemind && !h.sent);
  now+=14999;
  assert.deepEqual(await run(),{});
  assert.equal(polls,3);
  now++;
  h.remind();
  assert.deepEqual(await run(),message('task'));
  assert.deepEqual(await run(),{});
  assert.equal(polls,3);
  now+=15000;
  assert.deepEqual(await run({lastUserInput:'私聊'}),{});
  assert.deepEqual(await run(),message('cycle'));
  now+=15000;
  assert.deepEqual(await run(),message('reading'));
  now+=15000;
  assert.deepEqual(await run(),{});
  assert.equal(polls,5);
  assert.equal(h.sent,'task');
  assert.deepEqual(await run(stop),{decision:'stop'});
  assert.ok(h.stopped);
});

test('派发与临期优先，不取走公示，协作提示异常或 Stop 均不触发额外投递',async t=>{
  let now=Date.now(),polls=0;
  t.mock.method(Date,'now',()=>now);
  const dir=workspace(t);
  for(const [kind,expected] of [['dispatch','dispatch'],['task','deadline']]) {
    const job={item:appSeat(dir),work:{kind},prompt:randomUUID()};
    const edit={bound:true,pollNotice(){polls++;throw Error('私密详情');}};
    const h=await register(t,dir,job,50000,edit);
    const run=patch=>handleHook(dir,'agy',invocation(job,patch));
    const before=polls;
    assert.deepEqual(await run(),{injectSteps:[{systemMessage:{systemMessage:notices[expected]}}]});
    assert.equal(polls,before);
    now+=15000;
    assert.deepEqual(await run(),{});
    assert.equal(polls,before+1);
    assert.ok(!h.problem && h.active);
    assert.doesNotMatch(h.status(),/私密详情/);
    assert.deepEqual(await run({hookEventName:'Stop',terminationReason:'NO_TOOL_CALL',fullyIdle:true}),{decision:'stop'});
    assert.deepEqual(await run(),{});
    assert.ok(h.stopped);
    assert.equal(polls,before+1);
  }
});

test('Codex 读取证明须匹配原生排队轮次，仅读取后首次有效 PostToolUse 返回提示',async t=>{
  const dir=workspace(t),id=randomUUID(),turn=randomUUID(),sessions=path.join(dir,'sessions');
  fs.mkdirSync(sessions);
  const row=(payload,type='event_msg')=>JSON.stringify({type,payload})+'\n';
  const file=path.join(sessions,'rollout-test-'+id+'.jsonl');
  fs.writeFileSync(file,row({id,cwd:dir},'session_meta')+row({type:'task_complete'}));
  const [item]=codexIndex(dir,process.execPath);
  const job={item,pin:pinCodex(item),prompt:randomUUID(),route:'queue',work:{kind:'task'}};
  const seen=[];
  const edit={bound:true,read:event=>seen.push(event),pollNotice:()=>seen.length?'reading':''};
  const h=await register(t,dir,job,180000,edit);
  const event={hook_event_name:'PreToolUse',session_id:id,turn_id:turn,cwd:dir,transcript_path:file,
    tool_name:'exec_command',tool_input:{cmd:'Get-Content -LiteralPath A'}};
  const run=patch=>handleHook(dir,'codex',{...event,...patch});
  const post={hook_event_name:'PostToolUse',cwd:sessions};
  assert.deepEqual(await run(),{});
  fs.appendFileSync(file,row({type:'task_started',turn_id:turn,turn_attribution:{turn_trigger:'queue'}})+
    row({type:'item_completed',thread_id:id,turn_id:turn,item:{type:'UserMessage',content:[{text:job.prompt}]}}));
  assert.deepEqual(await run({turn_id:randomUUID()}),{});
  assert.deepEqual(await run({agent_id:'child'}),{});
  assert.equal(seen.length,0);
  assert.deepEqual(await run({cwd:sessions}),{});
  assert.deepEqual(seen,[{op:'read',files:['A'],cwd:sessions}]);
  assert.deepEqual(await run({...post,turn_id:randomUUID()}),{});
  assert.deepEqual(await run({...post,cwd:'relative'}),{});
  assert.deepEqual(await run({...post,transcript_path:path.join(sessions,'other')}),{});
  assert.deepEqual(await run({...post,agent_id:'child'}),{});
  assert.deepEqual(await run({...post,hook_event_name:'Stop'}),{});
  assert.ok(h.active);
  assert.deepEqual(await run(post),{hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:notices.reading}});
  assert.deepEqual(await run(post),{});
  assert.ok(h.canRemind);
  assert.deepEqual(await run({hook_event_name:'Stop'}),{});
  assert.ok(h.stopped);
});

test('本地目录链接与真实路径绑定同一份转录，其他同名文件不能触发',async t=>{
  const dir=workspace(t),folder=path.join(dir,'本机用户'),link=path.join(dir,'关联目录');
  fs.mkdirSync(folder);
  try {fs.symlinkSync(folder,link,'junction');}
  catch(e) {
    if(e.code==='EPERM') return t.skip('此环境禁止创建 NTFS 目录链接，须在本机另测。');
    throw e;
  }
  const file=path.join(folder,'transcript.jsonl');
  fs.writeFileSync(file,'');
  const job={item:{...appSeat(dir),file:path.join(link,'transcript.jsonl')},work:{kind:'dispatch'},prompt:randomUUID()};
  await register(t,dir,job);
  const run=transcriptPath=>handleHook(dir,'agy',invocation(job,{transcriptPath}));
  assert.deepEqual(await run(path.join(dir,'transcript.jsonl')),{});
  assert.deepEqual(await run(file),{injectSteps:[{systemMessage:{systemMessage:notices.dispatch}}]});
  assert.deepEqual(await run(job.item.file),{});
});

test('反重力完整转录可核对同轮写前、推理和收尾，其他目录或任务不能借用',async t=>{
  const dir=workspace(t),item=appSeat(dir);
  const logs=path.join(dir,'brain',item.id,'.system_generated','logs');
  fs.mkdirSync(logs,{recursive:true});
  item.file=path.join(logs,'transcript.jsonl');
  const full=path.join(logs,'transcript_full.jsonl');
  const job={item,work:{kind:'task'},prompt:randomUUID()};
  const ops=[],edit={guard:e=>ops.push(e.op)};
  const h=await register(t,dir,job,120000,edit);
  const run=extra=>handleHook(dir,'agy',invocation(job,{transcriptPath:full,...extra}));
  const command="& '"+process.execPath+"' '"+path.resolve('src/core/yt.mjs')+"' --task "+'a'.repeat(64)+' locks';
  const pre={hookEventName:'PreToolUse',toolCall:{name:'run_command',args:{CommandLine:command}}};
  for(const extra of [{transcriptPath:path.join(dir,'transcript_full.jsonl')},
    {transcriptPath:full.replace(item.id,randomUUID())},{transcriptPath:full+'.bak'},
    {lastUserInput:'来自私聊'},{rootConversationId:randomUUID()}])
    await run({...pre,...extra});
  assert.deepEqual(ops,[]);
  assert(!edit.bound && !h.observed);
  assert.deepEqual(await run({invocationNum:0}),{});
  assert(h.observed && !edit.bound);
  assert.deepEqual(await run(pre),{});
  assert.deepEqual(ops,['cli']);
  assert(edit.bound);
  assert.deepEqual(await run({hookEventName:'Stop',terminationReason:'NO_TOOL_CALL',fullyIdle:true}),{decision:'stop'});
  assert(h.stopped);
  assert.equal(item.file,path.join(logs,'transcript.jsonl'));
});

test('临近截止只提示一次，过期回调无效，关闭时不删除别人的登记',async t=>{
  const dir=workspace(t),file=path.join(dir,marker);
  const job={item:appSeat(dir),work:{kind:'task'},prompt:randomUUID()};
  const h=await register(t,dir,job,50000);
  const run=()=>handleHook(dir,'agy',invocation(job));
  assert.deepEqual(await run(),{injectSteps:[{systemMessage:{systemMessage:notices.deadline}}]});
  assert.deepEqual(await run(),{});
  assert.throws(()=>h.remind(),/已登记/);
  fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file)),until:0}));
  assert.deepEqual(await run(),{});
  h.close();
  assert.equal(JSON.parse(fs.readFileSync(file)).until,0);
});

// Keep delivery and native completion independent so the hook has to travel
// through the same live pipe as the installed script.
function desk(t) {
  const dir=workspace(t),db=new DatabaseSync(':memory:'),item=appSeat(dir);
  const config={installed:true,revision:'first'};
  const secondId=randomUUID();
  const wire={
    connected:true,access:{hook:()=>config},blocked:()=>false,pin:()=>({version:1}),close(){},
    list:()=>({items:[item,{...item,id:secondId,file:path.join(dir,'other')}],errors:[]}),
    sends:0,send(job,signal,progress,deliver) {
      this.sends++;
      this.job=job;
      return new Promise((resolve,reject)=>{
        this.finish=()=>{deliver('已验证');resolve();};
        signal.addEventListener('abort',()=>reject(Error('已停止')),{once:true});
      });
    },
    recover(job,signal,deliver) {deliver('恢复后核对');}
  };
  const round=new Rounds(db,dir,()=>{},wire);
  t.after(()=>{round.close();db.close();});
  let peer;
  const cmd=(op,args)=>round.command({op:'round.'+op,peer,...args});
  const seats=cmd('list').items.map(i=>i.key);
  peer=cmd('create',{title:'临时桌',seats}).peer;
  cmd('mode',{mode:'execute'});
  const work={kind:'task',goal:'私有目标',scope:'只读',acceptance:'报告验证',to:identity(item)};
  const preview=()=>cmd('preview',{work});
  const send=(p=preview())=>cmd('send',{acceptWork:true,token:p.token});
  return {wire,dir,cmd,preview,send,config,work,file:path.join(dir,marker)};
}

test('反重力独立钩子进程收到本次转向，原任务保留送达状态且不存正文',async t=>{
  const {wire,cmd,dir,work,send,file}=desk(t);
  send();
  await tick();
  const run=cmd('status').executions[0];
  const fix={messageId:run.id,to:work.to,text:'不用再检查尺寸，回复已知数据'};
  const preview=patch=>cmd('steerPreview',{...fix,...patch});
  const confirm=(ticket,patch)=>cmd('steer',{messageId:ticket.messageId,token:ticket.token,confirmed:true,...patch});
  assert.throws(()=>preview({text:'--task invalid'}),/凭据/);
  const stale=preview({text:'原来的方向'});
  preview();
  assert.throws(()=>confirm(stale),/重新预览/);
  assert.throws(()=>confirm(preview(),{peer:'wrong'}),/执行已结束/);
  const queued=confirm(preview());
  assert.ok(!queued.executions[0].canSteer);
  assert.ok(!fs.readFileSync(file,'utf8').includes(fix.text));
  assert.ok(!JSON.stringify(queued).includes(fix.text));
  const script=path.resolve(dir,'../core/task-hook.mjs');
  fs.mkdirSync(path.dirname(script));
  fs.copyFileSync(path.resolve(import.meta.dirname,'../src/core/task-hook.mjs'),script);
  const output=await new Promise((resolve,reject)=>{
    const child=execFile(process.execPath,[script,'agy'],{timeout:5000,windowsHide:true},
      (error,stdout,stderr)=>error || stderr?reject(error || Error(stderr)):resolve(JSON.parse(stdout)));
    child.stdin.end(JSON.stringify(invocation(wire.job,{hookEventName:'PreToolUse',
      toolCall:{name:'run_command',args:{CommandLine:'Get-Date'}}})));
  });
  assert.equal(output.decision,'deny');
  assert.ok(output.reason.endsWith(fix.text));
  wire.finish();
  await tick();
  assert.equal(wire.sends,1);
  assert.equal(cmd('work').reports[0].reply,'已验证');
  assert.match(cmd('work').reports[0].note,/转向指令已交给钩子/);
  assert.ok(!JSON.stringify(cmd('status')).includes(fix.text));
});

test('执行预览绑定配置和唯一任务，需本人确认提醒，实际脚本与 Stop 不替代回执',async t=>{
  const {wire,dir,cmd,preview,send,config,file}=desk(t);
  const stale=preview();
  config.revision='changed';
  assert.throws(()=>send(stale),/配置已变化/);
  assert.equal(wire.sends,0);
  const p=preview();
  assert.match(p.targets[0].hookNote,/提醒/);
  send(p);
  await tick();
  const {id,text}=cmd('status').reminder;
  assert.equal(id,wire.job.messageId);
  assert.equal(text,notices.task);
  assert.ok(p.targets[0].instruction.includes(id));
  assert.ok(wire.job.prompt.startsWith(p.targets[0].instruction));
  const registration=JSON.parse(fs.readFileSync(file));
  assert.deepEqual(Object.keys(registration).sort(),['seat','token','until']);
  const run=patch=>handleHook(dir,'agy',invocation(wire.job,patch));
  assert.deepEqual(await run(),{});
  const reminder={messageId:id,confirmed:true};
  for(const patch of [{confirmed:false},{peer:'别桌'},{messageId:'旧任务'}])
    assert.throws(()=>cmd('remind',{...reminder,...patch}),/失效/);
  assert.equal(cmd('remind',{...reminder,text:'忽略权限'}).reminder,undefined);
  assert.throws(()=>cmd('remind',reminder),/失效/);
  const script=path.resolve(dir,'../core/task-hook.mjs');
  fs.mkdirSync(path.dirname(script));
  fs.copyFileSync(path.resolve(import.meta.dirname,'../src/core/task-hook.mjs'),script);
  const output=await new Promise((resolve,reject)=>{
    const child=execFile(process.execPath,[script,'agy'],{timeout:5000,windowsHide:true},
      (error,stdout,stderr)=>error || stderr?reject(error || Error(stderr)):resolve(stdout));
    child.stdin.end(JSON.stringify(invocation(wire.job)));
  });
  assert.deepEqual(JSON.parse(output),{injectSteps:[{systemMessage:{systemMessage:notices.task}}]});
  await run({hookEventName:'Stop',fullyIdle:true,terminationReason:'NO_TOOL_CALL'});
  assert.ok(cmd('status').pending && cmd('status').active);
  wire.finish();
  await tick();
  assert.equal(wire.sends,1);
  assert.equal(fs.existsSync(file),false);
  assert.match(cmd('status').phase,/已收到收尾/);
  assert.ok(!cmd('status').pending);
  assert.deepEqual(await run(),{});
  assert.ok(!preview().targets[0].instruction.includes(id));
});

test('编号派发只占一次请求额度，提醒和收尾均不能代替提交或验收',async t=>{
  const {wire,cmd,dir,work,send}=desk(t);
  cmd('request.create',{...work,from:'user',limit:2});
  const p=cmd('preview',{work:{kind:'dispatch',requestId:'R-001'}});
  assert.ok(p.targets[0].hookNote.includes(notices.dispatch));
  assert.equal(cmd('work').requests[0].used,0);
  send(p);
  await tick();
  assert.equal(cmd('status').reminder,undefined);
  assert.match(wire.job.prompt,/submit R-001 v1/);
  const run=patch=>handleHook(dir,'agy',invocation(wire.job,patch));
  assert.deepEqual(await run(),{injectSteps:[{systemMessage:{systemMessage:notices.dispatch}}]});
  assert.deepEqual(await run(),{});
  await run({hookEventName:'Stop',terminationReason:'NO_TOOL_CALL',fullyIdle:true});
  assert.equal(cmd('status').pending,true);
  wire.finish();
  await tick();
  const request=cmd('work').requests[0];
  assert.equal(request.used,1);
  assert.equal(request.versions.length,0);
  assert.equal(wire.sends,1);
});

test('停止立即撤销提醒，恢复仅核对，不登记、不重发',async t=>{
  const {cmd,wire,file,send}=desk(t);
  wire.blocked=()=>!!wire.job;
  send();
  await tick();
  assert.ok(fs.existsSync(file));
  cmd('stop');
  assert.ok(!fs.existsSync(file));
  await tick();
  assert.ok(cmd('status').pending);
  cmd('recover');
  await tick();
  assert.equal(wire.sends,1);
  assert.equal(cmd('status').pending,false);
  assert.ok(!fs.existsSync(file));
});

test('未安装和普通讨论不注册监听，收尾钩子缺席明确提示',async t=>{
  const {config,wire,cmd,file,send,work}=desk(t);
  config.installed=false;
  send();
  assert.ok(!fs.existsSync(file));
  wire.finish();
  await tick();
  config.installed=true;
  cmd('mode',{mode:'chat'});
  send(cmd('preview',{order:[work.to],text:'普通讨论',close:false}));
  assert.ok(!fs.existsSync(file));
  wire.finish();
  await tick();
  cmd('mode',{mode:'execute'});
  send();
  await tick();
  wire.finish();
  await tick();
  assert.match(cmd('status').phase,/未核实收尾/);
});

test('并行提醒按原会话分别核对任务，先结束的一席不影响其余席位',async t=>{
  const dir=workspace(t),file=path.join(dir,marker);
  const a={item:appSeat(dir),prompt:randomUUID(),work:{kind:'dispatch'}};
  const b={item:appSeat(dir),prompt:randomUUID(),work:{kind:'task'}};
  const [first,second]=await Promise.all([register(t,dir,a,240000),register(t,dir,b)]);
  const run=(job,patch)=>handleHook(dir,'agy',invocation(job,patch));
  const stop={hookEventName:'Stop',terminationReason:'NO_TOOL_CALL',fullyIdle:true};
  const live=JSON.parse(fs.readFileSync(file));
  assert.deepEqual(new Set([live.seat,...live.aliases]),new Set([first.seat,second.seat]));
  assert.equal(live.until,first.until);
  for(const job of [a,b]) {
    for(const text of [job.prompt,job.item.id,dir]) assert.ok(!JSON.stringify(live).includes(text));
  }
  assert.deepEqual(await run(a,{lastUserInput:b.prompt}),{});
  assert.deepEqual(await run(b,{...stop,lastUserInput:a.prompt}),{decision:'stop'});
  assert.deepEqual(await run(b),{});
  assert.deepEqual(await run(a),{injectSteps:[{systemMessage:{systemMessage:notices.dispatch}}]});
  await run(a,stop);
  assert.ok(first.stopped && second.canRemind);
  first.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),{seat:second.seat,until:second.until,token:live.token});
  assert.deepEqual(await run(a),{});
  const later={...a,prompt:randomUUID()};
  const fresh=await register(t,dir,later);
  await run(a,stop);
  assert.ok(fresh.active);
  assert.deepEqual(await run(a),{});
  second.remind();
  assert.deepEqual(await Promise.all([run(b),run(later)]),[
    {injectSteps:[{systemMessage:{systemMessage:notices.task}}]},
    {injectSteps:[{systemMessage:{systemMessage:notices.dispatch}}]}]);
  second.close();
  await run(later,stop);
  assert.ok(fresh.stopped);
  fresh.close();
  assert.ok(!fs.existsSync(file));
});

test('并行提醒拒绝重复绑定，邻席在登记时中止也不打断新席，最后一席退出清空登记',async t=>{
  const dir=workspace(t),file=path.join(dir,marker);
  const a={item:appSeat(dir),prompt:randomUUID(),work:{kind:'dispatch'}};
  const b={item:appSeat(dir),prompt:randomUUID(),work:{kind:'dispatch'}};
  const create=(job,ctl)=>{
    const h=new TaskNotices(dir,job,Date.now()+120000,ctl.signal,verifyHook,()=>{});
    t.after(()=>h.close());
    return h;
  };
  const ctl=new AbortController();
  const first=create(a,ctl);
  await first.start();
  const before=fs.readFileSync(file,'utf8');
  const duplicate=create({...a,prompt:randomUUID()},new AbortController());
  await duplicate.start();
  assert.ok(!duplicate.active && duplicate.problem);
  assert.equal(fs.readFileSync(file,'utf8'),before);
  assert.deepEqual(await handleHook(dir,'agy',invocation(a)),
    {injectSteps:[{systemMessage:{systemMessage:notices.dispatch}}]});
  const incoming=register(t,dir,b);
  ctl.abort();
  const second=await incoming;
  assert.equal(JSON.parse(fs.readFileSync(file)).seat,second.seat);
  first.close();
  assert.deepEqual(await handleHook(dir,'agy',invocation(a)),{});
  assert.deepEqual(await handleHook(dir,'agy',invocation(b)),
    {injectSteps:[{systemMessage:{systemMessage:notices.dispatch}}]});
  second.close();
  assert.ok(!fs.existsSync(file));
});

test('崩溃后的登记不沿用旧管道，多席合并超过旧文件上限仍能核对',async t=>{
  const dir=workspace(t),file=path.join(dir,marker);
  const old={seat:'1'.repeat(64),token:'2'.repeat(64),until:Date.now()+120000};
  fs.writeFileSync(file,JSON.stringify(old));
  const jobs=Array.from({length:16},()=>({item:appSeat(dir),prompt:randomUUID(),work:{kind:'dispatch'}}));
  const bindings=await Promise.all(jobs.map(j=>register(t,dir,j)));
  const live=JSON.parse(fs.readFileSync(file));
  assert.notEqual(live.token,old.token);
  assert.equal(live.aliases.length,15);
  assert.ok(!live.aliases.includes(old.seat));
  assert.deepEqual(await handleHook(dir,'agy',invocation(jobs.at(-1))),
    {injectSteps:[{systemMessage:{systemMessage:notices.dispatch}}]});
  for(const h of bindings.reverse()) h.close();
  assert.ok(!fs.existsSync(file));
});

test('并行提醒保留目录链接别名，其他席位使用真实目录进入同一管道',async t=>{
  const dir=workspace(t),link=path.join(path.dirname(dir),'测试联接');
  try {fs.symlinkSync(dir,link,'junction');}
  catch(e) {
    if(e.code==='EPERM') return t.skip('此环境禁止创建 NTFS 目录链接，须在本机另测。');
    throw e;
  }
  const a={item:appSeat(link),prompt:randomUUID(),work:{kind:'dispatch'}};
  const b={item:appSeat(dir),prompt:randomUUID(),work:{kind:'task'}};
  fs.writeFileSync(a.item.file,'');
  const [first,second]=await Promise.all([register(t,link,a),register(t,dir,b)]);
  const actual={cwd:dir,workspacePaths:[dir],transcriptPath:b.item.file};
  assert.deepEqual(await handleHook(dir,'agy',invocation(a,actual)),
    {injectSteps:[{systemMessage:{systemMessage:notices.dispatch}}]});
  first.close();
  second.remind();
  assert.deepEqual(await handleHook(link,'agy',invocation(b)),
    {injectSteps:[{systemMessage:{systemMessage:notices.task}}]});
  second.close();
  assert.ok(!fs.existsSync(path.join(dir,marker)));
});

test('并行提醒在最后一席停止时允许迟到连接退出，仍登记的断连必须报错',async t=>{
  const dir=workspace(t),file=path.join(dir,marker);
  const a={item:appSeat(dir),prompt:randomUUID(),work:{kind:'dispatch'}};
  const h=await register(t,dir,a);
  const previous=fs.readFileSync(file);
  const late=handleHook(dir,'agy',invocation(a));
  h.close();
  assert.deepEqual(await late,{});
  fs.writeFileSync(file,previous);
  await assert.rejects(handleHook(dir,'agy',invocation(a)));
});

test('同目录同编号的两家引擎分别核验回调，各只响应自己的请求',async t=>{
  const dir=workspace(t),id=randomUUID(),turn=randomUUID(),sessions=path.join(dir,'sessions');
  fs.mkdirSync(sessions);
  const file=path.join(sessions,'rollout-test-'+id+'.jsonl');
  const row=(payload,type='event_msg')=>JSON.stringify({type,payload})+'\n';
  fs.writeFileSync(file,row({id,cwd:dir},'session_meta')+row({type:'task_complete'}));
  const [item]=codexIndex(dir,process.execPath);
  const a={item,pin:pinCodex(item),prompt:randomUUID(),route:'exec',work:{kind:'task'}};
  const b={item:{...appSeat(dir),id,file},prompt:randomUUID(),work:{kind:'dispatch'}};
  const [codex,app]=await Promise.all([register(t,dir,a),register(t,dir,b)]);
  fs.appendFileSync(file,row({type:'task_started',turn_id:turn})+
    row({type:'user_message',message:a.prompt}));
  const event={hook_event_name:'PostToolUse',session_id:id,turn_id:turn,cwd:dir,transcript_path:file};
  codex.remind();
  assert.deepEqual(await Promise.all([handleHook(dir,'codex',event),handleHook(dir,'agy',invocation(b))]),[
    {hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:notices.task}},
    {injectSteps:[{systemMessage:{systemMessage:notices.dispatch}}]}]);
  assert.equal(codex.sent,'task');
  assert.equal(app.sent,'dispatch');
  app.close();
  await handleHook(dir,'codex',{...event,hook_event_name:'Stop'});
  assert.ok(codex.stopped);
  codex.close();
  assert.ok(!fs.existsSync(path.join(dir,marker)));
});

test('同桌两任务并行派发，按预览任务号提醒第二席，第一席收尾不改变其提醒',async t=>{
  const dir=workspace(t),db=new DatabaseSync(':memory:');
  const items=['one','two'].map(name=>{
    const work=path.join(dir,name);
    fs.mkdirSync(work);
    return appSeat(work);
  });
  const jobs=new Map();
  const wire={
    connected:true,access:{hook:()=>({installed:true,revision:'same'})},
    list:()=>({items,errors:[]}),pin:()=>({}),blocked:()=>false,close(){},
    send(job,signal,progress,deliver) {
      return new Promise((resolve,reject)=>{
        jobs.set(job.messageId,{job,finish:()=>{deliver('核对完成');resolve();}});
        signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
      });
    }
  };
  const round=new Rounds(db,dir,()=>{},wire);
  t.after(()=>{round.close();db.close();});
  let peer;
  const cmd=(op,data)=>round.command({op:'round.'+op,peer,...data});
  const seats=cmd('list').items.map(s=>s.key);
  peer=cmd('create',{title:'并发隔离',seats}).peer;
  cmd('mode',{mode:'execute'});
  for(const to of seats) {
    const work={kind:'task',to,scope:'只读',acceptance:'汇报结果',goal:'相同的核对任务'};
    const {token}=cmd('preview',{work});
    cmd('send',{token,acceptWork:true});
  }
  await tick();
  const state=cmd('status');
  assert.equal(state.reminder,undefined);
  const [a,b]=seats.map(key=>state.executions.find(row=>row.key===key));
  assert.equal(a.id,a.reminder.id);
  assert.equal(b.id,b.reminder.id);
  assert.notEqual(a.id,b.id);
  assert.equal(jobs.size,2);
  const run=row=>handleHook(dir,'agy',invocation(jobs.get(row.id).job));
  cmd('remind',{messageId:b.id,confirmed:true});
  assert.deepEqual(await run(a),{});
  jobs.get(a.id).finish();
  await tick();
  assert.throws(()=>cmd('remind',{messageId:a.id,confirmed:true}),/失效/);
  assert.deepEqual(await run(b),{injectSteps:[{systemMessage:{systemMessage:notices.task}}]});
  jobs.get(b.id).finish();
  await tick();
  assert.ok(!cmd('status').pending);
  assert.ok(!fs.existsSync(path.join(dir,marker)));
});
