import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';
import {DesktopBridge,sign,snapshot,readTurn} from '../src/core/relay/agy-desktop.mjs';
import {DesktopReview,waiting} from '../src/core/relay/agy-card.mjs';
import {RoundApprovals} from '../src/core/round-approvals.mjs';
import {notices} from '../src/core/task-hook.mjs';

// Use the real transcript, in-flight marker, SQLite reader and turn parser.
// Both the App and its UI worker are simulated. No desktop process is started.
const row=(step_index,data)=>JSON.stringify({step_index,source:'MODEL',status:'DONE',...data})+'\n';
const reply=(step,text)=>row(step,{type:'PLANNER_RESPONSE',content:text});
const command='Get-Date';
const call=(args={})=>({name:'run_command',args:{CommandLine:JSON.stringify(command),...args}});
const request=(...tool_calls)=>row(2,{type:'PLANNER_RESPONSE',tool_calls});
const denial='permission check failed for command "Get-Date": user denied permission to run command:\n'+
  'Get-Date\nThe following instruction was provided by the user as an alternative: 取消';
const result=(error)=>row(3,{type:'GENERIC',content:'private tool result',...(error?{status:'ERROR',error}:{})});
const first=reply(0,'初始状态');
const question=row(1,{type:'USER_INPUT',source:'USER_EXPLICIT',content:'<USER_REQUEST>\nQ\n</USER_REQUEST>'});
const peer='table-'+'a'.repeat(64);
const live={user:1,step:3,args:call().args};
const stream='stream reading error: unexpected EOF';
const eof='request failed: Post "https://example.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF';
const retry=(n,i,message)=>row(n,{source:'SYSTEM',type:'ERROR_MESSAGE',error_code:2,
  error:'API error (attempt '+i+'): '+message});
const partial=n=>row(n,{type:'PLANNER_RESPONSE',status:'ERROR',error_code:2,error:stream,content:'半段答复'});
async function until(f) {
  const end=Date.now()+3000;
  while(!f()) {
    assert.ok(Date.now()<end,'等待模拟审批步骤超时');
    await pause(5);
  }
}

function fixture(t) {
  const root=path.resolve(import.meta.dirname,'../artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'模拟审批-'));
  const id=randomUUID(),cwd=path.join(dir,'原会话 A'),brain=path.join(dir,'brain');
  const file=path.join(brain,id,'.system_generated','logs','transcript.jsonl');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,first);
  const item={harness:'agy',source:'desktop',id,cwd,file};
  const cfg={dataDir:dir,desktopBrainDir:brain,enabled:true,
    desktopRelay:{enabled:true,grants:[{peer,sessionId:id,workspace:cwd}]}};
  const database=path.join(dir,'conversation_summaries.db');
  const db=new DatabaseSync(database);
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, workspace_uris TEXT, status TEXT, step_count INTEGER, last_user_input_step_index INTEGER,raw_summary BLOB)');
  const detail=Buffer.from([32,9,10,8,...Buffer.from(command)]);
  const raw=Buffer.from([66,detail.length+4,10,detail.length,...detail,16,3]);
  const entry=[id,JSON.stringify([pathToFileURL(cwd).href]),'CASCADE_RUN_STATUS_RUNNING',4,1,raw];
  db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)').run(...entry);
  db.close();
  const update=patch=>{
    const d=new DatabaseSync(database);
    try {
      d.exec('DELETE FROM conversation_summaries');
      d.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)').run(...Object.assign([...entry],patch));
    } finally { d.close(); }
  };

  const offers=[],notices=[],opens=[],submissions=[],delivered=[],released=[],phases=[];
  const reviews={
    offer(info,{valid,signal}) {
      const decision=Promise.withResolvers();
      signal.addEventListener('abort',()=>decision.resolve(null),{once:true});
      offers.push({info,decision,valid,signal});
      return decision.promise;
    },
    report:msg=>notices.push(msg),manual:msg=>notices.push(msg)
  };
  const ui={
    async open(req) {
      opens.push(req);
      const key='fake-'+randomUUID();
      return {key,alive:()=>!released.includes(key),release:async()=>{released.push(key);return true;}};
    },
    async submit(req,valid) {
      assert.equal(valid(),true);
      submissions.push(req);
      return 'submitted';
    }
  };
  const bridge=new DesktopBridge(ui);
  let active=true, done;
  const append=text=>fs.appendFileSync(file,text);
  const poll=action=>{
    const nonce=Date.now()+'-'+randomUUID();
    return JSON.parse(bridge.poll('test',{'x-yuan-action':action,'x-yuan-nonce':nonce,
      'x-yuan-proof':sign('test',nonce+'/'+action)}).payload);
  };
  const start=async({enabled=true,tools=[call()],sent=true,channel=reviews,messageId=randomUUID()}={})=>{
    done=bridge.run(cfg,peer,item,'Q',()=>active,{messageId,tick:5,stableMs:10,
      reviews:enabled?channel:undefined,activity:stage=>phases.push(stage),deliver:value=>delivered.push(value)});
    done.catch(()=>{});
    await until(()=>bridge.jobs.size);
    const task=poll('claim');
    append(question+request(...tools));
    const send=()=>poll('sent/'+task.requestId);
    if(sent) send();
    return {done,send};
  };
  const stop=()=>{active=false;};
  t.after(async()=>{
    stop();
    await done?.catch(()=>{});
    assert.equal(path.dirname(fs.realpathSync.native(dir)),fs.realpathSync.native(root));
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
  });
  return {database,item,cfg,append,start,stop,update,offers,reviews,ui,notices,opens,submissions,delivered,released,phases,bridge};
}

test('反重力工具间遇到断流可等待原轮重试，半段回复不转发、不重发',async t=>{
  const f=fixture(t);
  const {done}=await f.start({tools:[{name:'read_file',args:{}}],enabled:false});
  f.append(result()+retry(4,1,eof));
  await until(()=>f.phases.at(-1)?.includes('连接中断'));
  f.append(row(5,{type:'PLANNER_RESPONSE',tool_calls:[call()]})+row(6,{type:'GENERIC',exit_code:1})+partial(7));
  assert.deepEqual(f.delivered,[]);
  f.append(retry(8,1,stream)+retry(9,2,eof)+reply(10,'最终报告'));
  assert.equal(await done,'最终报告');
  assert.deepEqual(f.delivered,['最终报告']);
  assert.deepEqual(f.submissions,[]);
});

test('断流恢复不跨用户消息、不忽略工具和不匹配的异常，不以半段结果冒充回执',t=>{
  const {item,cfg}=fixture(t);
  const base=snapshot(cfg,item.id);
  const read=body=>{
    fs.writeFileSync(item.file,first+question+body);
    return readTurn(base,'Q');
  };
  assert.equal(read(partial(2)),null);
  assert.equal(read(partial(2)+retry(3,1,stream)),null);
  for(const invalid of [retry(2,2,eof),retry(2,1,'arbitrary error'),partial(2)+reply(3,'跳过重试'),
    partial(2)+retry(3,1,eof),request(call())+retry(3,1,eof),
    reply(2,'已结束')+retry(3,1,eof),retry(2,1,eof)+row(3,{type:'USER_INPUT',source:'USER_EXPLICIT'}),
    row(2,{type:'PLANNER_RESPONSE',status:'ERROR',error_code:2,error:stream,tool_calls:[call()]})])
    assert.throws(()=>read(invalid));
});

const redirect='【圆桌用户转向】暂停旧操作，按本条指令调整。原任务授权范围不变，超出请停下报告。【新指令】';
const injected=(step,body,extra={})=>row(step,{source:'SYSTEM_SDK',type:'SYSTEM_MESSAGE',
  content:'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n'+
    '<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n'+body+'\n</SYSTEM_MESSAGE>',...extra});

test('反重力工具完成后转向，原生注入记录不算答复，下一条最终回报只收一次',async t=>{
  const f=fixture(t);
  const {done}=await f.start({enabled:false});
  f.append(result()+injected(4,redirect+'换用新标记后收尾'));
  await until(()=>f.phases.at(-1)?.includes('模型处理中'));
  assert.deepEqual(f.delivered,[]);
  f.append(reply(5,'新标记'));
  assert.equal(await done,'新标记');
  assert.deepEqual(f.delivered,['新标记']);
  assert.deepEqual(f.submissions,[]);
});

test('反重力转向后重开，仅从原标记恢复最终结果，不重投',async t=>{
  const f=fixture(t);
  const {done}=await f.start({enabled:false});
  f.append(result()+injected(4,redirect+'结束'));
  f.stop();
  await assert.rejects(done);
  const bridge=new DesktopBridge(),results=[];
  const recover=()=>bridge.recover(f.cfg,peer,f.item,()=>true,value=>results.push(value),5);
  await assert.rejects(recover(),/仍待核对/);
  f.append(reply(5,'核对通过'));
  assert.equal(await recover(),true);
  assert.equal(await recover(),false);
  assert.deepEqual(results,['核对通过']);
  assert.equal(bridge.jobs.size,0);
});

test('反重力仅识别完整圆桌提醒与单行转向，未知注入、未完工具和额外消息仍停下核对',t=>{
  const {item,cfg}=fixture(t),base=snapshot(cfg,item.id);
  const read=tail=>{
    fs.writeFileSync(item.file,first+question+tail);
    return readTurn(base,'Q');
  };
  for(const body of [...Object.values(notices),redirect+'好'.repeat(800)]) {
    assert.equal(read(injected(2,body)),null);
    assert.equal(read(injected(2,body)+reply(3,'收到')),'收到');
  }
  const valid=redirect+'调整';
  for(const body of ['其他钩子','【圆桌提醒】未知内容',redirect,valid+'\n外部消息',valid+'\u200B',
    valid+'<USER_REQUEST>',valid+'--task key',redirect+'好'.repeat(801)])
    assert.throws(()=>read(injected(2,body)+reply(3,'拒收')));
  for(const extra of [{source:'SYSTEM'},{status:'ERROR'},{type:'USER_INPUT'},{tool_calls:[call()]},
    {error:'异常'},{truncated_fields:['content']},{content:valid}])
    assert.throws(()=>read(injected(2,valid,extra)+reply(3,'拒收')));
  for(const tail of [request(call())+injected(3,valid),reply(2,'收尾')+injected(3,valid),
    injected(2,valid)+injected(3,valid),injected(2,valid)+row(3,{type:'USER_INPUT',source:'USER_EXPLICIT'})])
    assert.throws(()=>read(tail));
});

test('原生工具等待不能单独充当待批证据，核对实时索引的会话、工作区、轮次和操作',t=>{
  const f=fixture(t);
  const match=()=>waiting(f.database,f.item,{...live,command});
  assert.equal(match(),true);
  for(const patch of [{0:randomUUID()},{1:'[]'},{2:'IDLE'},{3:7},{4:0},{5:Buffer.alloc(0)}]) {
    f.update(patch);
    assert.equal(match(),false);
  }
  f.update({5:Buffer.from([66,50,12])});
  assert.throws(match);
  f.update({});
  assert.equal(waiting(f.database,f.item,{...live,command:'other'}),false);
});

test('审批未开启时不探查卡片，未知索引也不影响正常收尾',async t=>{
  const f=fixture(t);
  f.update({5:Buffer.from([255])});
  const {done}=await f.start({enabled:false});
  await until(()=>f.phases.includes('等待工具结果'));
  f.append(result()+reply(4,'结束'));
  assert.equal(await done,'结束');
  assert.deepEqual([f.opens,f.notices,f.offers],[[],[],[]]);
});

test('协作权限不满足时不打开审批，等待中失去权限也不提交',async t=>{
  for(const initial of [false,true]) {
    const f=fixture(t);
    let allowed=initial;
    f.reviews.canReview=(cmd,cwd)=>allowed && cmd===command && cwd===f.item.cwd;
    const {done}=await f.start();
    if(initial) {
      await until(()=>f.offers.length);
      allowed=false;
      assert.equal(f.offers[0].valid(),false);
      f.offers[0].decision.resolve('allow');
    }
    await until(()=>f.notices.length);
    assert.equal(f.opens.length,initial?1:0);
    assert.equal(f.offers.length,initial?1:0);
    assert.equal(f.submissions.length,0);
    f.append(result()+reply(4,'结束'));
    assert.equal(await done,'结束');
  }
});

test('普通工具等待和多项工具调用都不弹出审批，不误发手工审批提醒',async t=>{
  for(const tools of [[call({CommandLine:JSON.stringify('ordinary\noperation')})],[call(),call()]]){
    const f=fixture(t);
    if(tools.length===1) f.update({5:Buffer.alloc(0)});
    const {done}=await f.start({tools});
    await until(()=>f.phases.includes('等待工具结果'));
    f.append(result()+(tools.length===2?row(4,{type:'GENERIC'}):'')+reply(tools.length+3,'结束'));
    assert.equal(await done,'结束');
    assert.deepEqual([f.opens,f.notices,f.offers],[[],[],[]]);
  }
});

test('反重力已批命令后读取文件，单列当前工具与上次决定，不代批文件权限',async t=>{
  const f=fixture(t);
  const {done}=await f.start();
  await until(()=>f.offers.length===1);
  f.offers[0].decision.resolve('allow');
  await until(()=>f.released.length===1);
  const read={name:'read_file',args:{Path:JSON.stringify('private-file.mjs')}};
  f.append(result()+row(4,{type:'PLANNER_RESPONSE',tool_calls:[read]}));
  await until(()=>f.phases.at(-1)?.includes('等待读取文件结果'));
  assert.match(f.phases.at(-1),/如需审批.*反重力原窗口/);
  assert.doesNotMatch(f.phases.at(-1),/等待桌面审批|private-file/);
  assert.match(f.notices.at(-1),/上次.*已提交/);
  assert.doesNotMatch(f.notices.at(-1),/等待反重力回报/);
  assert.equal(f.opens.length,1);
  assert.equal(f.offers.length,1);
  assert.equal(f.submissions.length,1);
  f.append(row(5,{type:'GENERIC'})+reply(6,'读取完成'));
  assert.equal(await done,'读取完成');
});

test('接入圆桌本地审批队列，仅正确的任务编号和卡片可以提交，提交后不再重复',async t=>{
  const f=fixture(t), ctrl=new AbortController(), messageId=randomUUID();
  const local=new RoundApprovals({peer,item:f.item,messageId,inputNumber:12},'甲',null,
    {until:Infinity,waiting(){}},ctrl.signal,()=>{});
  t.after(()=>ctrl.abort());
  const {done}=await f.start({channel:local.channel,messageId});
  await until(()=>local.rows().length);
  const [card]=local.rows();
  assert.equal(card.inputNumber,12);
  assert.equal(card.command,command);
  assert.equal(card.sessionId,f.item.id);
  const choice={peer,messageId,approvalId:card.id,choice:'allow',confirmed:true};
  for(const patch of [{messageId:randomUUID()},{approvalId:randomUUID()},{confirmed:false}]){
    assert.throws(()=>local.decide({...choice,...patch}));
    assert.deepEqual(f.submissions,[]);
  }
  local.decide(choice);
  assert.throws(()=>local.decide(choice));
  await until(()=>f.released.length);
  assert.equal(f.submissions.length,1);
  assert.deepEqual(local.rows(),[]);
  f.append(result()+reply(4,'成功'));
  assert.equal(await done,'成功');
});

for(const action of ['allow','deny']) test('三方核对后仅提交用户的单次决定 '+action+'，仍等待原生最终答复',async t=>{
  const f=fixture(t);
  const {done,send}=await f.start({sent:false});
  await until(()=>f.phases.includes('等待投递回执'));
  assert.deepEqual(f.opens,[]);
  send();
  await until(()=>f.offers.length);
  const {info,decision,valid}=f.offers[0];
  assert.deepEqual(info,{command,cwd:f.item.cwd,tool:'run_command'});
  assert.equal(valid(),true);
  assert.deepEqual(f.submissions,[]);
  decision.resolve(action);
  decision.resolve(action==='allow'?'deny':'allow');
  await until(()=>f.released.length);
  assert.equal(valid(),false);
  assert.deepEqual(f.submissions,[{id:f.item.id,key:f.released[0],command,action,reason:action==='deny'?'取消':''}]);
  assert.match(f.notices[0],/已提交/);
  f.append(result(action==='deny'?denial:null));
  await until(()=>f.phases.includes(action==='deny'?'已拒绝命令，等待反重力回报':'模型处理中'));
  assert.deepEqual(f.delivered,[]);
  f.append(reply(4,'最终答复'));
  assert.equal(await done,'最终答复');
  assert.deepEqual(f.delivered,['最终答复']);
  assert.equal(f.offers.length,1);
});

test('原窗口处理或停止后撤销卡片，迟到的用户决定无效',async t=>{
  for(const cancel of [false,true]){
    const f=fixture(t);
    const {done}=await f.start();
    await until(()=>f.offers.length);
    const offer=f.offers[0];
    if(cancel) {
      f.stop();
      await assert.rejects(done,/停止等待/);
      assert.equal(f.bridge.pending(f.cfg,peer,f.item),true);
    } else {
      f.append(result()+reply(4,'原窗口已处理'));
      assert.equal(await done,'原窗口已处理');
    }
    assert.ok(offer.signal.aborted);
    offer.decision.resolve('allow');
    assert.equal(offer.valid(),false);
    assert.deepEqual(f.submissions,[]);
    assert.equal(f.released.length,1);
  }
});

test('命令、工作区或索引步骤变化立即失效，不能换卡重投',async t=>{
  for(const change of ['command','cwd','step']) {
    const f=fixture(t);
    let current=live;
    const review=new DesktopReview({item:f.item,file:f.database,ui:f.ui,reviews:f.reviews,read:()=>current});
    review.update(current);
    await until(()=>f.offers.length);
    const offer=f.offers[0];
    if(change==='step') f.update({3:7});
    else current={...live,args:call(change==='command'?{CommandLine:'"Get-Time"'}:{Cwd:JSON.stringify(path.dirname(f.item.cwd))}).args};
    assert.equal(offer.valid(),false);
    review.update(current);
    offer.decision.resolve('allow');
    await until(()=>f.released.length);
    current=live;
    f.update({});
    review.update(current);
    await review.close();
    assert.ok(offer.signal.aborted);
    assert.equal(f.opens.length,1);
    assert.deepEqual(f.submissions,[]);
  }
});

test('独占窗口直至还原，超时或提交结果不明时不再提交同一步',async t=>{
  const a=fixture(t),b=fixture(t);
  const make=f=>new DesktopReview({item:f.item,file:f.database,ui:f.ui,reviews:f.reviews,read:()=>live});
  const first=make(a),second=make(b);
  first.update(live);
  await until(()=>a.offers.length);
  second.update(live);
  assert.deepEqual(b.opens,[]);
  assert.match(b.notices[0],/另一席/);
  a.offers[0].decision.resolve(null);
  await first.work;
  first.update(live);
  assert.equal(a.opens.length,1);
  b.ui.submit=async req=>{b.submissions.push(req);throw Error('lost receipt');};
  second.next=0;
  second.update(live);
  await until(()=>b.offers.length);
  b.offers[0].decision.resolve('allow');
  await second.work;
  second.update(live);
  assert.equal(b.opens.length,1);
  assert.equal(b.submissions.length,1);
  assert.match(b.notices.at(-1),/不会重试/);
  await first.close();
  await second.close();
});

test('无法核对原生卡片、目录或完整单行命令，交还原窗口，禁止向模型透传原因',async t=>{
  for(const args of [{},{CommandLine:JSON.stringify('one\ntwo')},{Cwd:JSON.stringify('next')}]){
    const f=fixture(t);
    f.ui.open=async()=>{throw Error('private desktop data');};
    const {done}=await f.start({tools:[call(args)]});
    await until(()=>f.notices.length);
    assert.match(f.notices[0],/原窗口/);
    assert.doesNotMatch(f.notices[0],/private/);
    f.append(result()+reply(4,'正常收尾'));
    assert.equal(await done,'正常收尾');
    assert.deepEqual([f.offers,f.submissions],[[],[]]);
  }
});

test('未展开原窗口只给定位提示，用户点定位后仍要重新核对并单独确认命令',async t=>{
  const f=fixture(t),ctrl=new AbortController(),messageId=randomUUID();
  const local=new RoundApprovals({peer,item:f.item,messageId,inputNumber:46},'乙',null,
    {until:Infinity,waiting(){}},ctrl.signal,()=>{});
  t.after(()=>ctrl.abort());
  const open=f.ui.open,locations=[];
  f.ui.open=async req=>{if(!locations.length) throw Error('hidden');return open(req);};
  f.ui.locate=async req=>{locations.push(req);return true;};
  const {done}=await f.start({channel:local.channel,messageId});
  await until(()=>local.rows().length);
  const [first]=local.rows();
  assert.ok(first.nativeOnly && first.canLocate);
  assert.deepEqual([locations,f.submissions],[[],[]]);
  const selection={peer,messageId,approvalId:first.id,confirmed:true};
  assert.throws(()=>local.decide({...selection,choice:'allow'}));
  assert.throws(()=>local.decide({...selection,choice:'allow'},true));
  local.decide(selection,true);
  await until(()=>local.rows().length);
  assert.deepEqual(locations,[{id:f.item.id}]);
  assert.deepEqual(f.submissions,[]);
  const [second]=local.rows();
  assert.notEqual(second.id,first.id);
  assert.equal(second.command,command);
  assert.throws(()=>local.decide(selection,true));
  assert.throws(()=>local.decide({...selection,approvalId:second.id},true));
  local.decide({...selection,approvalId:second.id,choice:'allow'});
  await until(()=>f.released.length);
  assert.equal(f.submissions.length,1);
  f.append(result()+reply(4,'完成'));
  assert.equal(await done,'完成');
});

test('文件读写、编辑和其他原生操作只可定位，未核实时不展示路径，不复制文件正文',async t=>{
  for(const name of ['read_file','write_file','edit_file','unknown_tool']) {
    const f=fixture(t),ctrl=new AbortController(),messageId=randomUUID();
    const local=new RoundApprovals({peer,item:f.item,messageId,inputNumber:46},'乙',null,
      {until:Infinity,waiting(){}},ctrl.signal,()=>{});
    t.after(()=>ctrl.abort());
    const filePath=path.join(f.item.cwd,'A');
    const bytes=Buffer.from(filePath);
    const varint=n=>n<128?[n]:[(n&127)|128,...varint(n>>>7)];
    const detail=[32,9,10,...varint(bytes.length),...bytes];
    const wait=[10,...varint(detail.length),...detail,16,3];
    f.update({5:Buffer.from([66,...varint(wait.length),...wait])});
    const locations=[];
    f.ui.locate=async req=>{locations.push(req);return true;};
    const tools=[{name,args:{Path:JSON.stringify(filePath),Content:'private-file-contents'}}];
    const {done}=await f.start({channel:local.channel,messageId,tools});
    await until(()=>local.rows().length);
    const [card]=local.rows();
    assert.ok(card.nativeOnly && card.canLocate);
    assert.equal(card.filePath,name==='unknown_tool'?undefined:filePath);
    assert.ok(!JSON.stringify(card).includes('private-file-contents'));
    const action={peer,messageId,approvalId:card.id,confirmed:true};
    for(const choice of ['allow','deny']) assert.throws(()=>local.decide({...action,choice}));
    assert.deepEqual(locations,[]);
    if(name==='read_file') {
      f.update({3:5});
      assert.throws(()=>local.decide(action,true));
    } else {
      local.decide(action,true);
      await until(()=>locations.length===1);
    }
    f.append(result()+reply(4,'已在原窗口确认'));
    await done;
    assert.deepEqual([f.opens,f.submissions],[[],[]]);
    assert.equal(locations.length,name==='read_file'?0:1);
  }
});

test('原生拒绝必须紧邻同一条命令，不能吞掉其他错误或替代回复',t=>{
  const {item,cfg}=fixture(t);
  const base=snapshot(cfg,item.id);
  const read=body=>{
    fs.writeFileSync(item.file,first+question+body);
    return readTurn(base,'Q');
  };
  assert.equal(read(request(call())+result(denial)),null);
  assert.throws(()=>read(request(call())+result(denial.replace('Get-Date','Get-Time'))));
  assert.throws(()=>read(request(call(),call())+result(denial)));
  assert.throws(()=>read(request(call())+result(denial.replace('取消',''))));
  assert.equal(read(request(call())+result(denial)+reply(4,'取消完成')),'取消完成');
});
