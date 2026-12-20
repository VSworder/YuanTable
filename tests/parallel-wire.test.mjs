import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as pause} from 'node:timers/promises';
import {SessionWire,digest} from '../src/core/session-wire.mjs';
import {codexReceipt} from '../src/core/codex-session.mjs';
import {pollOnce} from '../src/core/relay/agy-sidecar.mjs';
import {sign,snapshot,readTurn} from '../src/core/relay/agy-desktop.mjs';

const row=p=>JSON.stringify(p)+'\n';
const answer=(step_index,content,status='DONE')=>row({type:'PLANNER_RESPONSE',source:'MODEL',step_index,content,status});
const base=answer(0,'初始状态');
const user=text=>row({step_index:1,type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',
  content:'<USER_REQUEST>\n'+text+'\n</USER_REQUEST>'});
async function until(f) {
  const end=Date.now()+3000;
  while(!f()) {
    assert(Date.now()<end,'等待模拟 App 状态超时');
    await pause(5);
  }
}
function exchange({port,token},action) {
  const nonce=Date.now()+'-'+randomUUID();
  return fetch('http://127.0.0.1:'+port+'/agy-desktop',{method:'POST',headers:{
    'x-yuan-nonce':nonce,'x-yuan-action':action,'x-yuan-proof':sign(token,nonce+'/'+action)}});
}

// Actual loopback poll protocol and native transcript reader. The only
// simulated part is agentapi, which never launches a process or an App.
async function fixture(t) {
  const root=path.resolve(import.meta.dirname,'../artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'wire-')),brain=path.join(dir,'brain');
  const wire=new SessionWire(dir,{brain,home:dir,exe:process.execPath,timing:{tick:10,stableMs:10}});
  const jobs=[],invoked=[],delivered=[];
  t.after(async()=>{
    for(const j of jobs) j.ctrl.abort();
    await Promise.allSettled(jobs.map(j=>j.done));
    wire.close();
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
  });
  const index=new DatabaseSync(path.join(dir,'conversation_summaries.db'));
  index.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, workspace_uris TEXT, title TEXT)');
  const items=['甲','乙','丙'].map(title=>{
    const id=randomUUID(),cwd=path.join(dir,title);
    const file=path.join(brain,id,'.system_generated','logs','transcript.jsonl');
    fs.mkdirSync(cwd);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,base);
    index.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)').run(id,JSON.stringify([cwd]),title);
    return {id,cwd,file,title,harness:'agy',source:'desktop'};
  });
  index.close();
  const peer='table-'+digest(randomUUID());
  function start(n,table=peer) {
    const item=items[n],ctrl=new AbortController(),phases=[];
    const job={peer:table,item,pin:wire.pin(item),messageId:randomUUID(),prompt:'任务 '+item.title,route:'sidecar'};
    const done=wire.send(job,ctrl.signal,s=>phases.push(s),s=>delivered.push([item.title,s]));
    done.catch(()=>{}); // Cancellation can settle before the matching assertion.
    const ticket={job,ctrl,phases,done};
    jobs.push(ticket);
    return ticket;
  }
  function finish({job},reply,status) {
    fs.writeFileSync(job.item.file,base+user(job.prompt)+answer(2,reply,status));
  }
  const descriptor=()=>JSON.parse(fs.readFileSync(wire.descriptor));
  const poll=(d=descriptor(),beforeReceipt)=>pollOnce({
    dispatch:{controlPort:d.port},
    agy:{...wire.cfg,desktopRelay:{enabled:true,grants:d.grant?[d.grant]:[]}}
  },d.token,process.execPath,async (_exe,args)=>{
    invoked.push(args.slice(3));
    await beforeReceipt?.();
    return {stdout:JSON.stringify({response:{sendMessage:{recipientId:args[3]}}})};
  });
  wire.start();
  await once(wire.server,'listening');
  assert.equal(await poll(),false);
  return {wire,start,finish,descriptor,poll,items,invoked,delivered};
}

const batch=row({type:'PLANNER_RESPONSE',source:'MODEL',step_index:2,status:'DONE',content:'工具执行中',
  tool_calls:[{name:'update_focus'},{name:'run_command'}]});
const denied='tool call denied by pre-tool hook: 严格协作无法确认命令写入范围，已拒绝。请使用明确文件工具或单独安排执行。';
const rejection={type:'GENERIC',source:'MODEL',step_index:3,status:'ERROR',error:denied,
  content:'Created At: 2026-12-19T10:32:00Z\nCompleted At: 2026-12-19T10:32:01Z\nEncountered error in step execution: '+denied};
const otherResult=row({type:'GENERIC',source:'MODEL',step_index:4,status:'DONE',exit_code:1,content:'工具失败'});
test('多桌 · 反重力只等待已知活跃步骤，首尾之间只允许本次核实的回复',async t=>{
  const f=await fixture(t),{wire,items:[item]}=f;
  const pin=wire.pin(item);
  assert.deepEqual(wire.probe(item),{busy:false,pin});
  for(const tail of [user('原生问题'),batch,answer(2,'推理','RUNNING'),answer(2,'审批','AWAITING_APPROVAL')]) {
    fs.writeFileSync(item.file,base+tail);
    assert.deepEqual(wire.probe(item),{busy:true});
    assert.throws(()=>wire.pin(item),/未确认结束/);
  }
  for(const tail of [user('半行').trimEnd(),answer(2,'异常','ERROR')]) {
    fs.writeFileSync(item.file,base+tail);
    assert.throws(()=>wire.probe(item),/未确认结束|尚未写完/);
  }
  fs.writeFileSync(item.file,base);
  const a=f.start(0);
  await until(()=>a.phases.includes('等待桌面领取'));
  await f.poll(f.descriptor(),()=>f.finish(a,'一致的回复'));
  await a.done;
  const sealed=wire.seal(a.job,'一致的回复');
  assert.deepEqual(sealed,wire.pin(item));
  assert.throws(()=>wire.seal(a.job,'其他回复'),/回执/);
  fs.appendFileSync(item.file,row({...JSON.parse(user('私聊')),step_index:3})+answer(4,'一致的回复'));
  assert.notDeepEqual(wire.pin(item),sealed);
  assert.throws(()=>wire.seal(a.job,'一致的回复'),/其他输入/);
  fs.writeFileSync(item.file,answer(0,'状态伪造')+user(a.job.prompt)+answer(2,'一致的回复'));
  assert.throws(()=>wire.seal(a.job,'一致的回复'),/历史已变化/);
});

test('多桌 · 原窗口在反重力发布授权后插话，拒绝在新水位领取',async t=>{
  const f=await fixture(t),{wire,items:[item]}=f;
  const run=wire.bridge.run.bind(wire.bridge);
  wire.bridge.run=(...args)=>{
    fs.appendFileSync(item.file,user('其他窗口')+answer(2,'原窗口刚答完'));
    return run(...args);
  };
  const a=f.start(0);
  await assert.rejects(a.done,/会话已变化/);
  assert(!wire.blocked(item));
  assert.deepEqual(f.invoked,[]);
});

test('多桌 · Codex 忙碌没有授权基线，结束后仍按原轮次与完整记录核对',async t=>{
  const {wire}=await fixture(t);
  const cwd=wire.home,id=randomUUID(),turn=randomUUID();
  const item={id,cwd,file:path.join(cwd,'example.jsonl'),harness:'codex',source:'sessions'};
  const event=p=>row({type:'event_msg',payload:p});
  const head=row({type:'session_meta',payload:{id,cwd}});
  const before=head+event({type:'task_complete'});
  fs.writeFileSync(item.file,head);
  assert.throws(()=>wire.probe(item),/上轮未确认/);
  fs.writeFileSync(item.file,before);
  const pin=wire.pin(item),prompt='题目',job={item,pin,prompt,route:'exec',turn};
  assert.deepEqual(wire.probe(item),{busy:false,pin});
  const start=event({type:'task_started',turn_id:turn});
  const context=row({type:'turn_context',payload:{turn_id:turn,cwd,model:'model-a'}});
  const ask=event({type:'user_message',message:prompt});
  const done=event({type:'task_complete',turn_id:turn,last_agent_message:'答复'});
  for(const tail of [start,start+context,start+context+ask]) {
    fs.writeFileSync(item.file,before+tail);
    assert.deepEqual(wire.probe(item),{busy:true});
    assert.throws(()=>wire.pin(item),/正忙/);
  }
  fs.appendFileSync(item.file,done);
  const sealed=wire.seal(job,'答复');
  assert.deepEqual(sealed,wire.pin(item));
  assert.throws(()=>wire.seal({...job,turn:randomUUID()},'答复'),/轮次/);
  assert.throws(()=>wire.seal({...job,prompt:'另一桌'},'答复'),/原文/);
  fs.appendFileSync(item.file,start+context+ask+done);
  assert.notDeepEqual(wire.pin(item),sealed);
  assert.throws(()=>wire.seal(job,'答复'),/其他轮次/);
  fs.writeFileSync(item.file,before+start.trimEnd());
  assert.throws(()=>wire.probe(item),/尚未写完/);
});

test('多桌 · Codex 自动接力核对完整增量，未知附加记录不改变普通回执兼容性',async t=>{
  const {wire}=await fixture(t);
  const cwd=wire.home,id=randomUUID(),turn=randomUUID(),prompt='原问题';
  const item={id,cwd,file:path.join(cwd,'handoff.jsonl'),harness:'codex',source:'sessions'};
  const event=payload=>row({type:'event_msg',payload});
  const message=(role,text)=>row({type:'response_item',payload:{type:'message',role,content:[{text}]}});
  const before=row({type:'session_meta',payload:{id,cwd}})+event({type:'task_complete'});
  fs.writeFileSync(item.file,before);
  const pin=wire.pin(item),job={item,pin,prompt,route:'exec',turn};
  const start=event({type:'task_started',turn_id:turn});
  const context=row({type:'turn_context',payload:{turn_id:turn,cwd,model:'model-a'}});
  const ask=event({type:'user_message',message:prompt});
  const end=event({type:'task_complete',turn_id:turn,last_agent_message:'答复'});
  const main=start+context+message('user',prompt)+ask+message('assistant','答复');
  const done=main+end,usage=event({type:'token_count'});
  fs.writeFileSync(item.file,before+usage+done+usage);
  assert.deepEqual(wire.seal(job,'答复'),wire.pin(item));
  const profile={type:'managed',network:'restricted',file_system:{type:'restricted',entries:[{access:'read'}]}};
  const settings={model:'model-a',cwd,reasoning_effort:'high',approval_policy:'on-request',permission_profile:profile};
  const applied=event({type:'thread_settings_applied',thread_id:id,thread_settings:settings});
  const readOnly=row({type:'turn_context',payload:{...settings,turn_id:turn,effort:'high',sandbox_policy:{type:'read-only'}}});
  const meter=row({type:'token_usage_record',payload:{thread_id:id,turn_id:turn,session_id:id,usage:{total_tokens:60}}});
  const resumed=main.replace(context,readOnly)+meter+usage+end;
  fs.writeFileSync(item.file,before+applied+resumed);
  assert.deepEqual(wire.seal(job,'答复'),wire.pin(item));
  for(const extra of [done+message('user','原窗口插话'),done+message('assistant','答复'),
    applied+applied+resumed,resumed+applied,applied+resumed.replace('read-only','workspace-write'),
    applied.replace('model-a','other')+resumed,applied+resumed.replace(meter,meter.replace(turn,randomUUID())),
    applied+resumed.replace(readOnly,''),resumed+meter,
    done+row({type:'session_meta',payload:{id:randomUUID(),cwd}}),done+'invalid\n',context+done,
    main+message('user','额外原话')+end,main+context+end,
    main+event({type:'agent_message',turn_id:randomUUID()})+end,main+row({type:'response_item',payload:{}})+end]) {
    fs.writeFileSync(item.file,before+extra);
    assert.equal(codexReceipt(item,pin,prompt,false,turn),'答复');
    assert.throws(()=>wire.seal(job,'答复'),/Codex|JSON/);
  }
  const queued=event({type:'task_started',turn_id:turn,turn_attribution:{turn_trigger:'queue'}})+context+
    event({type:'item_completed',thread_id:id,turn_id:turn,item:{type:'UserMessage',content:[{text:prompt}]}})+end;
  const readQueue=()=>codexReceipt(item,pin,prompt,true,turn,{sealing:true});
  fs.writeFileSync(item.file,before+queued+usage);
  assert.equal(readQueue(),'答复');
  fs.writeFileSync(item.file,before+applied+queued);
  assert.throws(readQueue,/接续设置/);
  fs.writeFileSync(item.file,before+queued+usage);
  fs.appendFileSync(item.file,message('user','额外原话'));
  assert.throws(readQueue,/本轮之外/);
});

test('多桌 · Codex 只读接续的环境说明与状态增量成对核对，不能掩盖插话或权限变化',async t=>{
  const {wire}=await fixture(t);
  const cwd=wire.home,id=randomUUID(),turn=randomUUID(),prompt='请讨论测试方案。';
  const item={id,cwd,file:path.join(cwd,'environment.jsonl'),harness:'codex',source:'sessions'};
  const event=payload=>({type:'event_msg',payload});
  const before=row({type:'session_meta',payload:{id,cwd}})+row(event({type:'task_complete'}));
  fs.writeFileSync(item.file,before);
  const pin=wire.pin(item),job={item,pin,prompt,route:'exec',turn};
  const profile={type:'managed',network:'restricted',file_system:{type:'restricted',
    entries:[{path:{type:'special',value:{kind:'root'}},access:'read'}]}};
  const settings={cwd,model:'model-a',approval_policy:'on-request',permission_profile:profile};
  const applied=event({type:'thread_settings_applied',thread_id:id,thread_settings:settings});
  const start=event({type:'task_started',turn_id:turn,turn_attribution:{turn_id:turn,turn_trigger:'exec'}});
  const context={type:'turn_context',payload:{...settings,turn_id:turn,sandbox_policy:{type:'read-only'}}};
  const time={current_date:'2026-01-02',timezone:'Asia/Shanghai'};
  const xml='<environment_context>\n  <current_date>'+time.current_date+'</current_date>\n  <timezone>'+
    time.timezone+'</timezone>\n  <filesystem><workspace_roots><root>'+cwd+'</root></workspace_roots>'+
    '<permission_profile type="managed"><file_system type="restricted"><entry access="read">'+
    '<special>:root</special></entry></file_system></permission_profile></filesystem>\n</environment_context>';
  const input=(text,kind='user.text',provenance={type:'user'},turn_id=turn)=>({
    type:'response_item',timestamp:'2026-01-01T16:05:00.000Z',payload:{
      type:'message',role:'user',content:[{type:'input_text',text}],
      internal_chat_message_metadata_passthrough:{turn_id,content_item_kinds:[kind],content_item_metadata:[{provenance}]}
    }});
  const env=(text=xml,source={type:'harness',hook:false},tid=turn)=>
    input(text,'environments.environment_context',source,tid);
  const patch=(environments,extra={})=>({type:'world_state',payload:{full:false,state:{environments,...extra}}});
  const desktop={cloud_skills:null,model_catalog_change:null,tools:{example:null},
    host_skills:{body:'test',version:null,entries:null,includeInstructions:true},
    skills:{usage:null,includeInstructions:true},top_level_tools:{example:'a'.repeat(40),removed:null}};
  const world=patch(time,desktop);
  const dev={type:'response_item',payload:{type:'message',role:'developer',content:[]}};
  const ask=event({type:'item_completed',thread_id:id,turn_id:turn,
    item:{type:'UserMessage',content:[{type:'text',text:prompt}]}});
  const end=event({type:'task_complete',turn_id:turn,last_agent_message:'答复'});
  const write=(rows,first=[applied,start])=>fs.writeFileSync(item.file,before+[...first,...rows,ask,end].map(row).join(''));
  const normal=[context,input(prompt)];
  for(const delta of [world,patch({current_date:time.current_date}),patch({timezone:time.timezone})]) {
    write([dev,env(),dev,delta,...normal]);
    assert.deepEqual(wire.seal(job,'答复'),wire.pin(item));
  }
  for(const prefix of [
    [input(xml),world],[env(xml,{type:'user'}),world],[env(xml,{type:'harness',hook:true}),world],
    [env(xml,undefined,randomUUID()),world],[env(xml.replace(cwd,cwd+'-other')),world],
    [env(xml.replace('access="read"','access="write"')),world],[env(xml+'\n原窗口输入'),world],
    [env(xml.replace('Asia/Shanghai','Invalid/Zone')),patch({timezone:'Invalid/Zone'})],
    [env(),patch({...time,current_date:'2026-01-01'})],[env(),patch({timezone:'UTC'})],
    [env(),patch(time,{permissions:{}})],[env(),patch({...time,cwd:'other'})],
    [env(),patch(time,{skills:{instruction:'extra'}})],[env(),patch(time,{tools:{x:'extra'}})],
    [env(),{type:'world_state',payload:{...world.payload,full:true}}],
    [env()],[world],[env(),env(),world],[env(),world,world],[world,env()],
    [env(),input('插话'),world],[env(),world,input('插话')]
  ]) {
    write([...prefix,...normal]);
    assert.equal(codexReceipt(item,pin,prompt,false,turn),'答复');
    assert.throws(()=>wire.seal(job,'答复'),/Codex/);
  }
  const valid=[env(),world,...normal];
  for(const rows of [[env(),world,context],[...valid,input('另一条原话')],[context,env(),world,input(prompt)],
    [env(),world,context,input(prompt,'user.text',{type:'user'},randomUUID())]]) {
    write(rows);
    assert.throws(()=>wire.seal(job,'答复'),/Codex/);
  }
  write(valid,[start]);
  assert.throws(()=>wire.seal(job,'答复'),/Codex/);
  write(valid,[applied,event({...start.payload,turn_attribution:{turn_id:turn,turn_trigger:'composer'}})]);
  assert.throws(()=>wire.seal(job,'答复'),/Codex/);
  write(valid,[event({...start.payload,turn_attribution:{turn_trigger:'queue'}})]);
  assert.throws(()=>codexReceipt(item,pin,prompt,true,turn,{sealing:true}),/Codex/);
  const altered=structuredClone(applied);
  altered.payload.thread_settings.permission_profile.file_system.entries[0].path.value.kind='other';
  write(valid,[altered,start]);
  assert.throws(()=>wire.seal(job,'答复'),/Codex/);

  // A new read-only exec may keep the previous settings without re-emitting them.
  const saved=before+row(applied), body=[start,...valid,ask,end].map(row).join('');
  fs.writeFileSync(item.file,saved);
  const prior=wire.pin(item);
  fs.appendFileSync(item.file,body);
  assert.deepEqual(wire.seal({...job,pin:prior},'答复'),wire.pin(item));
});

test('多桌 · Codex 原进程排队恢复桌面环境，核实日期撤除和目录，拒绝混入私聊或权限变化',async t=>{
  const {wire}=await fixture(t);
  const cwd=wire.home,id=randomUUID(),turn=randomUUID(),prev=randomUUID(),prompt='接着讨论。';
  const item={id,cwd,file:path.join(cwd,'native-queue.jsonl'),harness:'codex',source:'sessions'};
  const evt=payload=>({type:'event_msg',payload});
  const system={cwd,model:'demo',approval_policy:'on-request',approvals_reviewer:'user',disabled_plugin_ids:[],
    sandbox_policy:{type:'read-only'},permission_profile:{type:'managed',network:'restricted',
      file_system:{type:'restricted',entries:[{access:'read',path:{type:'special',value:{kind:'root'}}}]}}};
  const previous={type:'turn_context',payload:{...system,turn_id:prev}};
  const prior=[{type:'session_meta',payload:{id,cwd}},previous,evt({type:'task_complete',turn_id:prev})].map(row).join('');
  fs.writeFileSync(item.file,prior);
  const pin=wire.pin(item);
  const started=evt({type:'task_started',turn_id:turn,turn_attribution:{turn_id:turn,turn_trigger:'queue'}});
  const msg=(role,kind,provenance,text,turn_id=turn)=>({type:'response_item',payload:{
    type:'message',role,content:[{type:'input_text',text}],
    internal_chat_message_metadata_passthrough:{turn_id,content_item_kinds:[kind],content_item_metadata:[{provenance}]}}});
  const xml='<environment_context>\n  <current_date status="unavailable" />\n  <filesystem><workspace_roots><root>'+
    cwd+'</root></workspace_roots><permission_profile type="managed"><file_system type="restricted">'+
    '<entry access="read"><special>:root</special></entry></file_system></permission_profile></filesystem>\n</environment_context>';
  const env=(text=xml,source={type:'harness',hook:false},tid=turn)=>msg('user','environments.environment_context',source,text,tid);
  const tools=msg('developer','tools.deferred_namespaces',{type:'tool',namespace:'tool_search'},'demo: Example tool');
  const stamp='c'.repeat(40);
  const skills={version:1,entries:{test:{fingerprint:'b'.repeat(64),shown:true}},roots:{a:'root'},
    usage:{tokens:1,characters:5},instructionsSent:true,omitDescriptions:false,tracksGrants:true};
  const clock={current_date:null,timezone:null};
  const world=(extra={})=>({type:'world_state',payload:{full:false,state:{environments:clock,...extra}}});
  const restore=world({tools:{demo:'Example tool'},top_level_tools:{a:null,b:stamp,c:{tool:stamp}},
    host_skills:{...skills,body:null,includeInstructions:null},skills,
    cloud_skills:{...skills,allocation:{totalBudget:{tokens:42},cloudLimit:3,cloudCatalogFingerprint:Array(32).fill(1)}},
    model_catalog_change:stamp});
  const context=(change={})=>({type:'turn_context',payload:{...system,turn_id:turn,...change}});
  const raw=msg('user','user.text',{type:'user'},prompt);
  const ask=evt({type:'item_completed',turn_id:turn,thread_id:id,item:{type:'UserMessage',content:[{text:prompt}]}});
  const end=evt({type:'task_complete',turn_id:turn,last_agent_message:'答复'});
  const checkQueue=(prefix,ctx=context(),begin=started,confirm=ask)=>{
    fs.writeFileSync(item.file,prior+[begin,...prefix,ctx,raw,confirm,end].map(row).join(''));
    return codexReceipt(item,pin,prompt,true,turn,{sealing:true});
  };
  assert.equal(checkQueue([env(),tools,restore]),'答复');
  assert.equal(checkQueue([env(),world()]),'答复');
  for(const prefix of [
    [env(xml+'私聊'),world()],[env(xml.replace(cwd,cwd+'X')),world()],[env(xml.replace('read','write')),world()],
    [env(xml,{type:'user'}),world()],[env(xml,undefined,prev),world()],[env(),env(),world()],
    [env(),tools,restore,msg('user','user.text',{type:'user'},'其他输入')],[env(),restore],[world()],[env()],
    [env(),world({environments:{...clock,current_date:'2026-01-02'}})],[env(),world({permissions:{}})],
    [env(),world({skills:{...skills,instruction:'text'}})],[env(),tools,world({tools:{demo:'unknown'}})]
  ]) assert.throws(()=>checkQueue(prefix),/Codex/);
  for(const changed of [{cwd:cwd+'x'},{model:'other'},{approval_policy:'never'},{approvals_reviewer:'other'},
    {disabled_plugin_ids:['extra']},{permission_profile:{...system.permission_profile,network:'enabled'}},
    {sandbox_policy:{type:'workspace-write'}}])
    assert.throws(()=>checkQueue([env(),tools,restore],context(changed)),/Codex/);
  assert.throws(()=>checkQueue([env(),world()],context(),evt({...started.payload,
    turn_attribution:{turn_trigger:'queue',turn_id:prev}})),/Codex/);
  assert.throws(()=>checkQueue([env(),world()],context(),started,evt({type:'user_message',message:prompt,
    thread:id,turn})),/Codex/);
});

test('多桌 · Codex 在结束后补写记录长度时核对最近一份原设置，不接受真实设置修改',async t=>{
  const {wire}=await fixture(t);
  const cwd=wire.home,id=randomUUID(),turn=randomUUID(),prompt='讨论交接';
  const item={id,cwd,file:path.join(cwd,'retention.jsonl'),harness:'codex',source:'sessions'};
  const event=payload=>row({type:'event_msg',payload});
  const profile={type:'managed',network:'restricted',file_system:{type:'restricted',
    entries:[{access:'read',path:{type:'special',value:{kind:'root'}}}]}};
  const settings={cwd,runtime_workspace_roots:[cwd],model:'demo',approval_policy:'on-request',
    approvals_reviewer:'user',permission_profile:profile,disabled_plugin_ids:[],
    collaboration_mode:{mode:'default',settings:{model:'demo',developer_instructions:null}}};
  const apply=(s,thread_id=id)=>event({type:'thread_settings_applied',thread_id,thread_settings:s});
  const retention={assistant_record_bytes:3600,user_record_bytes:3600};
  const updated={...settings,guardian_retention:retention};
  const tail=apply(updated);
  const head=row({type:'session_meta',payload:{id,cwd}});
  const before=event({type:'task_complete',turn_id:randomUUID()});
  const start=event({type:'task_started',turn_id:turn,turn_attribution:{turn_id:turn,turn_trigger:'exec'}});
  const ctx=row({type:'turn_context',payload:{...settings,turn_id:turn,sandbox_policy:{type:'read-only'}}});
  const input=row({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:prompt}],
    internal_chat_message_metadata_passthrough:{turn_id:turn,content_item_kinds:['user.text'],
      content_item_metadata:[{provenance:{type:'user'}}]}}});
  const ask=event({type:'item_completed',thread_id:id,turn_id:turn,item:{type:'UserMessage',content:[{text:prompt}]}});
  const done=event({type:'task_complete',turn_id:turn,last_agent_message:'可行'});
  const main=start+ctx+input+ask+done;
  function prepare(base,extra) {
    fs.writeFileSync(item.file,head+base+before);
    const job={item,prompt,turn,pin:wire.pin(item),route:'exec'};
    fs.appendFileSync(item.file,extra);
    return job;
  }
  for(const [base,extra] of [[apply(settings),main+tail],['',apply(settings)+main+tail],[tail,main+tail]]) {
    const job=prepare(base,extra);
    assert.deepEqual(wire.seal(job,'可行'),wire.pin(item));
  }
  for(const extra of [
    main+apply(updated,randomUUID()),main+apply(settings),main+tail+tail,main+tail+input,
    start+ctx+input+ask+tail+done,main.replace(input,'')+tail,
    main.replace('read-only','workspace-write')+tail,main.replace('exec','composer')+tail,
    main.replace('user.text','unknown')+tail,main.replace('"demo"','"other"')+tail,
    ...[{approval_policy:'never'},{approvals_reviewer:'other'},{runtime_workspace_roots:[cwd,'second']},
      {model:'other'},{service_tier:'new'},{reasoning_effort:'low'},{disabled_plugin_ids:['new']},
      {permission_profile:{...profile,network:'enabled'}},{guardian_retention:{...retention,unexpected:true}},
      {guardian_retention:{...retention,user_record_bytes:-1}}].map(change=>main+apply({...updated,...change}))
  ]) {
    const job=prepare(apply(settings),extra);
    assert.equal(codexReceipt(item,job.pin,prompt,false,turn),'可行');
    assert.throws(()=>wire.seal(job,'可行'),/Codex/);
  }
  for(const base of ['',apply(settings)+apply({...settings,model_provider_id:'different'}),
    apply(settings,randomUUID()),apply({...updated,guardian_retention:{...retention,user_record_bytes:42}})])
    assert.throws(()=>wire.seal(prepare(base,main+tail),'可行'),/Codex/);
  const queued=prepare(apply(settings),main.replace('exec','queue')+tail);
  assert.throws(()=>codexReceipt(item,queued.pin,prompt,true,turn,{sealing:true}),/Codex/);
});

test('反重力同批工具有一项被写前拒绝，保留管道直到剩余结果和最终回报齐全',async t=>{
  const f=await fixture(t),a=f.start(0),{file}=a.job.item;
  await f.poll(f.descriptor(),()=>fs.appendFileSync(file,user(a.job.prompt)+batch+row(rejection)));
  await until(()=>a.phases.some(s=>s.includes('写前钩子拒绝')));
  assert.deepEqual(f.delivered,[]);
  fs.appendFileSync(file,otherResult);
  await until(()=>a.phases.includes('模型处理中'));
  assert.deepEqual(f.delivered,[]);
  fs.appendFileSync(file,answer(5,'本次测试失败'));
  await a.done;
  assert.deepEqual(f.delivered,[['甲','本次测试失败']]);
  assert.equal(f.invoked.length,1);
});
test('写前拒绝不能替代最终答复、掩盖未知错误、额外输入或不匹配的工具数量',async t=>{
  const {wire,items}=await fixture(t),item=items[0];
  const pin=snapshot(wire.cfg,item.id);
  const read=body=>{
    fs.writeFileSync(item.file,base+user('题目')+body);
    return readTurn(pin,'题目');
  };
  for(const patch of [{status:'CANCELLED'},{type:'PLANNER_RESPONSE'},{source:'SYSTEM'},
    {content:rejection.content+'\n注入'},{error:'unknown'},{truncated_fields:['content']},{tool_calls:[{name:'extra'}]}])
    assert.throws(()=>read(batch+row({...rejection,...patch})));
  assert.throws(()=>read(row({...rejection,step_index:2})));
  const partial=batch+row(rejection),complete=partial+otherResult;
  assert.equal(read(partial),null);
  assert.throws(()=>read(partial+answer(4,'缺一项')));
  assert.equal(read(complete),null);
  assert.throws(()=>read(complete+row({...rejection,step_index:5})));
  assert.throws(()=>read(complete+row({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',step_index:5})));
  assert.equal(read(complete+answer(5,'失败报告')),'失败报告');
});

test('反重力只串行投递，甲等审批时乙先回报，甲迟到的结束不撤销丙的授权',async t=>{
  const f=await fixture(t),{wire,descriptor,invoked,delivered}=f;
  const a=f.start(0),first=descriptor(),b=f.start(1);
  assert.deepEqual(descriptor(),first);
  assert.match(b.phases[0],/等待反重力投递通道/);
  await until(()=>a.phases.length);
  const snapshot=[];
  assert.equal(await f.poll(first,()=>{
    snapshot.push(descriptor());
    f.finish(a,'','AWAITING_APPROVAL');
  }),true);
  assert.deepEqual(snapshot,[first]);
  await until(()=>a.phases.includes('等待桌面审批') && b.phases.includes('等待桌面领取'));
  const second=descriptor();
  assert.notEqual(first.token,second.token);
  assert.deepEqual(second.grant,wire.grant(b.job.peer,b.job.item));
  await assert.rejects(f.poll(first),/unavailable/);
  assert.equal(await f.poll(second,()=>f.finish(b,'乙回报')),true);
  await b.done;
  assert.deepEqual(delivered,[['乙','乙回报']]);
  assert(wire.blocked(a.job.item) && !wire.blocked(b.job.item));
  const c=f.start(2,'table-'+digest('另一桌')),third=descriptor();
  f.finish(a,'甲回报');
  await a.done;
  assert.deepEqual(descriptor(),third);
  assert.equal(await f.poll(third,()=>f.finish(c,'丙回报')),true);
  await c.done;
  assert.deepEqual(invoked,[a,b,c].map(x=>[x.job.item.id,x.job.prompt]));
  assert.deepEqual(delivered,[['乙','乙回报'],['甲','甲回报'],['丙','丙回报']]);
  assert.equal(descriptor().grant,null);
});

test('排队可单独取消，等待期间有原生插话则不投递',async t=>{
  const f=await fixture(t);
  const a=f.start(0),first=f.descriptor(),b=f.start(1),c=f.start(2);
  b.ctrl.abort();
  await assert.rejects(b.done,{name:'AbortError'});
  assert.deepEqual(f.descriptor(),first);
  fs.appendFileSync(c.job.item.file,answer(1,'窗口里有新活动'));
  await until(()=>a.phases.length);
  assert.equal(await f.poll(first,()=>f.finish(a,'甲完成')),true);
  await assert.rejects(c.done,/原会话已变化/);
  await a.done;
  assert.deepEqual(f.invoked,[[a.job.item.id,a.job.prompt]]);
  assert(!f.items.some(i=>f.wire.blocked(i)));
  assert.equal(f.descriptor().grant,null);
});

test('已领取后停止只保留该席回执，拒绝错配签名回报，恢复不再投递',async t=>{
  const f=await fixture(t),{wire}=f;
  const a=f.start(0),b=f.start(1);
  await until(()=>a.phases.length);
  const ack=Promise.withResolvers();
  const late=f.poll(f.descriptor(),()=>ack.promise);
  await until(()=>f.invoked.length===1);
  const previous=[...wire.bridge.jobs.keys()][0];
  a.ctrl.abort();
  await assert.rejects(a.done,/可能已送达/);
  await until(()=>b.phases.includes('等待桌面领取'));
  const d=f.descriptor();
  assert.equal(d.grant.sessionId,b.job.item.id);
  ack.resolve();
  await assert.rejects(late,/unavailable/);
  const reject=await exchange(d,'sent/'+previous);
  assert.equal(reject.status,403);
  assert.deepEqual(f.descriptor(),d);
  assert.equal(await f.poll(d,()=>f.finish(b,'乙已完成')),true);
  await b.done;
  assert(wire.blocked(a.job.item) && !wire.blocked(b.job.item));
  f.finish(a,'甲迟到');
  const signal=new AbortController().signal;
  await assert.rejects(wire.recover({...a.job,messageId:b.job.messageId},signal,assert.fail),/没有匹配/);
  const recovered=[];
  await wire.recover(a.job,signal,x=>recovered.push(x));
  assert.deepEqual(recovered,['甲迟到']);
  assert.deepEqual(f.delivered,[['乙','乙已完成']]);
  assert.equal(f.invoked.length,2);
  assert.equal(wire.blocked(a.job.item),false);
});

test('Sidecar 拒绝和结果不明都让出投递通道，仅结果不明保留原生核对锁',async t=>{
  const f=await fixture(t),{wire}=f;
  const a=f.start(0),b=f.start(1),c=f.start(2);
  for(const [ticket,state] of [[a,'rejected'],[b,'unknown']]) {
    await until(()=>ticket.phases.includes('等待桌面领取'));
    const d=f.descriptor();
    const result=await exchange(d,'claim');
    const claimed=JSON.parse((await result.json()).payload);
    assert.equal(claimed.item.id,ticket.job.item.id);
    const ack=await exchange(d,state+'/'+claimed.requestId);
    assert.equal(ack.status,200);
    await ack.text();
    await assert.rejects(ticket.done,state==='rejected'?/拒绝投递/:/可能已送达/);
    assert.equal(wire.blocked(ticket.job.item),state==='unknown');
  }
  await until(()=>c.phases.includes('等待桌面领取'));
  assert.equal(await f.poll(f.descriptor(),()=>f.finish(c,'完成')),true);
  await c.done;
  assert.deepEqual(f.delivered,[['丙','完成']]);
});
