import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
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
const timeout=eof.slice(0,-3)+'dial tcp 192.0.2.10:443: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.';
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
  const start=async({enabled=true,tools=[call()],input=question,initial=request(...tools),sent=true,channel=reviews,messageId=randomUUID(),
    deliver=value=>delivered.push(value)}={})=>{
    done=bridge.run(cfg,peer,item,'Q',()=>active,{messageId,tick:5,stableMs:10,
      reviews:enabled?channel:undefined,activity:stage=>phases.push(stage),deliver});
    done.catch(()=>{});
    await until(()=>bridge.jobs.size);
    const task=poll('claim');
    append(input+initial);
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

const compact=row(1,{type:'USER_INPUT',source:'USER_EXPLICIT',
  content:'<USER_REQUEST>\n/compact \n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nclock\n</ADDITIONAL_METADATA>'});
const checkpoint=(extra={})=>row(2,{source:'SYSTEM',type:'CHECKPOINT',created_at:'2026-12-22T11:20:08Z',
  content:'压缩内容结束',...extra});

test('独立压缩仅能作为新投递的基线，核对缩略内容，后续回执仍按原始边界读取',t=>{
  const {item,cfg}=fixture(t);
  const full=path.join(path.dirname(item.file),'transcript_full.jsonl');
  const before=snapshot(cfg,item.id);
  const summary=checkpoint({truncated_fields:['content'],content:'压缩\n<truncated 6 bytes>\n结束'});
  fs.writeFileSync(item.file,first+compact+summary);
  assert.throws(()=>snapshot(cfg,item.id),/缺少同会话/);
  fs.writeFileSync(full,first+compact+checkpoint());
  const base=snapshot(cfg,item.id);
  assert.equal(base.step,2);
  assert.equal(readTurn(base,'Q'),null);
  assert.throws(()=>readTurn(before,'/compact '),/未知事件/);
  const next=question.replace('"step_index":1','"step_index":3')+reply(4,'新答复');
  for(const file of [item.file,full]) fs.appendFileSync(file,next);
  assert.equal(readTurn(snapshot(cfg,item.id,{through:base.size}),'Q'),'新答复');
  assert.equal(snapshot(cfg,item.id).step,4);
  fs.writeFileSync(full,first+compact+checkpoint({content:'另一条摘要'})+next);
  assert.throws(()=>snapshot(cfg,item.id,{through:base.size}),/未能核实/);
});

test('自动压缩只衔接本次输入和随后答复，摘要中的截断字样不替代真实边界',t=>{
  const {item,cfg}=fixture(t),base=snapshot(cfg,item.id);
  const full=path.join(path.dirname(item.file),'transcript_full.jsonl');
  const marker='\n<truncated 6 bytes>\n',quoted='\n<truncated 39291 bytes>\n';
  for(const [left,right] of [['摘要',quoted+'尾'],['摘要'+quoted,'尾']]) {
    const write=(tail='')=>{
      fs.writeFileSync(item.file,first+question+checkpoint({content:left+marker+right,truncated_fields:['content']})+tail);
      fs.writeFileSync(full,first+question+checkpoint({content:left+'私有'+right})+tail);
    };
    write();
    assert.equal(readTurn(base,'Q'),null);
    assert.throws(()=>snapshot(cfg,item.id));
    assert.equal(snapshot(cfg,item.id,{allowBusy:true}),null);
    write(reply(3,'真实答复'));
    assert.equal(readTurn(base,'Q'),'真实答复');
    assert.throws(()=>readTurn(base,'其他问题'),/原文不符/);
    assert.equal(snapshot(cfg,item.id).step,3);
  }
});

test('自动压缩要求双份转录一致，未核实、重复、迟到、工具中途和其他输入仍暂停',t=>{
  const {item,cfg}=fixture(t),base=snapshot(cfg,item.id);
  const full=path.join(path.dirname(item.file),'transcript_full.jsonl');
  const answer=reply(3,'答复'),good=first+question+checkpoint()+answer;
  fs.writeFileSync(item.file,good);
  assert.throws(()=>readTurn(base,'Q'),/完整记录/);
  for(const other of [first+question+checkpoint({content:'其他内容'})+answer,
    first+question+checkpoint({input_tokens:123})+answer,
    first+question+checkpoint({error:'异常'})+answer,good.replace('答复','其他答复'),
    good.replace('Q','X'),good.replace('初始状态','其他基线')]) {
    fs.writeFileSync(full,other);
    assert.throws(()=>readTurn(base,'Q'),/完整记录/);
  }
  for(const tail of [checkpoint({status:'RUNNING'})+answer,checkpoint({source:'SYSTEM_SDK'})+answer,
    checkpoint({tool_calls:[call()]})+answer,checkpoint()+checkpoint({step_index:3})+reply(4,'重复'),
    checkpoint()+question.replace('"step_index":1','"step_index":3')+reply(4,'插话'),
    reply(2,'已答完')+checkpoint({step_index:3}),request(call())+checkpoint({step_index:3})+result()+reply(5,'工具中途'),
    request(call())+result()+checkpoint({step_index:4})+reply(5,'工具之后')]) {
    for(const f of [item.file,full]) fs.writeFileSync(f,first+question+tail);
    assert.throws(()=>readTurn(base,'Q'));
  }
});

// The brief log encodes the path as JSON. The full log contains the raw value.
const readPath=path.resolve('虚构样本.txt');
const reading=(step,brief,p=readPath)=>row(step,{type:'PLANNER_RESPONSE',
  tool_calls:[{name:'read_file',args:{Path:brief?JSON.stringify(p):p}}]});
const readOutput=(step,brief,extra={})=>row(step,{type:'GENERIC',
  content:'Created At: 2026-12-22T11:20:06Z\nCompleted At: 2026-12-22T11:20:07Z\nShowing lines 1-2 of 2\n1: '+
    (brief?'始\n<truncated 6 bytes>\n末':'始样本末'),
  ...(brief?{truncated_fields:['content']}:{}),...extra});

test('读取后自动压缩 · 两次读取之间等下一次推理，随后仅收最终答复',t=>{
  const {item,cfg}=fixture(t),base=snapshot(cfg,item.id);
  const full=path.join(path.dirname(item.file),'transcript_full.jsonl');
  for(const [f,brief] of [[item.file,true],[full,false]])
    fs.writeFileSync(f,first+question+reading(2,brief)+readOutput(3,brief)+checkpoint({step_index:4}));
  assert.equal(snapshot(cfg,item.id,{allowBusy:true}),null);
  assert.throws(()=>snapshot(cfg,item.id));
  assert.equal(readTurn(base,'Q'),null);
  for(const [f,brief] of [[item.file,true],[full,false]])
    fs.appendFileSync(f,reading(5,brief)+readOutput(6,brief));
  assert.equal(readTurn(base,'Q'),null);
  for(const f of [item.file,full]) fs.appendFileSync(f,reply(7,'最终答复'));
  assert.equal(readTurn(base,'Q'),'最终答复');
  assert.equal(snapshot(cfg,item.id).step,7);
});

test('读取后自动压缩 · 路径、工具、结果、调用数量或回执不符均拒绝',t=>{
  const {item,cfg}=fixture(t),base=snapshot(cfg,item.id);
  const full=path.join(path.dirname(item.file),'transcript_full.jsonl');
  const pair=brief=>reading(2,brief)+readOutput(3,brief);
  const cp=checkpoint({step_index:4});
  const write=(short,long,end=cp+reply(5,'不应收录'))=>{
    fs.writeFileSync(item.file,first+question+short+end);
    fs.writeFileSync(full,first+question+long+end);
    assert.throws(()=>readTurn(base,'Q'));
  };
  for(const other of [reading(2,false,readPath+'.other')+readOutput(3,false),
    pair(false).replace('read_file','write_file'),pair(false).replace('样本末','样本错'),
    pair(false).replace('样本末','长样本末'),
    reading(2,false)+readOutput(3,false,{tool_call:call()}),
    reading(2,false)+readOutput(3,false,{error:'failed'})]) write(pair(true),other);
  write(pair(true).replace('read_file','write_file'),pair(false));
  write(pair(true).replace('Path','Unknown'),pair(false));
  write(pair(true).replace('Showing lines','Unexpected'),pair(false).replace('Showing lines','Unexpected'));
  for(const status of ['RUNNING','AWAITING_APPROVAL','ERROR'])
    write(reading(2,true)+readOutput(3,true,{status}),reading(2,false)+readOutput(3,false,{status}));
  const calls=request(call(),{name:'read_file',args:{Path:readPath}});
  write(calls+readOutput(3,true),calls+readOutput(3,false));
  write(pair(true),pair(false),cp+row(5,{type:'USER_INPUT',source:'USER_EXPLICIT',content:'插话'})+reply(6,'其他答复'));
  write(pair(true),pair(false),cp+checkpoint({step_index:5})+reply(6,'重复压缩'));
});

test('并行读取后自动压缩 · 各次都需独立完整的调用与结果，不能跳过悬空审批或插话',t=>{
  const {item,cfg}=fixture(t),base=snapshot(cfg,item.id);
  const full=path.join(path.dirname(item.file),'transcript_full.jsonl');
  const batch=(i,brief,change={})=>{
    const calls=[readPath,readPath+'.other'].map(p=>({name:'read_file',args:{Path:brief?JSON.stringify(p):p}}));
    return row(i,{type:'PLANNER_RESPONSE',tool_calls:calls})+readOutput(i+1,brief,change)+
      readOutput(i+2,brief)+checkpoint({step_index:i+3});
  };
  const both=brief=>batch(2,brief)+batch(6,brief);
  const replay=(short,long)=>{
    fs.writeFileSync(item.file,first+question+short);
    fs.writeFileSync(full,first+question+long);
    return readTurn(base,'Q');
  };
  assert.equal(replay(both(true),both(false)),null);
  assert.equal(snapshot(cfg,item.id,{allowBusy:true}),null);
  assert.throws(()=>snapshot(cfg,item.id));
  const done=reply(10,'两批完成');
  assert.equal(replay(both(true)+done,both(false)+done),'两批完成');
  // Equal byte counts inside an omitted span are indistinguishable. No tool
  // output is returned, even if the hidden bytes differ.
  assert.equal(replay(both(true)+done,both(false).replace('样本末','不同末')+done),'两批完成');
  for(const bad of [both(false).replace('.other','.wrong'),both(false).replace('read_file','write_file'),
    both(false).replace('样本末','样本错'),both(false).replace('样本末','长样本末'),
    batch(2,false)+batch(6,false,{error:'异常'})])
    assert.throws(()=>replay(both(true)+done,bad+done));
  for(const status of ['AWAITING_APPROVAL','RUNNING','ERROR'])
    assert.throws(()=>replay(batch(2,true,{status}),batch(2,false,{status})));
  const partial=brief=>batch(2,brief).split('\n').slice(0,2).join('\n')+'\n'+
    checkpoint({step_index:4})+readOutput(5,brief)+reply(6,'过早压缩');
  assert.throws(()=>replay(partial(true),partial(false)));
  const interrupt=row(10,{source:'USER_EXPLICIT',type:'USER_INPUT',content:'另一问'})+reply(11,'其他答复');
  assert.throws(()=>replay(both(true)+interrupt,both(false)+interrupt));
});

test('混合批次压缩 · 区分命令启动失败、后台进度与最终答复，核对原任务通知',t=>{
  const {item,cfg}=fixture(t),base=snapshot(cfg,item.id);
  const full=path.join(path.dirname(item.file),'transcript_full.jsonl');
  const id=item.id+'/task-4',ts='2026-12-22T12:00:00Z';
  const running=row(4,{type:'GENERIC',status:'RUNNING',content:'Created At: '+ts+
    '\nTool is running as a background task with task id: '+id+'\nTask Description: '+command});
  const failed=row(4,{type:'GENERIC',content:'Created At: '+ts+'\nCompleted At: '+ts+
    '\nCommand failed to run: exebox: access denied\n\nNo output from the command.'});
  const notice=i=>row(i,{source:'SYSTEM',type:'SYSTEM_MESSAGE',content:systemHeader+
    '<SYSTEM_MESSAGE>\n[Message] timestamp='+ts+' sender='+id+' priority=MESSAGE_PRIORITY_HIGH content=Task id "'+
    id+'" finished with result:\nExit 0\n</SYSTEM_MESSAGE>'});
  const batch=(brief,out)=>{
    const arg=x=>brief?JSON.stringify(x):x;
    return row(2,{type:'PLANNER_RESPONSE',tool_calls:[
      {name:'read_file',args:{Path:arg(readPath)}},
      {name:'run_command',args:{CommandLine:arg(command),WaitMsBeforeAsync:arg(500),BypassSandbox:arg(true)}}
    ]})+readOutput(3,brief)+out+checkpoint({step_index:5});
  };
  const replay=(out,more=()=>'',change=x=>x)=>{
    fs.writeFileSync(item.file,first+question+batch(true,out)+more(true));
    fs.writeFileSync(full,first+question+change(batch(false,out)+more(false)));
    return readTurn(base,'Q');
  };
  assert.equal(replay(failed),null);
  assert.equal(replay(failed,()=>reply(6,'报告失败')),'报告失败');
  assert.equal(replay(running),null);
  assert.equal(snapshot(cfg,item.id,{allowBusy:true}),null);
  const waiting=brief=>reading(6,brief)+readOutput(7,brief)+reply(8,'还在等');
  assert.equal(replay(running,waiting),null);
  assert.equal(snapshot(cfg,item.id,{allowBusy:true}),null);
  assert.throws(()=>snapshot(cfg,item.id),/后台工具/);
  assert.equal(replay(running,b=>waiting(b)+notice(9)),null);
  assert.equal(replay(running,b=>waiting(b)+notice(9)+reply(10,'完成')),'完成');
  assert.equal(replay(running,()=>notice(6)+reply(7,'已结束')),'已结束');
  assert.throws(()=>replay(running,b=>waiting(b)+notice(9).replaceAll(id,id+'0')+reply(10,'串号')));
  assert.throws(()=>replay(running.replace(id,id+'0'),waiting));
  assert.throws(()=>replay(running.replace(command,'其他命令'),waiting));
  assert.throws(()=>replay(running,waiting,x=>x.replace('true','false')));
  assert.throws(()=>replay(failed.replace('exebox','unknown'),()=>reply(6,'不明结果')));
});

test('未完成、夹带请求、来源错误、带工具或两份记录不符的压缩均不能放行',t=>{
  const {item,cfg}=fixture(t);
  const full=path.join(path.dirname(item.file),'transcript_full.jsonl');
  const good=first+compact+checkpoint();
  for(const body of [first+compact,first+question+checkpoint(),good.replace('/compact ','/compact 另有指令'),
    good.replace('/compact ','还没回答\\n/compact '),first+compact+checkpoint({status:'RUNNING'}),
    first+compact+checkpoint({source:'MODEL'}),first+compact+checkpoint({error:'failed'}),
    first+compact+checkpoint({tool_calls:[call()]}),first+compact+checkpoint({step_index:3}),
    row(0,{type:'PLANNER_RESPONSE',tool_calls:[call()],content:'尚有工具'})+compact+checkpoint(),
    good+question,good.trimEnd()]) {
    fs.writeFileSync(item.file,body);
    fs.writeFileSync(full,body);
    assert.throws(()=>snapshot(cfg,item.id));
  }
  fs.writeFileSync(item.file,good);
  for(const other of [good.replace('/compact ','问题'),good.replace('初始状态','不同回复'),
      first+compact+checkpoint({tool_call:call()}),good+question]) {
    fs.writeFileSync(full,other);
    assert.throws(()=>snapshot(cfg,item.id),/未能核实/);
  }
});

const systemHeader='The following is a <SYSTEM_MESSAGE> not actually sent by the user. '+
  'It is provided by the system as important information to pay attention to.\n\n';
const restartNotice=(step,prefix='',extra={})=>row(step,{source:'SYSTEM',type:'SYSTEM_MESSAGE',content:prefix+
    '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:00Z sender=system priority=MESSAGE_PRIORITY_LOW content='+
    '[Notice] All your subagents and background tasks have been stopped due to server restart. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.\n</SYSTEM_MESSAGE>',...extra});

test('反重力重启提示后首个网络连接超时，等原生恢复再回传唯一答复',async t=>{
  const f=fixture(t);
  const restart=restartNotice(2);
  const {done}=await f.start({initial:restart+retry(3,1,timeout),enabled:false});
  await until(()=>f.phases.at(-1)?.includes('连接中断'));
  assert.deepEqual(f.delivered,[]);
  f.append(reply(4,'模拟回执'));
  assert.equal(await done,'模拟回执');
  assert.deepEqual(f.delivered,['模拟回执']);
  assert.equal(f.bridge.pending(f.cfg,peer,f.item),false);
});

test('连接超时后重启只核对一次，错误本身不能作为回执',async t=>{
  const f=fixture(t);
  const {done}=await f.start({initial:retry(2,1,timeout),enabled:false});
  await until(()=>f.phases.at(-1)?.includes('连接中断'));
  f.stop();await assert.rejects(done);
  const bridge=new DesktopBridge(),received=[];
  const recover=()=>bridge.recover(f.cfg,peer,f.item,()=>true,x=>received.push(x),5);
  await assert.rejects(recover(),/仍待核对/);
  f.append(reply(3,'模拟迟到回复'));
  assert.equal(await recover(),true);
  assert.equal(await recover(),false);
  assert.deepEqual(received,['模拟迟到回复']);
});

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
    retry(2,1,timeout.replace('googleapis.com','example.org')),retry(2,1,timeout.replace(':443:',':80:')),
    retry(2,1,timeout.replace('192.0.2.10','999.0.2.10')),retry(2,1,timeout+' extra'),
    retry(2,1,timeout).replace('"SYSTEM"','"USER_EXPLICIT"'),retry(2,1,timeout).replace('"error_code":2','"error_code":3'),
    retry(2,1,timeout).replace('"error_code":2','"error_code":2,"content":"extra"'),
    retry(2,1,timeout)+row(3,{type:'USER_INPUT',source:'USER_EXPLICIT'})+reply(4,'另一轮'),
    reply(2,'已完成')+retry(3,1,timeout),request(call())+retry(3,1,timeout),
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

test('参会插件只放行本次预期的第一条 SDK 注入，额外、错位和篡改仍停下',t=>{
  const {item,cfg}=fixture(t),base=snapshot(cfg,item.id);
  const body='【圆桌参会 · 闲聊】\n本次仅讨论。',hash=createHash('sha256').update(body).digest('hex');
  const turn=(tail,expected)=>{
    fs.writeFileSync(item.file,first+question+tail);
    return readTurn(base,'Q',expected);
  };
  const ok=injected(2,body)+reply(3,'收到');
  assert.equal(turn(ok,hash),'收到');
  assert.throws(()=>turn(ok));
  assert.throws(()=>turn(injected(2,body+'!')+reply(3,'收到'),hash));
  assert.throws(()=>turn(injected(2,body)+injected(3,body)+reply(4,'收到'),hash));
  assert.throws(()=>turn(reply(2,'收到')+injected(3,body),hash));
});

test('自动压缩可跟在本轮已核实的参会提醒后，不借压缩放行假提醒或重复通知',t=>{
  const {item,cfg}=fixture(t),base=snapshot(cfg,item.id);
  const full=path.join(path.dirname(item.file),'transcript_full.jsonl');
  const body='【圆桌参会 · 闲聊】\n只讨论。',hash=createHash('sha256').update(body).digest('hex');
  const read=(tail,proof=hash)=>{
    for(const f of [item.file,full]) fs.writeFileSync(f,first+question+tail);
    return readTurn(base,'Q',proof);
  };
  const pending=injected(2,body)+checkpoint({step_index:3});
  assert.equal(read(pending),null);
  assert.equal(snapshot(cfg,item.id,{allowBusy:true}),null);
  assert.equal(read(pending+reply(4,'收到')),'收到');
  assert.equal(read(restartNotice(2)+injected(3,body)+checkpoint({step_index:4})+reply(5,'已答')),'已答');
  assert.throws(()=>read(pending+reply(4,'收到'),'0'.repeat(64)));
  assert.throws(()=>read(pending+injected(4,body)+reply(5,'不应收录')));
});

test('反重力撤回后在线领取一次，按新序号等到唯一答复',async t=>{
  const f=fixture(t),file=f.item.file,full=path.join(path.dirname(file),'transcript_full.jsonl');
  const before=row(20,{type:'PLANNER_RESPONSE',created_at:'2026-01-01T00:00:00Z',content:'末条'});
  const input=row(3,{type:'USER_INPUT',source:'USER_EXPLICIT',created_at:'2026-01-01T02:00:00Z',content:'<USER_REQUEST>\nQ\n</USER_REQUEST>'});
  fs.writeFileSync(file,before);
  fs.writeFileSync(full,before+input);
  const {done}=await f.start({input,initial:'',enabled:false});
  await until(()=>f.phases.includes('模型处理中'));
  assert.deepEqual(f.delivered,[]);
  const answer=reply(4,'新回报');
  fs.appendFileSync(full,answer);
  f.append(answer);
  assert.equal(await done,'新回报');
  assert.deepEqual(f.delivered,['新回报']);
});

test('撤回后从旧记录末尾接新题，双份核对两次重启和唯一答复，恢复只收一次',async t=>{
  const f=fixture(t),file=f.item.file,full=path.join(path.dirname(file),'transcript_full.jsonl');
  const before=reply(121,'上一次')+row(122,{type:'USER_INPUT',source:'USER_EXPLICIT',content:'<USER_REQUEST>\nQ\n</USER_REQUEST>'})+
    reply(123,'已撤回的旧答复')+row(142,{type:'PLANNER_RESPONSE',created_at:'2026-01-01T00:00:00Z',content:'基线'});
  const next=row(122,{type:'USER_INPUT',source:'USER_EXPLICIT',created_at:'2026-01-01T02:00:00Z',content:'<USER_REQUEST>\nQ\n</USER_REQUEST>'});
  const notices=restartNotice(123,systemHeader)+restartNotice(124,systemHeader).replace('T00:','T02:');
  fs.writeFileSync(file,before);
  const {done}=await f.start({input:next,initial:notices,enabled:false});
  // Simulate a previously interrupted receipt with a valid reservation.
  f.stop();
  await assert.rejects(done);
  const text=before+next+notices+reply(125,'新提案');
  fs.writeFileSync(file,text);
  fs.writeFileSync(full,text);
  const bridge=new DesktopBridge(),received=[];
  const recover=()=>bridge.recover(f.cfg,peer,f.item,()=>true,x=>received.push(x),5);
  assert.equal(await recover(),true);
  assert.equal(await recover(),false);
  assert.deepEqual(received,['新提案']);
  assert.equal(snapshot(f.cfg,f.item.id).step,125);
});

test('序号只可在已钉住的新题起点回退，不接受缺证、过时输入、跨轮或轮内断点',t=>{
  const {item,cfg}=fixture(t),full=path.join(path.dirname(item.file),'transcript_full.jsonl');
  const before=row(12,{type:'PLANNER_RESPONSE',created_at:'2026-01-01T00:00:00Z',content:'旧答复'});
  const next=row(4,{type:'USER_INPUT',source:'USER_EXPLICIT',created_at:'2026-01-01T02:00:00Z',content:'<USER_REQUEST>\nQ\n</USER_REQUEST>'});
  fs.writeFileSync(item.file,before);
  const base=snapshot(cfg,item.id);
  const good=before+next+reply(5,'新答复');
  fs.writeFileSync(item.file,good);
  assert.throws(()=>readTurn(base,'Q'),/完整记录/);
  const check=(text,other=text)=>{
    fs.writeFileSync(item.file,text);
    fs.writeFileSync(full,other);
    return readTurn(base,'Q');
  };
  assert.equal(check(good),'新答复');
  assert.equal(check(before+next),null);
  assert.equal(check(good.replace('index":4','index":0').replace('index":5','index":1')),'新答复');
  for(const bad of [good.replace('旧答复','错位'),good.replace('新答复','旧答复'),good.replace('Q','其他')])
    assert.throws(()=>check(good,bad),/完整记录/);
  for(const bad of [good.replace('Q','其他'),good.replace('2026-01-01T02:','2025-01-01T02:'),
    good.replace('index":4','index":-1'),good.replace('index":5','index":6'),
    good.replace('index":5','index":2'),before+reply(4,'没有提问'),before+next+next+reply(5,'重复'),
    before+next+question.replace('index":1','index":5')+reply(6,'私聊'),before+next+reply(5,'一')+reply(6,'二'),
    before+next.replace('index":4','index":14')+reply(15,'向前跳号')])
    assert.throws(()=>check(bad));
});

test('重启通知只能连续、按真实时间递增且两份转录一致，不能穿插私聊或工具',t=>{
  const {item,cfg}=fixture(t),base=snapshot(cfg,item.id),full=path.join(path.dirname(item.file),'transcript_full.jsonl');
  const body='【圆桌参会 · 闲聊】\n只讨论。',hash=createHash('sha256').update(body).digest('hex');
  const later=step=>restartNotice(step,systemHeader).replace('T00:','T01:');
  const read=(tail,other=tail)=>{
    fs.writeFileSync(item.file,first+question+tail);
    fs.writeFileSync(full,first+question+other);
    return readTurn(base,'Q',hash);
  };
  const block=restartNotice(2)+later(3);
  assert.equal(read(block+reply(4,'答复')),'答复');
  assert.equal(read(injected(2,body)+restartNotice(3)+later(4)+reply(5,'答复')),'答复');
  assert.equal(read(block+injected(4,body)+reply(5,'答复')),'答复');
  assert.throws(()=>read(block+reply(4,'答复'),block+reply(4,'错位')));
  for(const bad of [later(2)+restartNotice(3),restartNotice(2)+restartNotice(3),
    restartNotice(2)+later(3).replace('sender=system','sender=other'),restartNotice(2)+later(3).replace('T01:','T99:')])
    assert.throws(()=>read(bad+reply(4,'答复')));
  assert.throws(()=>read(restartNotice(2)+injected(3,body)+later(4)+reply(5,'答复')));
  assert.throws(()=>read(request(call())+result()+later(4)+reply(5,'答复')));
});

test('反重力开头只允许本次参会规则与原生重启通知相邻，不能夹带消息或重复',t=>{
  const {item,cfg}=fixture(t),base=snapshot(cfg,item.id);
  const body='【圆桌参会 · 闲聊】\n只讨论。',hash=createHash('sha256').update(body).digest('hex');
  const read=(tail,expected=hash)=>{
    fs.writeFileSync(item.file,first+question+tail);
    return readTurn(base,'Q',expected);
  };
  const pair=injected(2,body)+restartNotice(3,systemHeader);
  assert.equal(read(pair),null);
  assert.equal(read(pair+reply(4,'收到')),'收到');
  assert.equal(read(restartNotice(2)+injected(3,body)+reply(4,'收到')),'收到');
  assert.throws(()=>read(pair+reply(4,'收到'),null));
  assert.throws(()=>read(pair+reply(4,'收到'),'0'.repeat(64)));
  for(const tail of [
    restartNotice(2)+restartNotice(3),pair+restartNotice(4),pair+injected(4,body),
    pair+injected(4,redirect+'额外转向'),pair+row(4,{source:'USER_EXPLICIT',type:'USER_INPUT',content:'其他输入'}),
    injected(2,body)+restartNotice(3,'额外消息\n'),injected(2,body)+restartNotice(3,'',{tool_calls:[call()]}),
    injected(2,redirect+'另一条指令')+restartNotice(3),reply(2,'已完成')+restartNotice(3),
    restartNotice(2)+injected(3,body+'篡改'),injected(2,body)+reply(3,'已完成')+restartNotice(4)
  ]) {
    const step=tail.trimEnd().split('\n').length+2;
    assert.throws(()=>read(tail+reply(step,'拒收')));
  }
});

test('反重力重启后凭原投递的规则摘要核对旧回执，不能换规则或重复收录',async t=>{
  const f=fixture(t);
  const body='【圆桌参会 · 闲聊】\n仅文字。',hash=createHash('sha256').update(body).digest('hex');
  const {done}=await f.start({initial:injected(2,body)+restartNotice(3,systemHeader),enabled:false});
  await assert.rejects(done,/未知事件/);
  f.append(reply(4,'只收一次'));
  const bridge=new DesktopBridge(),received=[];
  const recover=expected=>bridge.recover(f.cfg,peer,f.item,()=>true,value=>received.push(value),5,expected);
  await assert.rejects(recover('0'.repeat(64)),/未知事件/);
  assert.deepEqual(received,[]);
  assert.equal(await recover(hash),true);
  assert.equal(await recover(hash),false);
  assert.deepEqual(received,['只收一次']);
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

test('单次允许后沙箱仍可能启动失败，只在最终回执报告失败，不重复审批或投递',async t=>{
  const f=fixture(t), ctrl=new AbortController(), messageId=randomUUID();
  const local=new RoundApprovals({peer,item:f.item,messageId,inputNumber:12},'甲',null,
    {until:Infinity,waiting(){}},ctrl.signal,()=>{});
  t.after(()=>ctrl.abort());
  const receipts=[];
  const {done}=await f.start({channel:local.channel,messageId,
    deliver:(text,issue)=>receipts.push({text,issue})});
  await until(()=>local.rows().length);
  const [card]=local.rows();
  assert.equal(card.command,command);
  assert.ok(!card.escalated);
  local.decide({peer,messageId,approvalId:card.id,choice:'allow',confirmed:true});
  await until(()=>f.released.length);
  assert.equal(f.submissions[0].action,'allow');
  assert.deepEqual(receipts,[]);

  const failed=row(3,{type:'GENERIC',content:'Created At: 2026-12-23T01:00:00Z\nCompleted At: 2026-12-23T01:00:01Z\n'+
    'Command failed to run: exebox: pinning "X:\\restricted\\temp": Access is denied..\n\nNo output from the command.'});
  f.append(failed);
  await until(()=>f.phases.includes('模型处理中'));
  assert.deepEqual(receipts,[]);
  const final=reply(4,'检查结束');
  fs.writeFileSync(path.join(path.dirname(f.item.file),'transcript_full.jsonl'),
    first+question+request(call({CommandLine:command}))+failed+final);
  f.append(final);
  assert.equal(await done,'检查结束');
  assert.deepEqual(receipts,[{text:'检查结束',issue:'sandboxStartFailed'}]);
  assert.equal(f.submissions.length,1);
  assert.equal(f.opens.length,1);
  assert.deepEqual(local.rows(),[]);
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

test('命令、权限、工作区或索引步骤变化立即失效，不能换卡重投',async t=>{
  for(const change of ['command','scope','cwd','step']) {
    const f=fixture(t);
    let current=live;
    const review=new DesktopReview({item:f.item,file:f.database,ui:f.ui,reviews:f.reviews,read:()=>current});
    review.update(current);
    await until(()=>f.offers.length);
    const offer=f.offers[0];
    if(change==='step') f.update({3:7});
    else if(change==='scope') current={...live,args:call({BypassSandbox:'true'}).args};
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

test('反重力仅明确的沙箱外参数可标记，未知权限回原窗口，定位只显示固定原因',async t=>{
  for(const [args,code,expected] of [
    [{BypassSandbox:'true',WaitMsBeforeAsync:'500',toolSummary:'"sample"'},null,true],
    [{BypassSandbox:'false'},null,false],
    [{BypassSandbox:'"true"'},null,/权限范围/],
    [{BypassSandbox:true},null,/权限范围/],
    [{bypassSandbox:'true'},null,/权限范围/],
    [{UnexpectedPermission:'true'},null,/权限范围/],
    [{},'route',/本席会话/],
    [{},'options',/审批选项/],
    [{},'private-test',/权限范围/]
  ]) {
    const f=fixture(t),ctrl=new AbortController(),messageId=randomUUID();
    const local=new RoundApprovals({peer,item:f.item,messageId,inputNumber:1},'乙',null,
      {until:Infinity,waiting(){}},ctrl.signal,()=>{});
    t.after(()=>ctrl.abort());
    f.ui.locate=async()=>{assert.fail('未点击定位不得切换原窗口');};
    if(code) f.ui.open=async()=>{throw Object.assign(Error('private-test'),{reviewCode:code});};
    const {done}=await f.start({channel:local.channel,messageId,tools:[call(args)]});
    await until(()=>local.rows().length);
    const [card]=local.rows();
    const choice={peer,messageId,approvalId:card.id,choice:'allow',confirmed:true};
    if(expected instanceof RegExp) {
      assert.ok(card.nativeOnly && card.canLocate);
      assert.match(card.command,expected);
      assert.doesNotMatch(JSON.stringify(card),/private-test|Get-Date|UnexpectedPermission/);
      assert.throws(()=>local.decide(choice));
      assert.deepEqual(f.submissions,[]);
    } else {
      assert.equal(!!card.escalated,expected);
      assert.equal(card.command,command);
      local.decide(choice);
      await until(()=>f.released.length);
      assert.equal(f.submissions.length,1);
    }
    f.append(result()+reply(4,'完成'));
    assert.equal(await done,'完成');
  }
});

test('未展开原窗口只给定位提示，用户点定位后仍要重新核对并单独确认命令',async t=>{
  const f=fixture(t),ctrl=new AbortController(),messageId=randomUUID();
  const local=new RoundApprovals({peer,item:f.item,messageId,inputNumber:46},'乙',null,
    {until:Infinity,waiting(){}},ctrl.signal,()=>{});
  t.after(()=>ctrl.abort());
  const open=f.ui.open,locations=[];
  f.ui.open=async req=>{if(!locations.length) throw Object.assign(Error('private'),{reviewCode:'hidden'});return open(req);};
  f.ui.locate=async req=>{locations.push(req);return true;};
  const {done}=await f.start({channel:local.channel,messageId,tools:[call({BypassSandbox:'true'})]});
  await until(()=>local.rows().length);
  const [first]=local.rows();
  assert.ok(first.nativeOnly && first.canLocate);
  assert.match(first.command,/最小化/);
  assert.equal(first.escalated,true);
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
  assert.equal(second.escalated,true);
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
