// Optional offline integration. Real Codex executable, deterministic local model and simulated App.
import {mkdirSync, mkdtempSync,rmSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {join,resolve} from 'node:path';
import {findCodex} from '../src/core/codex-session.mjs';
const exe=findCodex(),root=resolve('artifacts/tests');
mkdirSync(root,{recursive:true});
const tmp=mkdtempSync(join(root,'cli-pair-'));
const env={};
for(const n of ['PATH','PATHEXT','SystemRoot','SystemDrive','ComSpec','WINDIR','ProgramFiles'])if(process.env[n])env[n]=process.env[n];
for(const n of ['TEMP','TMP','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','CODEX_HOME','XDG_CACHE_HOME','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME']){env[n]=join(tmp,n);mkdirSync(env[n])}

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { Rounds } from '../src/core/rounds.mjs';
import { SessionWire } from '../src/core/session-wire.mjs';
import { proposeHelp, helpStatus } from '../src/core/round-help.mjs';
import { handleHook } from '../src/core/task-hook.mjs';
import { editCommand } from '../src/core/yt.mjs';
import { codexHookTurn } from '../src/core/codex-session.mjs';
import { pollOnce } from '../src/core/relay/agy-sidecar.mjs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
const workA=join(tmp,'table-a'), workB=join(tmp,'relay-b');
for(const w of [workA,workB])mkdirSync(w);
const first='@Beta 请核对回执中是否包含请求号。',second='@Alpha 还应附带原生会话编号。',third='收到，按请求号和原生会话编号共同核对。';
const aOnly='internal-A-'+randomUUID(),bOnly='internal-B-'+randomUUID(),topic='讨论回执字段。';
const inputs={a:[],b:[]};
const dynamic=process.argv.includes('--dynamic');
const multi=dynamic || process.argv.includes('--multi');
const opening=dynamic?first+'\n【建议下一席】3':first;
const cOnly='internal-C-'+randomUUID(),other='补充第三方的约束。';
const answers=['A-ready','A-segment-ready',...(multi?['C-ready']:[]),opening,...(multi?[other]:[]),third,'停止后送达的答复'];
let holdAnswer;
const server=createServer(async (req,res)=>{
  const path=req.url.split('?')[0];
  if(path!=='/v1/responses')return res.writeHead(404).end();
  let raw=''; for await (const buf of req)raw+=buf;
  const body=JSON.parse(raw);
  const set=inputs.a;
  set.push(JSON.stringify(body.input));
  const text=answers[set.length-1];
  if(!text)return res.writeHead(400).end();
  if(holdAnswer?.index===set.length) await holdAnswer.promise;
  res.writeHead(200,{'content-type':'text/event-stream'});
  let sequence_number=0;
  function send(type,fields) {
    res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields,sequence_number:sequence_number++})+'\n\n');
  }
  {
    const response={id:'resp_'+set.length,object:'response',status:'in_progress',created_at:Math.floor(Date.now()/1000),model:body.model,output:[]};
    const item={id:'msg_'+set.length,type:'message',role:'assistant',status:'in_progress',content:[]};
    send('response.created',{response});
    send('response.output_item.added',{output_index:0,item});
    send('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta:text});
    item.status='completed';item.content=[{type:'output_text',text,annotations:[]}];
    send('response.output_item.done',{output_index:0,item});
    send('response.completed',{response:{...response,status:'completed',output:[item],usage:{input_tokens:42,output_tokens:18,total_tokens:60}}});
  }
  res.end();
});
const queued=process.argv.includes('--queue');
let rounds,db,app,appClose;
const completed=[];
// A real, idle writer owns the synthetic CLI thread. No desktop credentials or
// user configuration are available in this process's temporary home.
async function holdThread(threadId,flags) {
  app=spawn(exe,['app-server',...flags.slice(2),'-c','model_reasoning_effort="xhigh"'],
    {cwd:workA,env,windowsHide:true,stdio:'pipe'});
  appClose=once(app,'close');
  app.stdin.on('error',()=>{});
  let detail='';
  app.stderr.setEncoding('utf8').on('data',x=>{detail=(detail+x).slice(-600);});
  const pending=new Map();
  const send=p=>app.stdin.write(JSON.stringify(p)+'\n');
  createInterface({input:app.stdout}).on('line',line=>{
    const msg=JSON.parse(line);
    if(msg.method==='turn/completed') completed.push(msg.params);
    if(!msg.method) pending.get(msg.id)?.(msg);
  });
  async function rpc(id,method,params) {
    const r=await Promise.race([new Promise(ok=>{pending.set(id,ok);send({id,method,params});}),
      pause(12000,null,{ref:false}).then(()=>{throw Error('Timeout '+method+' '+detail);})]);
    if(r.error)throw Error(JSON.stringify(r.error));
    return r.result;
  }
  await rpc(1,'initialize',{clientInfo:{name:'yuantable_test',title:'YuanTable Test',version:'0.1.0'}});
  send({method:'initialized',params:{}});
  const r=await rpc(2,'thread/resume',{threadId,cwd:workA,modelProvider:'loopback',model:'gpt-6.3-astra',
    approvalPolicy:'on-request',sandbox:'read-only'});
  assert.equal(r.thread.id,threadId);
}
try {
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  const url='http://127.0.0.1:'+server.address().port;
  env.NO_PROXY='localhost,127.0.0.1';

  let flags;
  async function codex(message,session,signal) {
    const args=['exec','--skip-git-repo-check','--sandbox','read-only','--ignore-user-config','--ignore-rules','--json','--model','gpt-6.3-astra',
      '-c','model_reasoning_effort="xhigh"',
      '-c','model_provider="loopback"','-c','model_providers.loopback.name="LocalTest"','-c','model_providers.loopback.base_url="'+url+'/v1"',
      '-c','model_providers.loopback.wire_api="responses"','-c','model_providers.loopback.stream_max_retries=0',
      '-c','model_providers.loopback.request_max_retries=0','-c','analytics.enabled=false','-c','check_for_update_on_startup=false',
      ...(session?['resume',session]:[]),'-'];
    if(!session) flags=['--ignore-user-config','--ignore-rules',...args.slice(args.indexOf('-c')+2,-1)];
    const stdout=await new Promise((success,fail)=>{
      const p=spawn(exe,args,{cwd:workA,env,signal,windowsHide:true,timeout:20000,stdio:['pipe','pipe','pipe']});
      let out='',err='';
      p.stdout.setEncoding('utf8').on('data',x=>out+=x);
      p.stderr.setEncoding('utf8').on('data',x=>err+=x);
      p.on('error',fail);
      p.stdin.on('error',fail);
      p.on('close',code=>code===0?success(out):fail(Error('Codex '+code+' '+err.slice(-600)+' '+out.slice(-400))));
      p.stdin.end(message,'utf8');
    });
    const events=stdout.trim().split('\n').map(l=>JSON.parse(l));
    const id=events.find(e=>e.type==='thread.started')?.thread_id;
    assert(id); if(session)assert.equal(id,session);
    assert(events.some(e=>e.type==='turn.completed'));
    const text=events.find(e=>e.type==='item.completed'&&e.item?.type==='agent_message')?.item.text;
    assert(text);
    return {session:id,text,actual:'loopback'};
  }
  const a=await codex(aOnly,null,AbortSignal.timeout(21000));
  // Reproduce a desktop continuation using only synthetic messages in the temporary home.
  // Leave the initial file in place. Codex's active path, thread ID and segment ID differ.
  const stateFile=join(env.CODEX_HOME,'state_5.sqlite');
  const activePath=db=>db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(a.session).rollout_path;
  const before=new DatabaseSync(stateFile);
  const basePath=activePath(before);
  before.close();
  const base=readFileSync(basePath,'utf8');
  const segmentOnly='segment-'+randomUUID();
  await codex(segmentOnly,a.session,AbortSignal.timeout(21000));
  const all=readFileSync(basePath,'utf8');
  assert(all.startsWith(base));
  const meta=JSON.parse(base.split('\n')[0]);
  meta.payload.history_base={thread_id:a.session,end_ordinal_exclusive:base.trimEnd().split('\n').length,
    end_byte_offset:Buffer.byteLength(base)};
  meta.payload.originator='Codex Desktop';
  meta.payload.source='vscode';
  const segmentPath=basePath.replace(/\.jsonl$/,'_'+randomUUID()+'.jsonl');
  writeFileSync(segmentPath,JSON.stringify(meta)+'\n'+all.slice(base.length));
  // Change only the date in the synthetic parent. Preserve byte offsets and
  // let the real CLI emit its own environment_context and world_state delta.
  const rollover=process.argv.includes('--day-change');
  const history=rollover?base.replace(/"current_date":"\d{4}-\d\d-\d\d"/,'"current_date":"2001-01-01"'):base;
  if(rollover) assert(history!==base && Buffer.byteLength(history)===Buffer.byteLength(base));
  writeFileSync(basePath,history);
  const state=new DatabaseSync(stateFile);
  state.prepare('UPDATE threads SET rollout_path=? WHERE id=?').run(segmentPath,a.session);
  state.close();
  const c=multi?await codex(cOnly,null,AbortSignal.timeout(21000)):null;
  if(c)assert.notEqual(c.session,a.session);
  if(queued) await holdThread(a.session,flags);
  const brain=join(tmp,'brain'),id=randomUUID(),logs=join(brain,id,'.system_generated','logs');
  mkdirSync(logs,{recursive:true});
  const transcript=join(logs,'transcript.jsonl');
  const answer=(step_index,content)=>({step_index,content,type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE'});
  writeFileSync(transcript,JSON.stringify(answer(0,bOnly))+'\n');
  const index=new DatabaseSync(join(tmp,'conversation_summaries.db'));
  index.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, workspace_uris TEXT, title TEXT)');
  index.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run(id,JSON.stringify([pathToFileURL(workB).href]),'桌面工程');
  index.close();
  db=new DatabaseSync(join(tmp,'table.sqlite'));
  const makeWire=()=>new SessionWire(tmp,{brain,exe,home:env.CODEX_HOME,codex:{env,flags},timing:{tick:20,stableMs:50}});
  let wire=makeWire();
  rounds=new Rounds(db,tmp,()=>{},wire);
  const cmd=(op,more={})=>rounds.command({op:'round.'+op,...more});
  const list=cmd('list');
  assert.deepEqual(list.errors,[]);
  assert.equal(list.items.length,multi?3:2);
  const key=id=>list.items.find(x=>x.id===id).key;
  const selected={seats:[key(a.session),key(id),...(c?[key(c.session)]:[])]};
  const {peer}=cmd('create',{...selected,title:'回执联调'});
  async function poll() {
    const {port,token,grant}=JSON.parse(readFileSync(wire.descriptor,'utf8'));
    return pollOnce({dispatch:{controlPort:port},agy:{...wire.cfg,desktopRelay:{enabled:true,grants:[grant]}}},
      token,process.execPath,async (_exe,args)=>{
        assert.deepEqual(args.slice(0,4),['agentapi','send-message','--as-user',id]);
        const text=args[4];
        inputs.b.push(text);
        const step=inputs.b.length*2;
        const user={step_index:step-1,type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',
          content:'<USER_REQUEST>\n'+text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nprivate'};
        appendFileSync(transcript,JSON.stringify(user)+'\n'+JSON.stringify(answer(step,step===2?second:'已收到路径'))+'\n');
        return {stdout:JSON.stringify({response:{sendMessage:{recipientId:id}}})};
      });
  }
  const deadline=Date.now()+(process.argv.includes('--check-task')?110000:60000);
  while (!existsSync(wire.descriptor)) { assert(Date.now()<deadline);await pause(30); }
  assert.equal(await poll(),false);
  const review=cmd('preview',{peer,text:topic,pauseEach:dynamic});
  assert.equal(review.targets[0].route,queued?'queue':'exec');
  async function confirm(preview) {
    cmd('send',{peer,token:preview.token,acceptQueue:queued,acceptWork:!!preview.workKind});
    while(cmd('status').active) {
      assert(Date.now()<deadline,cmd('status').phase);
      await pause(80);
      if(wire.bridge.jobs.size || Date.now()-wire.last>1000) await poll();
    }
  }
  await confirm(review);
  if(dynamic) {
    const afterA=cmd('status');
    assert.equal(afterA.budget.paused?.suggested,key(c.session),afterA.phase);
    assert.equal(inputs.b.length,0);
    assert.deepEqual(review.targets.map(t=>t.key),[key(a.session)]);
    const continueId=afterA.budget.id;
    const override=cmd('preview',{peer,continueId});
    assert.deepEqual(override.targets.map(t=>t.key),[key(id)]);
    await confirm(override);
    assert.equal(cmd('status').budget.used,2);
    const rest=cmd('preview',{peer,continueId,pauseEach:false});
    assert.deepEqual(rest.targets.map(t=>t.key),[key(c.session),key(a.session)]);
    assert.equal(rest.budget.deadline,afterA.budget.deadline);
    await confirm(rest);
    console.log('Dynamic: one seat only, override hint, return to fixed order with same budget OK');
  }
  const result=cmd('status');
  assert.deepEqual(result.posts.map(x=>x.text),[topic,opening,second,...(multi?[other]:[]),third],result.phase);
  assert.equal(inputs.a.length,multi?6:4);
  assert.equal(inputs.b.length,1);
  assert.match(inputs.b[0],/^【圆桌 · 回执联调｜议题讨论 2\//);
  assert(inputs.b[0].includes(first) && inputs.b[0].includes(topic) && !inputs.b[0].includes(aOnly));
  const final=inputs.a.at(-1);
  assert(final.includes(second) && final.includes(aOnly) && final.includes(segmentOnly) && !final.includes(bOnly));
  if(multi) {
    const thirdSeat=inputs.a.at(-2);
    assert(thirdSeat.includes(cOnly) && thirdSeat.includes(first) && thirdSeat.includes(second));
    assert(!thirdSeat.includes(aOnly) && !thirdSeat.includes(segmentOnly) && !thirdSeat.includes(bOnly));
    assert(final.includes(other) && !final.includes(cOnly));
    if(!dynamic) assert.deepEqual(review.targets.map(t=>t.route),[queued?'queue':'exec','sidecar','exec']);
  }
  assert(!inputs.b[0].includes(segmentOnly));
  assert.equal(readFileSync(basePath,'utf8'),history);
  if(rollover) {
    const rows=readFileSync(segmentPath,'utf8').trimEnd().split('\n').map(line=>JSON.parse(line));
    assert(rows.some(r=>r.type==='world_state' && r.payload.state.environments?.current_date));
    assert(rows.some(r=>r.type==='response_item' && r.payload.role==='user' &&
      r.payload.internal_chat_message_metadata_passthrough?.content_item_kinds?.[0]==='environments.environment_context'));
    console.log('Native read-only date change: automatic handoff and original prompt verified');
  }
  assert.equal(cmd('open',{peer}).posts.length,result.posts.length);
  if(process.argv.includes('--check-task') && !queued) {
    answers.splice(inputs.a.length,0,'定向模拟回报','后续只读回复');
    cmd('mode',{peer,mode:'execute'});
    const work={kind:'task',to:key(a.session),goal:'仅检查权限记录',scope:'临时工作区，不修改文件',acceptance:'只返回文本'};
    const task=cmd('preview',{peer,work});
    assert.match(task.targets[0].instruction,/只读/);
    cmd('send',{peer,token:task.token,acceptWork:true});
    while(cmd('status').active) {assert(Date.now()<deadline);await pause(80);}
    assert.equal(cmd('status').posts.at(-1).text,'定向模拟回报',cmd('status').phase);
    const policy=()=>readFileSync(segmentPath,'utf8').trimEnd().split('\n').map(row=>JSON.parse(row))
      .findLast(row=>row.type==='turn_context').payload.sandbox_policy?.type;
    assert.equal(policy(),'read-only');
    cmd('mode',{peer,mode:'topic'});
    await confirm(cmd('preview',{peer,order:[key(a.session)],text:'恢复讨论'}));
    assert.equal(cmd('status').posts.at(-1).text,'后续只读回复',cmd('status').phase);
    assert.equal(policy(),'read-only');
    console.log('Independent Codex: read-only task and follow-up discussion verified');
  }
  if(queued) {
    assert.equal(completed.length,2);
    assert(completed.every(p=>p.threadId===a.session && p.turn.status==='completed'));
    assert.notEqual(completed[0].turn.id,completed[1].turn.id);
    // Stop after the real CLI acknowledges enqueue, before the owner consumes it.
    const next=cmd('preview',{peer,text:'确认叫停后只核对回执。'});
    cmd('send',{peer,token:next.token,acceptQueue:true});
    while(!cmd('status').phase.includes('已排队')) {
      assert(cmd('status').active && Date.now()<deadline,cmd('status').phase);
      await pause(20);
    }
    cmd('stop',{peer});
    while(cmd('status').active) { assert(Date.now()<deadline);await pause(10); }
    const ticket=cmd('inspect',{peer});
    assert(ticket.queueId);
    assert.equal(cmd('status').posts.length,result.posts.length+1);
    rounds.close();
    db.close();
    db=new DatabaseSync(join(tmp,'table.sqlite'));
    wire=makeWire();
    rounds=new Rounds(db,tmp,()=>{},wire);
    cmd('list');
    assert(cmd('open',{peer}).pending);
    assert.equal(cmd('inspect',{peer}).queueId,ticket.queueId);
    while(completed.length<3) { assert(Date.now()<deadline); await pause(100); }
    await pause(500);
    cmd('recover',{peer});
    while(cmd('status').active) { assert(Date.now()<deadline);await pause(20); }
    const restored=cmd('status');
    assert.equal(restored.pending,false,restored.phase);
    assert.equal(restored.posts.at(-1).text,'停止后送达的答复');
    assert.equal(restored.posts.length,result.posts.length+2);
    assert.equal(inputs.a.length,answers.length);
    assert.equal(inputs.b.length,1);
    assert.equal(wire.bridge.jobs.size,0);
    assert.throws(()=>cmd('recover',{peer}),/没有待核对/);
    console.log('Real queue: stop after enqueue, reopen and recover one late reply without redispatch OK');
    if(process.argv.includes('--check-task')) {
      // The test fixture provides the artifact. The CLI stays read-only.
      const artifact='仅限这份文件 '+randomUUID();
      writeFileSync(join(workA,'brief.txt'),artifact);
      cmd('mode',{peer,mode:'execute'});
      cmd('request.create',{peer,from:key(id),source:3,to:key(a.session),goal:'交付已有简报',
        scope:'仅允许共享 brief.txt',acceptance:'按原样交回',limit:2});
      const work={kind:'dispatch',requestId:'R-001'};
      const before=cmd('preview',{peer,work});
      assert.equal(before.targets[0].route,'queue');
      assert.throws(()=>cmd('send',{peer,token:before.token,acceptWork:true}),/队列/);
      assert.equal(cmd('work',{peer}).requests[0].used,0);
      answers.push('submit R-001 v1 brief.txt | 文件由隔离测试预置');
      await confirm(cmd('preview',{peer,work}));
      const submitted=cmd('work',{peer}).requests[0];
      assert.equal(submitted.status,'submitted',cmd('status').phase);
      const params={peer,requestId:work.requestId,version:1,sha256:submitted.versions[0].sha256};
      cmd('request.share',{...params,path:'received.txt',confirmed:true});
      assert.equal(readFileSync(join(workB,'received.txt'),'utf8'),artifact);
      await confirm(cmd('preview',{peer,work:{...work,kind:'return'}}));
      assert.equal(cmd('work',{peer}).requests[0].status,'delivered',cmd('status').phase);
      assert.equal(inputs.b.length,2);
      assert(inputs.b[1].includes('received.txt') && inputs.b[1].includes(params.sha256));
      assert(![artifact,aOnly,topic,workA].some(x=>inputs.b[1].includes(x)));
      cmd('request.accept',params);
      const {helpId}=proposeHelp(tmp,'席位提示','说明交付回执的含义');
      answers.push('一次文字咨询答复');
      cmd('mode',{peer,mode:'chat'});
      const help={kind:'help',helpId,to:key(a.session)};
      await confirm(cmd('preview',{peer,work:help}));
      assert.equal(helpStatus(tmp,helpId).status,'answered',cmd('status').phase);
      assert.throws(()=>cmd('preview',{peer,work:help}),/已处理/);
      assert.equal(cmd('work',{peer}).requests[0].status,'accepted');
      assert.equal(cmd('work',{peer}).requests[0].used,2);
      assert.equal(inputs.a.length,answers.length);
      assert(!JSON.stringify(cmd('minutes',{peer})).includes('一次文字咨询答复'));
      console.log('Real queue and simulated Sidecar: approved file request, copy, return, accept and one-shot help OK');
    }
  }
  if(process.argv.includes('--multi-desk')) {
    // Two real desks, a single native lane. Both sends happen synchronously
    // before the first adapter can return. The second must use a sealed pin.
    for(const seat of [key(a.session),key(id)]) {
      const codexLane=seat===key(a.session);
      if(codexLane) answers.splice(inputs.a.length,0,'甲桌回报','乙桌回报');
      const start=codexLane?inputs.a.length:inputs.b.length;
      const sendOne=title=>{
        const {peer}=cmd('create',{...selected,title});
        const {token}=cmd('preview',{peer,text:title+'的问题',order:[seat]});
        return cmd('send',{peer,token,acceptQueue:queued});
      };
      const left=sendOne('甲桌'),right=sendOne('乙桌');
      assert.ok(left.active && left.pending);
      assert.equal(right.waiting[0]?.position,1,right.phase);
      assert.equal(right.posts.length,0);
      const end=Date.now()+45000;
      while(cmd('status').anyActive) {
        assert(Date.now()<end,cmd('status').phase);
        await pause(80);
        if(wire.bridge.jobs.size || Date.now()-wire.last>1000) await poll();
      }
      for(const {peer,title} of [left,right]) {
        const result=cmd('open',{peer});
        assert.equal(result.posts.length,2,title+' '+result.phase);
        assert.equal(result.posts[0].text,title+'的问题');
        assert.equal(result.posts[1].text,codexLane?title+'回报':'已收到路径');
        assert.equal(result.budget.used,1);
        assert(!result.pending);
      }
      assert.equal((codexLane?inputs.a:inputs.b).length,start+2);
    }
    console.log('Cross-desk FIFO with Codex '+review.targets[0].route+' and simulated Sidecar verified');
  }
  if(process.argv.includes('--channels')) {
    const {peer}=cmd('create',{...selected,title:'执行和闲聊'});
    cmd('mode',{peer,mode:'execute'});
    const to=key(a.session),beta=key(id);
    const task={kind:'task',to,goal:'独立任务资料',scope:'仅阅读',acceptance:'只返回文本'};
    const calls=inputs.a.length;
    answers.splice(calls,0,'私下回报','忙席稍后回答');
    const taskReview=cmd('preview',{peer,work:task});
    cmd('send',{peer,token:taskReview.token,acceptWork:true,acceptQueue:queued});
    const idle=cmd('sidePreview',{peer,text:'候选名单',targets:[]});
    assert.ok(!idle.targets.some(x=>x.key===to));
    assert.ok(idle.skipped.some(x=>x.key===to));
    const side=cmd('sidePreview',{peer,text:'只发这条问题',targets:[to,beta]});
    const started=cmd('sideSend',{peer,token:side.token,confirmed:true});
    assert.equal(started.waiting.length,1,started.phase);
    assert.equal(started.waiting[0].key,to);
    assert.equal(started.sideChats.length,1);
    assert.ok(started.executions.length===1);
    const end=Date.now()+45000;
    while(cmd('status').active) {
      assert(Date.now()<end,cmd('status').phase);
      await pause(80);
      if(wire.bridge.jobs.size || Date.now()-wire.last>1000) await poll();
    }
    const result=cmd('status');
    assert.equal(result.posts.length,5,result.phase);
    assert.equal(result.posts.filter(p=>p.replyTo===2).length,2);
    assert.equal(result.posts.find(p=>p.replyTo===1).text,'私下回报');
    assert.equal(result.posts.find(p=>p.replyTo===2 && p.author===to).text,'忙席稍后回答');
    assert.ok(inputs.b.at(-1).includes('只发这条问题'));
    assert.doesNotMatch(inputs.b.at(-1),/独立任务资料|私下回报/);
    assert.equal(inputs.a.length,calls+2);
    console.log('Execution chat: one native '+(queued?'queue':'exec')+' task, idle App and delayed named chat verified');
  }
  if(process.argv.includes('--meeting')) {
    const until=async predicate=>{
      const end=Date.now()+45000;
      while(!predicate()) {
        assert(Date.now()<end,'Meeting timeout: '+cmd('status').phase);
        await pause(60);
        if(wire.bridge.jobs.size || Date.now()-wire.last>1000) await poll();
      }
    };
    const owner=key(a.session),guest=key(id);
    const {peer}=cmd('create',{...selected,title:'会外咨询测试'});
    const {helpId}=proposeHelp(tmp,'暂不绑定','只分享这条问题',true);
    await poll();
    const proposal=cmd('meeting.preview',{peer,helpId,owner,seats:[guest]});
    assert.equal(proposal.extra,2);
    answers.splice(inputs.a.length,0,'短会已归纳');
    const {title}=cmd('meeting.send',{peer,token:proposal.token,acceptQueue:queued,acceptMeeting:true});
    await until(()=>!rounds.busy);
    const child=cmd('recent').find(s=>s.title===title);
    assert(child && helpStatus(tmp,helpId).status==='answered',child?.status);
    assert.equal(cmd('status').posts.length,0);
    assert.equal(cmd('open',{peer:child.peer}).posts.at(-1).text,'短会已归纳');
    assert(inputs.b.at(-1).includes('只分享这条问题') && !inputs.b.at(-1).includes(aOnly));
    assert(inputs.a.at(-1).includes('短会回传'));
    console.log('External meeting: confirmed isolated guest and original Codex '+review.targets[0].route+' return OK');
    if(queued) {
      // Hold the local fixture answer while the real queue owns the turn.
      // Supply a synthetic tool event without editing the user's hook setup.
      wire.access={configureWire(){},hook:()=>({installed:true,guarded:true,revision:'test-only'})};
      cmd('open',{peer});
      cmd('mode',{peer,mode:'execute'});
      await poll();
      const count=inputs.a.length;
      answers.splice(count,0,'原任务已汇报','核对短会回传');
      holdAnswer={...Promise.withResolvers(),index:count+1};
      const p=cmd('preview',{peer,work:{kind:'task',to:owner,goal:'不可转发的原任务',scope:'模拟',acceptance:'只作文字回报'},
        meeting:{seats:[guest],limit:1,wake:true}});
      cmd('send',{peer,token:p.token,acceptWork:true,acceptQueue:true,acceptMeeting:true});
      await until(()=>inputs.a.length===count+1);
      const job=rounds.table.executions[0];
      await until(()=>codexHookTurn(job));
      const prefix=job.prompt.split('\n').find(line=>line.startsWith('& ')),token=prefix.split(' ').at(-1);
      assert.deepEqual(await handleHook(tmp,'codex',{hook_event_name:'PreToolUse',session_id:a.session,
        turn_id:codexHookTurn(job),transcript_path:job.item.file,cwd:job.item.cwd,
        tool_name:'Bash',tool_input:{command:prefix+" meet '2' '核对一个约束'"}}),{});
      const ack=await editCommand(['--task',token,'meet','2','核对一个约束'],tmp);
      await until(()=>cmd('status').executions[0]?.phase.includes('待查收'));
      assert.equal(inputs.a.length,count+1);
      assert.match(inputs.b.at(-1),/核对一个约束/);
      assert.doesNotMatch(inputs.b.at(-1),/不可转发的原任务|--task/);
      holdAnswer.resolve();
      await until(()=>!rounds.busy);
      assert.equal(cmd('status').posts.at(-1).text,'原任务已汇报',cmd('status').phase);
      const shortPeer=cmd('status').posts[0].shortPeer;
      assert(shortPeer && !cmd('recent').some(s=>s.peer===shortPeer));
      const returned=cmd('open',{peer:shortPeer});
      assert.equal(returned.title,ack.title);
      assert.equal(returned.posts.at(-1).text,'核对短会回传',returned.phase);
      assert.equal(inputs.a.length,count+2);
      assert.equal(returned.budget.used,2);
      console.log('Task meeting: live CLI queue turn + simulated PreToolUse, one isolated App consult and one sealed Codex return OK');
    }
  }
  console.log('Segmented Codex '+review.targets[0].route+' -> simulated agentapi -> '+(multi?'second Codex exec -> ':'')+'original active segment OK; private markers isolated');
} finally {
  holdAnswer?.resolve();
  rounds?.close();
  if(app && app.exitCode===null) {
    app.stdin.end();
    const guard=setTimeout(()=>app.kill(),2500);
    try { await appClose; } finally { clearTimeout(guard); }
  }
  db?.close();
  server.close();
  rmSync(tmp,{force:true,recursive:true,maxRetries:5,retryDelay:300});
}
