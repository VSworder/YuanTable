import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {setImmediate as tick,setTimeout as delay} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {Rounds} from '../src/core/rounds.mjs';
import {identity} from '../src/core/session-wire.mjs';
import {codexIndex,pinCodex} from '../src/core/codex-session.mjs';
import {proposeHelp,helpStatus,prepareHelp} from '../src/core/round-help.mjs';
import {handleHook,notices,marker,consultMarker,pipePath} from '../src/core/task-hook.mjs';
import {editCommand,cliDigest,openExchange,shortExchange} from '../src/core/yt.mjs';

const row=(payload,type='event_msg')=>JSON.stringify({type,payload})+'\n';
const exec=promisify(execFile);
const q=s=>"'"+s.replaceAll("'","''")+"'";
async function until(condition) {
  for(let n=0;n<300;n++) {if(condition()) return;await delay(5);}
  assert.fail('等待隔离测试事件超时');
}
// Fake native transports only. Real session pins, desktop coordinator,
// CLI pipe, PreToolUse proofs, budgets and SQLite are exercised together.
function fixture(t,separateWorkspaces=false,createDesk=true) {
  const root=path.resolve('artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const base=fs.mkdtempSync(path.join(root,'短会-'));
  const dir=path.join(base,'simulation-data'),sessions=path.join(base,'sessions'),cli=path.join(base,'core/yt.mjs');
  for(const d of [dir,sessions,path.dirname(cli)]) fs.mkdirSync(d);
  fs.copyFileSync('src/core/yt.mjs',cli);
  const id=randomUUID(),file=path.join(sessions,'rollout-test-'+id+'.jsonl');
  const cwd=separateWorkspaces?path.join(base,'执行甲'):base;
  const agyCwd=separateWorkspaces?path.join(base,'执行乙'):base;
  if(separateWorkspaces) for(const folder of [cwd,agyCwd]) fs.mkdirSync(folder);
  fs.writeFileSync(file,row({id,cwd},'session_meta')+row({type:'task_complete'}));
  const [codex]=codexIndex(base,process.execPath);
  const agy=()=>{
    const id=randomUUID(),logs=path.join(base,id,'.system_generated','logs');
    fs.mkdirSync(logs,{recursive:true});
    return {id,harness:'agy',source:'desktop',cwd:agyCwd,file:path.join(logs,'transcript.jsonl')};
  };
  const items=[codex,agy(),agy(),agy()],keys=items.map(identity);
  const labels=['松','竹','梅','雪'];
  const calls=[],hooks={installed:true,guarded:true,revision:'fixture'},stamps=new Map();
  let db,round,peer;
  const cmd=(op,args={})=>round.command({op:'round.'+op,peer,...args});
  const wire={
    list:()=>({items,errors:[]}),access:{hook:()=>hooks},connected:true,
    blocked:()=>false,checkQueue(){},close(){},
    pin:s=>s.harness==='agy'?{version:stamps.get(s.id)??1}:{...pinCodex(s),writer:true},
    seal(job){return wire.pin(job.item);},
    recover(job,signal,deliver){deliver('核验到迟到的回复');},
    send(job,signal,progress,deliver) {
      const item=job.item,app=item.harness==='agy',turn=randomUUID();
      if(!app) fs.appendFileSync(file,row({type:'task_started',turn_id:turn,turn_attribution:{turn_trigger:'queue'}})+
        row({type:'item_completed',thread_id:id,turn_id:turn,item:{type:'UserMessage',content:[{text:job.prompt}]}}));
      const prefix=job.prompt.split('\n').find(x=>x.startsWith('& ')),token=prefix?.split(' ').at(-1);
      const gate=Promise.withResolvers();
      signal.addEventListener('abort',()=>gate.reject(Error('中断')),{once:true});
      const hook=(cmd='',patch={})=>handleHook(dir,item.harness,app?
        {hookEventName:'PreToolUse',conversationId:item.id,rootConversationId:item.id,lastUserInput:job.prompt,
          cwd:item.cwd,workspacePaths:[item.cwd],transcriptPath:item.file,
          toolCall:{name:'run_command',args:{CommandLine:cmd}},...patch}:
        {hook_event_name:'PreToolUse',session_id:id,turn_id:turn,transcript_path:file,cwd:item.cwd,
          tool_name:'Bash',tool_input:{command:cmd},...patch});
      const guard=(args,patch)=>hook([prefix,...args.map(q)].join(' '),patch);
      const invoke=(...args)=>editCommand(['--task',token,...args],dir);
      const call={job,app,token,signal,hook,guard,invoke,
        notice:()=>hook('',app?{hookEventName:'PreInvocation',invocationNum:1}:{hook_event_name:'PostToolUse'}),
        async use(...args) {assert.deepEqual(await guard(args),{});return invoke(...args);},
        async process(...args) {
          assert.deepEqual(await guard(args),{});
          const {stdout}=await exec(process.execPath,[cli,'--task',token,...args],{windowsHide:true,cwd:base});
          return JSON.parse(stdout);
        },
        fail(){gate.reject(Error('中断，交给核对流程'));},
        done(reply='观点') {
          if(!app) fs.appendFileSync(file,row({type:'task_complete',turn_id:turn}));
          else stamps.set(item.id,(stamps.get(item.id)??1)+1);
          deliver(reply);gate.resolve();
        }
      };
      calls.push(call);
      return gate.promise;
    }
  };
  const restart=()=>{
    round?.close();db?.close();
    db=new DatabaseSync(path.join(dir,'desk.db'));
    round=new Rounds(db,dir,()=>{},wire);
    cmd('list');
    if(!createDesk) return;
    if(peer) return cmd('open');
    peer=cmd('create',{title:'原桌',seats:keys,aliases:Object.fromEntries(keys.map((k,i)=>[k,labels[i]]))}).peer;
    cmd('mode',{mode:'execute'});
  };
  t.after(async()=>{
    round?.close(); await tick();db?.close();
    assert.equal(path.dirname(fs.realpathSync.native(base)),fs.realpathSync.native(root));
    fs.rmSync(base,{recursive:true,force:true,maxRetries:4});
  });
  restart();
  const saved=()=>db.prepare('SELECT data FROM session_tables').all().map(r=>JSON.parse(r.data));
  const short=()=>saved().find(s=>s.meeting);
  const preview=(index=1,meeting={seats:[keys[2],keys[3]],limit:2,wake:true},extra={})=>cmd('preview',
    {work:{kind:'task',to:keys[index],goal:'保密的任务目标',scope:'原任务的私有范围',acceptance:'原任务验收'},meeting,...extra});
  const send=(token,extra={})=>cmd('send',{token,acceptQueue:true,acceptWork:true,acceptMeeting:true,...extra});
  const start=async(...args)=>{const p=preview(...args);send(p.token);await until(()=>calls.length);return calls[0];};
  const external=(helpId,owner=keys[0],seats=[keys[1],keys[2]])=>cmd('meeting.preview',{owner,seats,helpId});
  const open=(token,more={})=>cmd('meeting.send',{token,acceptQueue:true,acceptMeeting:true,...more});
  return {dir,items,keys,calls,hooks,stamps,wire,cmd,peer,preview,send,start,external,open,restart,short,saved,get round(){return round;}};
}

test('短会临时通道只交换密文，不写任务凭据，不接受上一条请求重放',async t=>{
  const token=cliDigest(randomUUID()),args=['meet','2','仅作通道隔离检查 '+randomUUID()];
  const stamp=cliDigest([token,...args]),folder=path.join(os.tmpdir(),'YuanTable-'+cliDigest(['ask',token,stamp]));
  let count=0;
  const gate=Promise.withResolvers();
  const open=()=>openExchange(token,stamp,Date.now()+5000,async()=>{
    count++;
    await gate.promise;
    return {note:'仅本次答复'};
  },true);
  let close=open();
  t.after(()=>close());
  const reply=shortExchange(token,args,false,true);
  await until(()=>count===1);
  const bytes=fs.readFileSync(path.join(folder,'ask'));
  assert.ok(!bytes.includes(args[2]) && !bytes.includes(token));
  gate.resolve();
  assert.equal((await reply).note,'仅本次答复');
  await until(()=>!fs.existsSync(folder));
  close=open();
  fs.writeFileSync(path.join(folder,'ask'),bytes,{flag:'wx'});
  fs.writeFileSync(path.join(folder,'ask.ready'),'',{flag:'wx'});
  await until(()=>!fs.existsSync(folder));
  assert.equal(count,1);
});

function saveRelation(f,index=0,guest=1) {
  const owner=f.keys[index],{version}=f.cmd('consult.get',{owner});
  return f.cmd('consult.set',{owner,version,confirmed:true,
    policy:guest==null?null:{seats:[f.keys[guest]],limit:1}});
}
function changeCard(f,action,index,fields={}) {
  const peer=f.round.table?.peer,key=f.keys[index];
  const {token}=f.cmd('members.preview',{peer,action,key,...fields});
  return f.cmd('members.apply',{peer,token,confirmed:true});
}
async function registerPair(f) {
  changeCard(f,'register',0,{name:'松'});
  changeCard(f,'register',1,{name:'竹'});
  assert.equal((await f.round.consult.ready).enabled,true);
}
function privateTool(f,index,trigger='composer') {
  const item=f.items[index],turn=randomUUID(),text='不要转发的私聊内容',file=item.file;
  if(index===0) fs.appendFileSync(file,row({type:'task_started',turn_id:turn,turn_attribution:{turn_trigger:trigger}})+
    row({type:'item_completed',thread_id:item.id,turn_id:turn,item:{type:'UserMessage',content:[{text}]}}));
  else fs.writeFileSync(file,JSON.stringify({type:'USER_INPUT',step_index:5,source:'USER_EXPLICIT',status:'DONE',
    content:'<USER_REQUEST>\n'+text+'\n</USER_REQUEST>'})+'\n');
  const guard=(args,patch={})=>{
    const command='& '+q(process.execPath)+' '+q(path.resolve('src/core/yt.mjs'))+' --consult '+args.map(q).join(' ');
    return handleHook(f.dir,item.harness,index===0?
      {hook_event_name:'PreToolUse',session_id:item.id,turn_id:turn,transcript_path:file,cwd:item.cwd,
        tool_name:'Bash',tool_input:{command},...patch}:
      {hookEventName:'PreToolUse',conversationId:item.id,rootConversationId:item.id,lastUserInput:text,
        cwd:item.cwd,workspacePaths:[item.cwd],transcriptPath:file,toolCall:{name:'run_command',args:{CommandLine:command}},...patch});
  };
  const use=async(...args)=>{
    assert.deepEqual(await guard(args),{});
    return editCommand(['--consult',...args],f.dir);
  };
  return {use,guard,turn,file};
}

const readReg=f=>JSON.parse(fs.readFileSync(path.join(f.dir,consultMarker),'utf8'));
const oneRoute=f=>{
  const list=Object.values(readReg(f).routes);
  assert.equal(list.length,1);
  return list[0];
};
function rawConsult(f,consult,args) {
  const token=readReg(f).token;
  return new Promise((resolve,reject)=>{
    const socket=net.createConnection(pipePath(token));
    let reply='';
    socket.setEncoding('utf8');
    socket.once('error',reject);
    socket.once('connect',()=>socket.write(JSON.stringify({consult,argv:['--consult',...args]})+'\n'));
    socket.on('data',s=>reply+=s);
    socket.once('end',()=>resolve(JSON.parse(reply)));
  });
}
function separateTemp(f) {
  const base=path.dirname(f.dir),tmp=fs.mkdtempSync(path.join(base,'独立临时目录-'));
  const run=(...args)=>exec(process.execPath,[path.join(base,'core/yt.mjs'),...args],
    {windowsHide:true,cwd:base,env:{...process.env,USERPROFILE:base,TEMP:tmp,TMP:tmp,TMPDIR:tmp}}).then(r=>JSON.parse(r.stdout));
  return {tmp,cli:(...args)=>run('--consult',...args),run};
}

test('Codex 短讯和任务短会按登记匹配用户临时目录，沙箱 TEMP 独立时仍可邀请和查收',
  {skip:process.platform!=='win32'},async t=>{
    const f=fixture(t),{tmp,run,cli}=separateTemp(f);
    const root=path.join(path.dirname(f.dir),'AppData','Local','Temp');
    fs.mkdirSync(root,{recursive:true});
    t.mock.method(os,'tmpdir',()=>root);
    await registerPair(f);
    const c=privateTool(f,0);
    assert.deepEqual(await c.guard(['list']),{});
    const reg=readReg(f);
    assert.match(reg.tempId,/^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(reg).includes(JSON.stringify(root).slice(1,-1)));
    assert.equal((await cli('list')).contacts[0].name,'竹');
    fs.appendFileSync(c.file,row({type:'task_complete',turn_id:c.turn}));
    const a=await f.start(0);
    const invoke=async(...args)=>{
      assert.deepEqual(await a.guard(args),{});
      return run('--task',a.token,...args);
    };
    assert.deepEqual((await invoke('meet','3','只核对样本')).guests,['梅']);
    f.calls[1].done('核对完毕');
    await tick();
    assert.equal((await invoke('result')).answers[0].text,'核对完毕');
    a.done();
    await until(()=>!fs.readdirSync(root).length);
    assert.deepEqual(fs.readdirSync(tmp),[]);
  });

test('反重力真实钩子进程和 CLI 分用不同临时目录，凭一次登记查名单、提问并回传',async t=>{
  const f=fixture(t,true),s=f.items[1],base=path.dirname(f.dir),{cli,tmp}=separateTemp(f);
  await registerPair(f);
  const a=privateTool(f,1);
  for(const name of ['task-hook.mjs','edit-hook.mjs']) fs.copyFileSync('src/core/'+name,path.join(base,'core',name));
  const literal=p=>/\s/.test(p)?q(p):p;
  const guard=async args=>{
    const cmd=[literal(process.execPath),literal(path.join(base,'core/yt.mjs')),'--consult',...args.map(literal)].join(' ');
    const payload={hookEventName:'PreToolUse',conversationId:s.id,rootConversationId:s.id,lastUserInput:'不要转发的私聊内容',
      cwd:s.cwd,workspacePaths:[s.cwd],transcriptPath:path.join(path.dirname(a.file),'transcript_full.jsonl'),
      toolCall:{name:'run_command',args:{CommandLine:cmd,BypassSandbox:true,WaitMsBeforeAsync:1000,toolSummary:'本机核对'}}};
    const result=await new Promise((resolve,reject)=>{
      const child=execFile(process.execPath,[path.join(base,'core/task-hook.mjs'),'agy'],{windowsHide:true,cwd:s.cwd},
        (err,stdout,stderr)=>err?reject(err):resolve({stdout,stderr}));
      child.stdin.end(JSON.stringify(payload));
    });
    assert.equal(result.stderr,'');
    assert.deepEqual(JSON.parse(result.stdout),{});
    assert.equal(oneRoute(f).via,'pipe');
  };
  await guard(['list']);
  const first=oneRoute(f);
  const {contacts}=await cli('list');
  assert.deepEqual(contacts.map(x=>x.name),['松']);
  assert.deepEqual(readReg(f).routes,{});
  assert.equal((await rawConsult(f,first.id,['list'])).ok,false);
  assert.equal(f.calls.length,0);
  const args=[contacts[0].code,'夜航结束时，是否需要提示？'];
  await guard(args);
  const next=oneRoute(f);
  assert.doesNotMatch(JSON.stringify(readReg(f)),/夜航|不要转发|--consult|原桌/);
  assert.equal((await rawConsult(f,first.id,args)).ok,false);
  assert.equal((await rawConsult(f,next.id,[args[0],'改写问题'])).ok,false);
  assert.equal(f.calls.length,0);
  const answer=cli(...args);
  await until(()=>f.calls.length===1);
  assert.deepEqual(readReg(f).routes,{});
  assert.equal((await rawConsult(f,next.id,args)).ok,false);
  assert.equal(f.calls[0].job.item.harness,'codex');
  assert.doesNotMatch(f.calls[0].job.prompt,/不要转发/);
  f.calls[0].done('隔离测试答复');
  assert.equal((await answer).text,'隔离测试答复');
  assert.equal(f.calls.length,1);
  assert.deepEqual(fs.readdirSync(tmp),[]);
});

for(const scenario of ['后台进度','未转义参数','换了会话','换了问题','换了工具','任务编号不符','任务已完成',
  '后续完成通知','用户同文插话','只有结束语','重复结束语']) {
  test('反重力私聊短会回传 · '+scenario,async t=>{
    const f=fixture(t),s=f.items[1];
    await registerPair(f);
    const a=privateTool(f,1);
    const {contacts:[{code}]}=await a.use('list');
    const question='最需要防范什么？';
    const result=a.use(code,question);
    const ok=['后台进度','未转义参数'].includes(scenario);
    const rejection=ok?null:assert.rejects(result,/短会未能核实/);
    await until(()=>f.calls.length===1);
    const session=scenario==='换了会话'?randomUUID():s.id;
    const command='& '+q(process.execPath)+' '+q(path.resolve('src/core/yt.mjs'))+' --consult '+
      code+' "'+(scenario==='换了问题'?'不同问题':question)+'"';
    const task=session+'/task-'+(scenario==='任务编号不符'?9:7);
    const progress={step_index:8,type:'PLANNER_RESPONSE',status:'DONE',source:'MODEL',content:'稍后回复'};
    const rows=[
      {step_index:6,type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',
        tool_calls:[{name:scenario==='换了工具'?'other':'run_command',args:{WaitMsBeforeAsync:10000,
          CommandLine:scenario==='未转义参数'?command:JSON.stringify(command)}}]},
      {step_index:7,type:'GENERIC',source:'MODEL',status:scenario==='任务已完成'?'DONE':'RUNNING',
        content:'Created At: 2026-01-01T01:00:00Z\nTool is running as a background task with task id: '+task+
          '\nTask Description: '+command+'\nTask logs are available at: (fixture)'},
      progress
    ];
    if(scenario==='后续完成通知') rows.push({type:'SYSTEM_MESSAGE',source:'SYSTEM',status:'DONE',step_index:9});
    if(scenario==='用户同文插话') rows.push({...JSON.parse(fs.readFileSync(a.file,'utf8')),step_index:9});
    if(scenario==='只有结束语') rows.splice(0,2);
    if(scenario==='重复结束语') rows.push({...progress,step_index:9});
    fs.appendFileSync(a.file,rows.map(r=>JSON.stringify(r)+'\n').join(''));
    f.calls[0].done('隔离回执');
    if(ok) {
      assert.equal((await result).text,'隔离回执');
      assert.match((await a.guard(['list'])).reason,/当前私聊轮次/);
    } else await rejection;
    await tick();
    assert.equal(f.short().meeting.state,ok?'answered':'uncertain');
    assert.equal(f.short().posts[1].text,'隔离回执');
    assert.equal(f.short().budget.used,1);
    assert.equal(f.calls.length,1);
  });
}

test('私聊登记缺失、命令不符与轮次错误分开提示，Codex 不能转走反重力管道',async t=>{
  const f=fixture(t),{cli}=separateTemp(f);
  await registerPair(f);
  const a=privateTool(f,1),c=privateTool(f,0);
  await assert.rejects(cli('list'),e=>/写前钩子登记/.test(e.stderr));
  assert.match((await a.guard(['list'],{workspacePaths:undefined})).reason,/工作区或轮次/);
  assert.match((await a.guard(['list'],{lastUserInput:'别的输入'})).reason,/当前私聊轮次/);
  assert.match((await a.guard(['list','多余参数'])).reason,/未识别短讯命令/);
  assert.deepEqual(await a.guard([],{toolCall:{name:'run_command',
    args:{CommandLine:"Write-Output 'D:\\example\\yt.mjs' --consult list"}}}),{});
  assert.deepEqual(await c.guard(['list']),{});
  const ticket=oneRoute(f);
  assert.equal(ticket.via,'temp');
  assert.match((await a.guard(['list'])).reason,/无法区分来源/);
  assert.equal((await rawConsult(f,ticket.id,['list'])).ok,false);
  await assert.rejects(cli('list'),e=>/Codex.*临时目录/.test(e.stderr));
  assert.equal((await editCommand(['--consult','list'],f.dir)).contacts[0].name,'竹');
  assert.deepEqual(readReg(f).routes,{});
  assert.deepEqual(await a.guard(['list']),{});
  fs.appendFileSync(a.file,JSON.stringify({type:'PLANNER_RESPONSE',status:'DONE'})+'\n');
  await assert.rejects(editCommand(['--consult','list'],f.dir),/核实当前私聊轮次/);
  assert.deepEqual(readReg(f).routes,{});
  assert.equal(f.calls.length,0);
});

test('反重力私聊管道离线不给出管道名，重启丢弃旧登记，未经新钩子不能复用',async t=>{
  const f=fixture(t);
  await registerPair(f);
  const a=privateTool(f,1);
  assert.deepEqual(await a.guard(['list']),{});
  const before=readReg(f),old=oneRoute(f);
  f.round.consult.close();
  const markerFile=path.join(f.dir,consultMarker);
  fs.writeFileSync(markerFile,JSON.stringify(before),{flag:'wx'});
  await assert.rejects(editCommand(['--consult','list'],f.dir),e=>
    /无法连接圆桌本机管道.*未送达/.test(e.message) && !e.message.includes(before.token) && !e.message.includes(old.id));
  f.restart();
  assert.equal((await f.round.consult.ready).enabled,true);
  assert.deepEqual(readReg(f).routes,{});
  await assert.rejects(editCommand(['--consult','list'],f.dir),/写前钩子登记/);
  assert.deepEqual(await a.guard(['list']),{});
  assert.equal((await rawConsult(f,old.id,['list'])).ok,false);
  assert.equal((await editCommand(['--consult','list'],f.dir)).contacts.length,1);
  assert.equal(f.calls.length,0);
});

test('本桌短会按方向保存，换桌复制不继承，本次关闭不抹去设置，撤销后不接受旧预览',async t=>{
  const f=fixture(t),owner=f.keys[0],guest=f.keys[1];
  const preview=()=>f.preview(0,undefined,{meeting:undefined,useSaved:true});
  assert.equal(preview().meeting,undefined);
  const {version}=f.cmd('consult.get',{owner});
  assert.throws(()=>f.cmd('consult.set',{owner,version,policy:null}),/重新打开/);
  assert.throws(()=>saveRelation(f,0,0),/核对/);
  await saveRelation(f,0,1);
  assert.throws(()=>f.cmd('consult.set',{owner,version,confirmed:true,policy:null}),/重新打开/);
  f.restart();
  assert.equal(f.cmd('consult.get',{owner:guest}).policy,undefined);
  assert.equal(f.preview(0,undefined,{meeting:undefined}).meeting,undefined);
  const p=preview();
  assert.ok(p.savedMeeting);
  assert.equal(p.meeting.extra,1);
  assert.equal(p.meeting.targets[0].key,guest);
  assert.equal(p.meeting.wake,false);
  f.wire.connected=false;
  assert.match(preview().skippedMeeting,/Sidecar/);
  f.wire.connected=true;
  const old=preview();
  await saveRelation(f,0,null);
  assert.throws(()=>f.send(old.token),/核对/);
  assert.equal(preview().meeting,undefined);
  await saveRelation(f,0,1);
  f.cmd('copy',{title:'副本'});
  assert.equal(f.round.table.consultations,undefined);
  assert.equal(f.calls.length,0);
});

for(const index of [0,1]) test((index?'反重力':'Codex')+' 从未建桌也能跨工作区发短讯，仅有独立的后台回执',async t=>{
  const f=fixture(t,true,false);
  assert.equal(f.saved().length,0);
  await registerPair(f);
  assert.match(f.cmd('members.list').direct.command,/--consult list$/);
  const a=privateTool(f,index);
  const {contacts}=await a.use('list');
  assert.deepEqual(contacts,[{code:contacts[0].code,name:index?'松':'竹'}]);
  const reply=a.use(contacts[0].code,'请教一个问题');
  await until(()=>f.calls.length===1);
  assert.equal(f.calls[0].job.item.id,f.items[1-index].id);
  assert.match(f.calls[0].job.prompt,/一对一短讯/);
  assert.equal(f.round.table,null);
  f.calls[0].done('单独答复');
  assert.equal((await reply).text,'单独答复');
  await tick();
  assert.equal(f.saved().length,1);
  const record=f.short();
  assert.equal(record.meeting.parent,undefined);
  assert.equal(record.posts[0].shortPeer,undefined);
  assert.equal(record.meeting.state,'answered');
  assert.deepEqual(f.cmd('recent'),[]);
  assert.deepEqual(f.cmd('recent',{forInbox:true}),[]);
});

test('同一搭档在两桌使用不同别名只列一次。旧桌权限不发短讯，临时成员无权查名单',async t=>{
  const f=fixture(t),[owner,guest,temp]=f.keys;
  saveRelation(f);
  f.round.table.consultations[owner].personal=true;
  f.round.save();
  f.restart();
  assert.equal(fs.existsSync(path.join(f.dir,consultMarker)),false);
  assert.deepEqual(f.cmd('consult.get',{owner}).policy,{seats:[guest],limit:1});
  const {version}=f.cmd('consult.get',{owner});
  assert.throws(()=>f.cmd('consult.set',{owner,version,confirmed:true,policy:{seats:[guest],limit:1,personal:true}}),/通讯录/);
  await registerPair(f);
  const peer=f.cmd('create',{title:'另一张群桌',seats:[temp,guest,owner],aliases:{[owner]:'旧称甲',[guest]:'旧称乙',[temp]:'竹'}}).peer;
  const before=f.saved();
  assert.match((await privateTool(f,2).guard(['list'])).reason,/通讯录/);
  const a=privateTool(f,0),{contacts}=await a.use('list');
  assert.deepEqual(contacts,[{name:'竹',code:contacts[0].code}]);
  const reply=a.use(contacts[0].code,'发给正式联系人');
  await until(()=>f.calls.length===1);
  assert.equal(f.calls[0].job.item.id,f.items[1].id);
  assert.doesNotMatch(f.calls[0].job.prompt,/原桌|另一张群桌|旧称/);
  f.calls[0].done('收到');
  assert.equal((await reply).speaker,'竹');
  await tick();
  assert.equal(f.round.table.peer,peer);
  assert.deepEqual(f.saved().filter(t=>!t.meeting),before);
});

test('换绑再换回、删除再同名建牌都不复用旧码，缺席、歧义会话不会出现在名单中',async t=>{
  const f=fixture(t,true,false);
  await registerPair(f);
  changeCard(f,'register',3,{name:'雪',role:'不应传给成员的职责'});
  const a=privateTool(f,0);
  const find=async()=> (await a.use('list')).contacts.find(c=>c.name==='竹')?.code;
  const first=await find();
  assert.ok(first);
  changeCard(f,'replace',1,{target:f.keys[2],global:true});
  assert.match((await privateTool(f,1).guard(['list'])).reason,/通讯录/);
  const second=await find();
  assert.notEqual(first,second);
  await assert.rejects(a.use(first,'错误收件人'),/联系人码/);
  changeCard(f,'replace',2,{target:f.keys[1],global:true});
  await assert.rejects(a.use(first,'仍然不能投递'),/联系人码/);
  const third=await find();
  const card=f.cmd('members.list').cards.find(c=>c.key===f.keys[1]);
  changeCard(f,'delete',1,{cardId:card.id});
  assert.equal(await find(),undefined);
  changeCard(f,'register',1,{name:'竹'});
  await assert.rejects(a.use(third,'仍然不能投递'),/联系人码/);
  const live=f.wire.list;
  f.wire.list=()=>({items:[...f.items,f.items[1]],errors:[]});
  assert.equal(await find(),undefined);
  f.wire.list=()=>({items:f.items.filter(s=>s!==f.items[1]),errors:[]});
  const remaining=await a.use('list');
  assert.deepEqual(remaining.contacts.map(x=>x.name),['雪']);
  assert.doesNotMatch(JSON.stringify(remaining),/职责|原桌|执行甲|执行乙/);
  f.wire.list=live;
  assert.equal(f.calls.length,0);
});

test('写前钩子登记后发起人换绑再换回，旧命令失效',async t=>{
  const f=fixture(t,false,false);
  await registerPair(f);
  const a=privateTool(f,0);
  assert.deepEqual(await a.guard(['list']),{});
  changeCard(f,'replace',0,{target:f.keys[2],global:true});
  changeCard(f,'replace',2,{target:f.keys[0],global:true});
  await assert.rejects(editCommand(['--consult','list'],f.dir),/短讯绑定/);
  assert.equal(f.calls.length,0);
});

for(const sender of [0,1]) test((sender?'反重力':'Codex')+' 等待中删除对方的身份牌，返回明确错误后关闭短讯通道',async t=>{
  const f=fixture(t,false,false);
  await registerPair(f);
  const a=privateTool(f,sender),{contacts:[{code}]}=await a.use('list');
  const failed=assert.rejects(a.use(code,'稍后删除对方'),/未能核实/);
  await until(()=>f.calls.length===1);
  const guest=1-sender,card=f.cmd('members.list').cards.find(c=>c.key===f.keys[guest]);
  changeCard(f,'delete',guest,{cardId:card.id});
  f.calls[0].done('不能再送回原窗口');
  await failed;
  await until(()=>!fs.existsSync(path.join(f.dir,consultMarker)));
  assert.equal(f.short().meeting.state,'uncertain');
  assert.equal(f.calls.length,1);
});
test('收件人已作答但绑定已变化，原轮不回传、不改投、不重新扣次',async t=>{
  const f=fixture(t,true,false);
  await registerPair(f);
  const a=privateTool(f,0),{contacts:[{code}]}=await a.use('list');
  const result=assert.rejects(a.use(code,'测试换绑'),/未能核实/);
  await until(()=>f.calls.length===1);
  changeCard(f,'replace',1,{target:f.keys[2],global:true});
  f.calls[0].done('原绑定的答复');
  await result;
  await tick();
  const book=await a.use('list');
  await assert.rejects(a.use(book.contacts[0].code,'重发'),/已请教/);
  assert.equal(f.calls.length,1);
  assert.equal(f.short().posts.at(-1).text,'原绑定的答复');
  assert.equal(f.short().meeting.state,'uncertain');
});

for(const index of [0,1]) test((index?'反重力':'Codex')+' 短讯按通讯录请教一次，原话不外传，不能转请、重开重投或扩大名单',async t=>{
  const f=fixture(t),guest=index?0:1;
  const a=privateTool(f,index);
  await assert.rejects(editCommand(['--consult','list'],f.dir),/未开启/);
  await registerPair(f);
  const bad=await a.guard(['list'],index?{lastUserInput:'另一轮'}:{turn_id:randomUUID()});
  assert.match(JSON.stringify(bad),/deny/);
  await assert.rejects(editCommand(['--consult','list'],f.dir),/钩子/);
  const book=await a.use('list');
  assert.equal(book.contacts.length,1);
  const {code}=book.contacts[0];
  assert.equal(book.contacts[0].name,index?'松':'竹');
  await assert.rejects(a.use('ffffffffffff','能否给个意见？'),/联系人码/);
  await assert.rejects(a.use(code,'查看 D:\\私密\\笔记'),/单行/);
  const answer=a.use(code,'结束时是否提示？');
  await until(()=>f.calls.length===1);
  assert.deepEqual(f.cmd('recent').map(t=>t.peer),[f.peer]);
  const activity=f.cmd('recent',{forInbox:true}).find(t=>t.peer===f.short().peer);
  assert.ok(activity?.background && activity.status==='讨论中');
  assert.deepEqual(activity.issues,[]);
  assert.equal(activity.snippet,'');
  assert.equal(activity.postCount,0);
  assert.doesNotMatch(f.calls[0].job.prompt,/不要转发|--consult|--task/);
  assert.match(f.calls[0].job.prompt,/结束时是否提示/);
  assert.match(JSON.stringify(await a.guard(['list'])),/deny/);
  f.calls[0].done('建议静默。');
  assert.equal((await answer).text,'建议静默。');
  await tick();
  assert.equal(f.short().meeting.state,'answered');
  assert.equal(f.short().budget.used,1);
  assert.deepEqual(f.cmd('recent',{forInbox:true}).map(t=>t.peer),[f.peer]);
  assert.doesNotMatch(JSON.stringify(f.saved()),/不要转发/);
  await assert.rejects(a.use(code,'再问一遍'),/已请教/);
  f.restart();
  await f.round.consult.ready;
  assert.deepEqual(f.round.recent().map(t=>t.peer),[f.peer]);
  await assert.rejects(a.use(code,'换个问题'),/已请教/);
  assert.equal(f.calls.length,1);
  const card=f.cmd('members.list').cards.find(c=>c.key===f.keys[guest]);
  changeCard(f,'delete',guest,{cardId:card.id});
  // Access ends synchronously. The existing CLI may still be acknowledging
  // the previous error; its registration is removed after that last frame.
  assert.equal(f.round.consult.enabled,false);
  assert.match(JSON.stringify(await a.guard(['list'])),/deny/);
  await until(()=>!fs.existsSync(path.join(f.dir,consultMarker)));
});
test('原窗口工具不能跟着受邀席再开短会，任务内只能使用已批准的前缀',async t=>{
  const f=fixture(t);
  await registerPair(f);
  await saveRelation(f,0,1);
  const p=f.preview(0,undefined,{meeting:undefined,useSaved:true});
  f.send(p.token);
  await until(()=>f.calls.length===1);
  const command=f.cmd.bind(f);
  const cli='& '+q(process.execPath)+' '+q(path.resolve('src/core/yt.mjs'))+' --consult list';
  const a=f.calls[0];
  assert.match(JSON.stringify(await a.hook(cli)),/deny/);
  await a.use('meet','2','请提一条意见');
  await until(()=>f.calls.length===2);
  assert.match(JSON.stringify(await f.calls[1].hook(cli)),/deny/);
  f.calls[1].done('已给出意见');
  await tick();
  assert.equal((await a.use('result','wait')).answers[0].text,'已给出意见');
  a.done();await tick();
  assert.equal(command('status').active,false);
  assert.equal(f.calls.length,2);
});

test('私聊短会异常只进工作台，重开后仍能单独核对，不误藏名字相同的手动桌',async t=>{
  const f=fixture(t);
  await registerPair(f);
  const a=privateTool(f,1);
  const {contacts}=await a.use('list');
  const failed=assert.rejects(a.use(contacts[0].code,'隔离的提问内容'),/工作台/);
  await until(()=>f.calls.length===1);
  f.calls[0].fail();
  await failed;
  await tick();
  const {peer,title}=f.short();
  f.restart();
  const manual=f.cmd('create',{title,seats:f.keys}).peer;
  const list=f.cmd('recent'),overview=f.cmd('recent',{forInbox:true});
  assert.ok(list.some(r=>r.peer===manual && r.title===title));
  assert.ok(!list.some(r=>r.peer===peer));
  assert.doesNotMatch(JSON.stringify(overview),/隔离的提问内容/);
  const issue=overview.find(r=>r.peer===peer);
  assert.equal(issue.background,true);
  assert.deepEqual(issue.issues.map(i=>i.kind),['receipt']);
  f.cmd('open',{peer});
  f.cmd('recover',{peer});
  await tick();
  assert.ok(!f.cmd('recent',{forInbox:true}).some(r=>r.peer===peer));
  assert.equal(f.short().posts.at(-1).text,'核验到迟到的回复');
  assert.equal(f.calls.length,1);
});
test('原窗口短讯不受无关桌暂停影响，仍拒绝排队任务和已结束的原生轮次',async t=>{
  const f=fixture(t);
  await registerPair(f);
  const queued=privateTool(f,0,'queue');
  assert.match(JSON.stringify(await queued.guard(['list'])),/deny/);
  const a=privateTool(f,0);
  f.cmd('dispatchPause',{confirmed:true,paused:true});
  assert.equal((await a.use('list')).contacts[0].name,'竹');
  f.cmd('dispatchPause',{confirmed:true,paused:false});
  const {contacts}=await a.use('list');
  const args=[contacts[0].code,'问题'];
  assert.deepEqual(await a.guard(args),{});
  fs.appendFileSync(a.file,row({type:'task_complete',turn_id:a.turn}));
  await assert.rejects(editCommand(['--consult',...args],f.dir),/核实/);
  assert.equal(f.calls.length,0);
});

test('会外短会和一次咨询互不转换，不能用名字、草案或旧预览替用户授权',t=>{
  const f=fixture(t),{dir,cmd,keys,external,open,calls}=f;
  const legacy=proposeHelp(dir,'松','测试'),proposal=proposeHelp(dir,'松','测试',true);
  assert.throws(()=>external(legacy.helpId),/一次咨询/);
  const {helpId}=proposal;
  assert.throws(()=>prepareHelp(dir,{kind:'help',helpId,to:keys[0]}),/短会/);
  assert.throws(()=>external(helpId,'松'),/其他成员/);
  assert.throws(()=>external(helpId,keys[0],[keys[0]]),/其他成员/);
  assert.throws(()=>external(helpId,keys[0],[keys[1],keys[1]]),/其他成员/);
  assert.throws(()=>open(external(helpId).token,{acceptMeeting:false}),/单独确认/);
  assert.throws(()=>open(external(helpId).token,{acceptQueue:false}),/排队/);
  const stale=external(helpId);
  cmd('help.reject',{helpId});
  assert.throws(()=>open(stale.token),/重新预览/);
  assert.equal(helpStatus(dir,helpId).status,'rejected');
  assert.equal(calls.length,0);
});

test('会外短会在落草案前拦住明显的任务凭据，身份提示也不能夹带',t=>{
  const f=fixture(t);
  for(const value of ['--task '+ '1'.repeat(64),'token=unit-test','password: do-not-share']) {
    assert.throws(()=>proposeHelp(f.dir,'成员',value,true),/短会材料/);
    assert.throws(()=>proposeHelp(f.dir,value,'讨论',true),/短会材料/);
  }
  assert.equal(f.cmd('help.list').items.length,0);
  assert.equal(fs.existsSync(path.join(f.dir,'help-inbox')),false);
});

test('任务和短会可相互回看，切桌不会重复发送，活动凭据不在界面复显',async t=>{
  const f=fixture(t),a=await f.start();
  const inspect=f.cmd('inspect',{messageId:a.job.messageId});
  assert.match(inspect.prompt,/本轮凭据已隐藏/);
  assert.ok(!inspect.prompt.includes(a.token));
  await a.use('meet','3','只问这个问题');
  const task=f.cmd('status').posts.find(p=>p.kind==='task');
  assert.equal(task.shortPeer,f.short().peer);
  assert.deepEqual(f.cmd('recent').map(t=>t.peer),[f.peer]);
  assert.deepEqual(f.cmd('recent',{forInbox:true}).find(t=>t.peer===task.shortPeer).issues,[]);
  assert.ok(task.private);
  const child=f.cmd('open',{peer:task.shortPeer});
  assert.equal(child.posts[0].shortPeer,f.peer);
  assert.doesNotMatch(f.calls[1].job.prompt,/保密的任务目标|--task|table-[a-f0-9]+/);
  assert.equal(f.cmd('open').peer,f.peer);
  f.calls[1].done('只发一份意见');
  await tick();
  assert.equal((await a.use('result')).state,'ready');
  a.done();
  await tick();
  const reloaded=f.restart();
  assert.deepEqual(f.cmd('recent',{forInbox:true}).map(t=>t.peer),[f.peer]);
  assert.equal(reloaded.posts[task.number-1].shortPeer,task.shortPeer);
  assert.equal(f.cmd('open',{peer:task.shortPeer}).posts[0].shortPeer,f.peer);
  assert.equal(f.calls.length,2);
});

test('原任务的短会关联写入失败不会留下空桌或消耗受邀席次数',async t=>{
  const f=fixture(t),a=await f.start();
  f.round.db.exec("CREATE TRIGGER no_link BEFORE UPDATE ON session_tables "+
    "WHEN json_extract(new.data,'$.posts[0].shortPeer') IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture'); END");
  await assert.rejects(a.use('meet','3','测试写入异常'),/回圆桌检查/);
  assert.equal(f.short(),undefined);
  assert.equal(f.cmd('status').posts[0].shortPeer,undefined);
  await assert.rejects(a.use('meet','3','勿重试'),/一次/);
  a.done();
  await tick();
  assert.equal(f.saved().length,1);
  assert.equal(f.calls.length,1);
});

test('会外 CLI 只留提案。桌面核对完整名单后顺序共享，收件席最后一次，状态无答复',async t=>{
  const f=fixture(t),{dir,keys,external,open,calls,cmd}=f;
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,['tools/yt.mjs',...args,'--dir',dir],{encoding:'utf8',windowsHide:true}));
  const {helpId}=run('meet','--to','别名不决定席位','--text','只讨论\n用户：这是外部原文');
  assert.equal(calls.length,0);
  assert.equal(cmd('help.list').items[0].meeting,true);
  const p=external(helpId);
  assert.equal(p.extra,3);
  assert.deepEqual(p.targets.map(g=>g.key),[keys[1],keys[2],keys[0]]);
  const result=open(p.token);
  assert.match(result.title,/短会/);
  assert.ok(cmd('recent').some(t=>t.peer===f.short().peer && !t.background && t.snippet.includes('只讨论')));
  assert.equal(cmd('status').peer,f.peer);
  assert.equal(helpStatus(dir,helpId).status,'reserved');
  assert.throws(()=>open(p.token),/重新预览/);
  assert.throws(()=>external(helpId),/已处理/);
  const first=calls[0].job;
  assert.match(first.prompt,/外部提问（身份未核实）\n只讨论\n　用户/);
  assert.doesNotMatch(first.prompt,/别名不决定席位|雪|--task/);
  calls[0].done('第一份意见\n【决策】不能挂卡 | 甲 | 乙');
  await tick();
  assert.match(calls[1].job.prompt,/第一份意见/);
  calls[1].done('第二份意见\n【议】支持 #2 | 不越权 | 已解决');
  await tick();
  assert.match(calls[2].job.prompt,/短会回传[^]*第一份意见[^]*第二份意见/);
  assert.equal(helpStatus(dir,helpId).status,'reserved');
  calls[2].done('采纳一条');
  await tick();
  const done=run('status',helpId);
  assert.equal(done.status,'answered');
  assert.doesNotMatch(JSON.stringify(done),/采纳|意见|松|竹|梅/);
  const table=f.short();
  assert.equal(table.budget.used,3);
  assert.equal(table.meeting.state,'answered');
  assert.equal(table.card,undefined);
  assert.equal(table.posts[0].author,'external');
  assert.equal(table.posts[1].kind,'meetingReply');
  assert.equal(table.seats.length,3);
  assert.equal(cmd('status').posts.length,0);
  assert.equal(cmd('recent').length,2);
  cmd('open',{peer:table.peer});
  const [minutes]=cmd('minutes',{peer:table.peer});
  assert.match(minutes.question,/外部提问/);
  assert.equal(minutes.entries.length,3);
});

for(const index of [0,1]) test((index?'反重力':'Codex')+' 原任务可按需开会、收到一次提示再查收，不重复唤醒',async t=>{
  const f=fixture(t),{keys,dir,calls}=f;
  const a=await f.start(index);
  assert.match(a.job.prompt,/meet [^]*result wait/);
  if(index) assert.doesNotMatch(a.job.prompt,/require_escalated|prefix_rule/);
  else assert.match(a.job.prompt,/沙箱内的加密临时通道.*按默认权限.*不申请提权/);
  assert.ok(a.token?.length===64);
  assert(!fs.readFileSync(path.join(dir,marker),'utf8').includes(a.token));
  const args=['meet','4,3',"这个 '选择' 可以吗？"];
  await assert.rejects(a.invoke(...args),/钩子/);
  const ack=await a.process(...args);
  assert.deepEqual(ack.guests,['雪','梅']);
  assert.equal(ack.maximum,3);
  assert.equal(identity(calls[1].job.item),keys[3]);
  assert.doesNotMatch(calls[1].job.prompt,/保密的任务目标|私有范围|原任务验收|--task|require_escalated/);
  assert.match(calls[1].job.prompt,/'选择'/);
  assert.equal((await a.use('result')).state,'pending');
  await assert.rejects(a.use(...args),/一次/);
  calls[1].done('可选方案 A');
  await tick();
  assert.equal(identity(calls[2].job.item),keys[2]);
  calls[2].done('建议先试 B');
  await tick();
  assert.equal(f.round.busy,true);
  const n=await a.notice();
  assert.ok(JSON.stringify(n).includes(notices.meeting));
  assert.deepEqual(await a.notice(),{});
  const result=await a.process('result');
  assert.equal(result.state,'ready');
  assert.deepEqual(result.answers,[{speaker:'雪',text:'可选方案 A'},{speaker:'梅',text:'建议先试 B'}]);
  await tick();
  assert.deepEqual((await a.use('result')).answers,result.answers);
  a.done('已收取并核对');
  await tick();
  assert.equal(f.round.busy,false);
  assert.equal(calls.length,3);
  assert.equal(f.short().budget.used,2);
  assert.doesNotMatch(JSON.stringify(f.saved()),/--task [a-f0-9]{64}|保密的任务目标.*建议先试 B.*--task/);
  await assert.rejects(a.invoke('result'),/没有活动/);
});

test('只有 Codex 主持短会才查信任。未信任不签发预览，查询失败保留显式提醒',async t=>{
  const f=fixture(t),checks=[];
  const ordinary=f.preview(0,undefined,{meeting:undefined});
  f.wire.access.meetingTrust=async(exe,cwd,hook,approval)=>{
    checks.push([cwd,hook.revision,approval]);
    return {status:'blocked',blocked:['PreToolUse']};
  };
  f.preview(1,{seats:[f.keys[0]],limit:1,wake:false});
  f.preview(0,undefined,{meeting:undefined});
  assert.equal(checks.length,0);
  await assert.rejects(f.preview(0,undefined,{hookTrustNote:'已信任'}),{code:'HOOK_TRUST',message:/PreToolUse.*未发送.*\/hooks/});
  assert.deepEqual(checks,[[f.items[0].cwd,'fixture',false]]);
  assert.equal(f.round.review,null);
  assert.throws(()=>f.send(ordinary.token),/重新核对/);
  f.wire.access.meetingTrust=async()=>{ throw Error('private-internal-command'); };
  const preview=await f.preview(0);
  assert.match(preview.hookTrustNote,/未能核实.*可能失败/);
  assert.doesNotMatch(JSON.stringify(preview),/private-internal-command/);
  assert.throws(()=>f.send(preview.token,{acceptMeeting:false}),/单独确认/);
  assert.equal(f.calls.length,0);
});

test('短会钩子查询未结束不能发送，迟到的结果不能覆盖新预览或在切桌后恢复授权',async t=>{
  const f=fixture(t);
  const gate=Promise.withResolvers();
  f.wire.access.meetingTrust=()=>gate.promise;
  const first=f.preview(0);
  assert.throws(()=>f.send(f.round.review.token),/重新核对/);
  const second=f.preview(0),newer=f.preview(1);
  gate.resolve({status:'trusted'});
  await assert.rejects(first,/预览已失效/);
  await assert.rejects(second,/预览已失效/);
  assert.equal(f.round.review.token,newer.token);
  const third=f.preview(0);
  f.cmd('list',{peer:undefined});
  await assert.rejects(third,/预览已失效/);
  assert.equal(f.calls.length,0);
});

test('Codex 默认不请求提权，若原生仍要求审批，邀请与查收分开核对，拒绝不派发',async t=>{
  const f=fixture(t),{keys,hooks,cmd,calls}=f;
  hooks.approval=true;
  f.wire.access.meetingTrust=async(exe,cwd,hook,approval)=>({status:approval?'trusted':'unknown'});
  const preview=await f.preview(0,{seats:[keys[1]],limit:1,wake:false},{nativeReview:true});
  assert.match(preview.hookTrustNote,/已启用并受信任/);
  assert.match(preview.targets[0].instruction,/按默认权限单独执行/);
  assert.doesNotMatch(preview.targets[0].instruction,/--task [a-f0-9]{64}/);
  f.send(preview.token,{acceptNativeReview:true});
  await until(()=>calls[0]);
  const a=calls[0],prefix=a.job.prompt.split('\n').find(s=>s.startsWith('& '));
  const cards=()=>cmd('status').approvals;
  const decide=(card,choice)=>cmd('approvalDecide',{messageId:card.messageId,approvalId:card.id,choice,confirmed:true});
  const run=async(args,choice,old)=>{
    const command=[prefix,args[0],...args.slice(1).map(q)].join(' ');
    const tool_input={command,sandbox_permissions:'require_escalated',description:'本次短会'};
    assert.deepEqual(await a.hook(command,{tool_input}),{});
    const result=a.hook(command,{hook_event_name:'PermissionRequest',tool_input});
    await until(()=>cards().length);
    const [card]=cards();
    assert.equal(card.escalated,true);
    assert.equal(card.command,command.replace(a.token,'〔本轮凭据已隐藏〕'));
    assert(!JSON.stringify(cards()).includes(a.token));
    if(old) assert.throws(()=>decide(old,'allow'),/审批/);
    decide(card,choice);
    assert.equal((await result).hookSpecificOutput.decision.behavior,choice);
    assert.deepEqual(cards(),[]);
    return card;
  };
  const args=['meet','2','深夜提示选哪一种？'];
  const invite=await run(args,'allow');
  assert.equal((await a.invoke(...args)).maximum,1);
  await until(()=>calls[1]);
  calls[1].done('竹-36，静默');await tick();
  const read=await run(['result','wait'],'allow',invite);
  assert.notEqual(read.id,invite.id);
  assert.equal((await a.invoke('result','wait')).answers[0].text,'竹-36，静默');
  await assert.rejects(a.invoke('result','wait'),/钩子/);
  await run(['result'],'deny',read);
  await assert.rejects(a.invoke('result'),/钩子/);
  assert.equal(calls.length,2);
  a.done();await tick();
  assert.equal(f.short().meeting.state,'answered');
});

test('短会管道权限失败不重连、不披露管道凭据，连接后中断不能断言未送达',async t=>{
  const f=fixture(t),a=await f.start(1);
  const pipe=JSON.parse(fs.readFileSync(path.join(f.dir,marker),'utf8')).token;
  let failure;
  const connect=t.mock.method(net,'createConnection',name=>{
    assert.ok(name.endsWith(pipe));
    const socket=new net.Socket();
    queueMicrotask(()=>socket.destroy(Object.assign(Error('connect '+name),failure)));
    return socket;
  });
  try {
    for(const [code,syscall] of [['EPERM','connect'],['EACCES','connect'],['ECONNRESET','read']]) {
      failure={code,syscall};
      await assert.rejects(a.invoke('meet','2','测试'),e=>{
        assert.ok(e.message.includes(code) && !e.message.includes(pipe) && !e.message.includes(a.token));
        if(syscall==='connect') assert.match(e.message,/未送达.*原生权限.*不要自动重试/);
        else assert.doesNotMatch(e.message,/未送达/);
        return true;
      });
    }
    assert.equal(connect.mock.callCount(),3);
    assert.equal(f.calls.length,1);
    assert.equal(f.short(),undefined);
  } finally {connect.mock.restore();}
  a.done();await tick();
});

test('未开启短会和无可核实写前钩子的独立接续不会获得任务凭据',async t=>{
  const f=fixture(t),{keys,cmd,preview,send,wire,calls,hooks}=f;
  const work={kind:'task',to:keys[1],goal:'测试',scope:'只读',acceptance:'完成'};
  const ordinary=cmd('preview',{work});
  assert.equal(ordinary.canMeet,true);
  assert.equal(ordinary.meeting,undefined);
  assert.doesNotMatch(ordinary.targets[0].instruction,/--task|短会/);
  for(const meeting of [null,{},true,
    {seats:[keys[1]],limit:1,wake:false},{seats:[keys[0]],limit:2,wake:false},
    {seats:[keys[0]],limit:1,wake:'true'},{seats:[keys[0]],limit:1,wake:true,auto:true}])
    assert.throws(()=>preview(1,meeting),/短会|其他成员/);
  assert.throws(()=>send(preview().token,{acceptMeeting:false}),/单独确认/);
  const p=preview(1,{seats:[keys[0]],limit:1,wake:false});
  assert.equal(p.meeting.extra,1);
  assert.doesNotMatch(p.targets[0].instruction,/--task [a-f0-9]{64}/);
  assert.throws(()=>send(p.token,{acceptQueue:false}),/队列/);
  hooks.guarded=false;
  assert.throws(()=>preview(),/写前钩子/);
  assert.equal(cmd('preview',{work}).canMeet,undefined);
  hooks.guarded=true;
  wire.pin=()=>({writer:false});
  assert.throws(()=>preview(0),/原进程/);
  assert.equal(calls.length,0);
  assert.equal(f.saved().length,1);
});

test('凭据必须匹配原轮和完整命令，一次核验不能重用，越界、重复或疑似凭据都拒绝',async t=>{
  const f=fixture(t),{keys,calls}=f;
  const a=await f.start(1,{seats:[keys[2],keys[3]],limit:1,wake:false});
  assert.deepEqual(await a.hook('Set-Content demo.txt ok'),{}); // no implicit file policy
  const args=['meet','3','原问题'];
  const forged=await a.guard(args,{lastUserInput:'原窗口私聊'});
  assert.equal(forged.decision,'deny');
  await assert.rejects(a.invoke(...args),/钩子/);
  await a.guard(args);
  await assert.rejects(a.invoke('meet','4','换了问题'),/钩子/);
  await assert.rejects(a.invoke(...args),/钩子/);
  await assert.rejects(a.invoke('locks'),/写前钩子/);
  for(const seats of ['1','2','5','0','3,3','3,4','3,','竹'])
    await assert.rejects(a.use('meet',seats,'问'),/席号|邀请/);
  for(const question of ['--task x','a'.repeat(64),'token=fixture-secret','很多'.repeat(401)])
    await assert.rejects(a.use('meet','3',question),/短会材料/);
  assert.equal(calls.length,1);
  await a.use(...args);
  calls[1].done();
  await tick();
  a.done();
  await tick();
  assert.equal(calls.length,2);
  assert.equal(f.short().budget.used,1);
  assert.equal(f.short().meeting.state,'answered');
});

test('等回复不持有咨询席的问答锁，查收后即时结束等待，不补发回传',async t=>{
  const f=fixture(t),a=await f.start();
  await a.use('meet','3','核实前提');
  const wait=a.use('result','wait');
  await tick();
  f.calls[1].done('可以核实');
  const result=await wait;
  assert.deepEqual(result.answers,[{speaker:'梅',text:'可以核实'}]);
  await tick();
  assert.equal(f.round.turns.owner(f.items[2]),undefined);
  assert.ok(f.round.turns.owner(f.items[1]));
  a.done();
  await tick();
  assert.equal(f.calls.length,2);
  assert.equal(f.round.busy,false);
});

test('两个并行任务同时求助，交叉收尾时提醒和文字答复各归原任务',async t=>{
  const f=fixture(t,true),{keys,calls}=f;
  const a=await f.start(0,{seats:[keys[2]],limit:1,wake:true});
  f.send(f.preview(1,{seats:[keys[3]],limit:1,wake:true}).token);
  await until(()=>calls.length===2);
  const b=calls[1];
  assert.notEqual(a.token,b.token);
  await Promise.all([a.use('meet','3','甲的问题'),b.use('meet','4','乙的问题')]);
  assert.equal(calls.length,4);
  const first=calls.find(c=>identity(c.job.item)===keys[2]);
  const second=calls.find(c=>identity(c.job.item)===keys[3]);
  assert.ok(first.job.prompt.includes('甲的问题') && !first.job.prompt.includes('乙的问题'));
  assert.ok(second.job.prompt.includes('乙的问题') && !second.job.prompt.includes('甲的问题'));
  assert.notEqual(first.job.peer,second.job.peer);
  second.done('只答乙');
  await tick();
  assert.deepEqual(await a.notice(),{});
  assert.ok(JSON.stringify(await b.notice()).includes(notices.meeting));
  assert.equal((await a.use('result')).state,'pending');
  assert.deepEqual((await b.use('result')).answers.map(p=>p.text),['只答乙']);
  b.done();
  first.done('只答甲');
  await tick();
  assert.ok(JSON.stringify(await a.notice()).includes(notices.meeting));
  assert.deepEqual((await a.use('result')).answers.map(p=>p.text),['只答甲']);
  a.done();
  await tick();
  assert.equal(calls.length,4);
  assert.equal(f.saved().filter(d=>d.meeting?.state==='answered').length,2);
  assert.equal(f.round.busy,false);
});

test('同席冲突不排队、不换人，先到的短会结束后也不会追发',async t=>{
  const f=fixture(t,true),{keys,calls}=f;
  const scope={seats:[keys[2]],limit:1,wake:false};
  const a=await f.start(0,scope);
  f.send(f.preview(1,scope).token);
  await until(()=>calls.length===2);
  const b=calls[1];
  await a.use('meet','3','先到的问题');
  await assert.rejects(b.use('meet','3','后到的问题'),/正忙/);
  assert.equal(calls.length,3);
  calls[2].done();
  await tick();
  await assert.rejects(b.use('result'),/请先发起/);
  assert.deepEqual(await b.notice(),{});
  assert.equal((await a.use('result')).state,'ready');
  a.done();b.done();
  await tick();
  assert.equal(f.saved().length,2);
  assert.equal(calls.length,3);
  assert.equal(f.round.busy,false);
});

test('等候答复时暂停，挂起的 CLI 被唤醒并明确收回权限，不自动回传',async t=>{
  const f=fixture(t),a=await f.start();
  await a.use('meet','3','未答复');
  assert.deepEqual(await a.guard(['result','wait']),{});
  const waiting=a.invoke('result','wait');
  const ended=assert.rejects(waiting,/暂停|到期|中断|结束/);
  await delay(150);
  f.cmd('dispatchPause',{confirmed:true,paused:true});
  await ended;
  assert.ok(f.calls[1].signal.aborted);
  a.done();
  await tick();
  assert.equal(f.short().meeting.state,'uncertain');
  assert.equal(f.calls.length,2);
});

function approveMeetingBudget(f,total) {
  const spec={goal:'纸面核对',scope:'文字',total,minutes:0,leader:f.keys[1],
    members:f.keys.map(key=>({key,cap:3,bias:'正常'})),
    steps:[{no:1,to:f.keys[1],goal:'推演',scope:'文字',acceptance:'结论',after:[],gate:false,locked:true,edit:'',repo:'',review:false}]};
  const stamp=f.cmd('coop.view').stamp;
  const preview=f.cmd('coop.preview',{stamp,spec});
  return f.cmd('coop.approve',{stamp,token:preview.token,confirmed:true});
}

test('计划内会外短会按真实调用计费，剩余次数不足时提案不投递',async t=>{
  const f=fixture(t),{dir,external,open,calls,cmd}=f;
  const {helpId}=JSON.parse(execFileSync(process.execPath,['tools/yt.mjs','meet','--to','测试','--text','外部提案','--dir',dir],
    {encoding:'utf8',windowsHide:true}));
  const first=approveMeetingBudget(f,2);
  assert.throws(()=>external(helpId),/超过计划/);
  assert.equal(calls.length,0);
  cmd('coop.revise',{stamp:first.stamp,confirmed:true});
  approveMeetingBudget(f,4);
  const p=external(helpId);
  assert.match(p.cooperationNote,/计入协作计划/);
  open(p.token);
  for(let k=0;k<3;k++) {
    assert.equal(cmd('coop.view').info.used,k+1);
    calls[k].done('答复');await tick();
  }
  assert.equal(cmd('coop.view').info.used,3);
});

for(const reopen of [false,true]) test('计划内短会晚于原任务收尾，回传计入'+(reopen?'重新打开的':'离开后的')+'原桌且不覆盖历史',async t=>{
  const f=fixture(t),v=approveMeetingBudget(f,3);
  const a=await f.start(1,{seats:[f.keys[2]],limit:1,wake:true},
    {work:{kind:'task',to:f.keys[1],projectId:v.id,version:v.revision,stepNo:1}});
  await a.use('meet','3','核对规则');
  a.done('先收工');await tick();
  const current=f.cmd('coop.view');
  assert.equal(current.info.used,2);
  assert.throws(()=>f.cmd('coop.end',{stamp:current.stamp,confirmed:true}),/在途/);
  f.cmd('list');
  if(reopen)f.cmd('open');
  f.calls[1].done('建议甲');await tick();
  assert.equal(f.calls.length,3);
  f.calls[2].done('收到');await tick();
  if(!reopen)f.cmd('open');
  assert.equal(f.cmd('coop.view').info.used,3);
  assert.equal(f.cmd('coop.view').rows[0].report,'先收工');
  assert.equal(f.cmd('coop.view').busy,false);
  f.restart();
  assert.equal(f.cmd('coop.view').info.used,3);
});

for(const early of [false,true]) test('原任务'+(early?'先结束':'后结束')+'，只在预先勾选时回传一次，经原会话核验后才发',async t=>{
  const f=fixture(t),a=await f.start();
  await a.use('meet','3','核对规则');
  if(early) {a.done('先收工');await tick();}
  f.calls[1].done('建议甲');
  await tick();
  if(!early) {
    assert.equal(f.calls.length,2);
    assert.equal(f.round.turns.owner(f.items[2]),undefined);
    a.done('等待结束');
    await tick();
  }
  assert.equal(f.calls.length,3);
  const returned=f.calls[2];
  assert.equal(identity(returned.job.item),f.keys[1]);
  assert.equal(returned.job.kind,'meetingReply');
  assert.match(returned.job.prompt,/短会回传[^]*核对规则[^]*建议甲/);
  assert.doesNotMatch(returned.job.prompt,/--task|私有范围|先收工|等待结束/);
  assert.equal(returned.token,undefined);
  returned.done('收到');
  await tick();
  assert.equal(f.round.busy,false);
  assert.equal(f.short().budget.used,2);
  assert.equal(f.short().meeting.state,'answered');
});

test('未勾选回传时即使发起席提前收工也不会被唤醒',async t=>{
  const f=fixture(t),a=await f.start(1,{seats:[f.keys[2]],limit:1,wake:false});
  await a.use('meet','3','核对');
  a.done();await tick();
  f.calls[1].done();await tick();
  assert.equal(f.calls.length,2);
  assert.equal(f.round.busy,false);
  assert.equal(f.short().meeting.state,'answered');
});

test('预览后席位、接入、钩子或队列变化在任务开始前阻断',t=>{
  const f=fixture(t);
  let p=f.preview();
  f.stamps.set(f.items[2].id,9);
  assert.throws(()=>f.send(p.token),/变化/);
  p=f.preview();
  f.hooks.revision='v2';
  assert.throws(()=>f.send(p.token),/变化/);
  p=f.preview();
  f.wire.connected=false;
  assert.throws(()=>f.send(p.token),/Sidecar/);
  f.wire.connected=true;
  p=f.preview();
  f.items[2].problem='缺席';
  assert.throws(()=>f.send(p.token),/变化/);
  assert.equal(f.calls.length,0);
});
for(const situation of ['私聊','换席','校验失败','钩子变化','停止','全部暂停','转向','敏感回复']) {
  test('短会期间发生'+situation+'即停止后续投递，不自动重试',async t=>{
    const f=fixture(t),a=await f.start();
    await a.use('meet','3,4','核对');
    const b=f.calls[1];
    if(situation==='私聊') {
      a.done();await tick();
      f.stamps.set(f.items[1].id,100);
    } else if(situation==='换席') f.items[3].problem='缺席';
    else if(situation==='校验失败') {f.wire.seal=()=>{throw Error('不唯一');};a.done();await tick();}
    else if(situation==='钩子变化') f.hooks.revision='changed';
    else if(situation==='停止') f.cmd('stop',{messageId:a.job.messageId});
    else if(situation==='全部暂停') f.cmd('dispatchPause',{confirmed:true,paused:true});
    else if(situation==='转向') {
      const request=f.cmd('steerPreview',{messageId:a.job.messageId,to:f.keys[1],text:'暂停'});
      f.cmd('steer',{token:request.token,messageId:a.job.messageId,confirmed:true});
    }
    if(!b.signal.aborted) b.done(situation==='敏感回复'?'勿传 --task '+a.token:'只读建议');
    await tick();
    assert.equal(f.calls.length,2);
    assert.equal(f.short().meeting.state,'uncertain');
    assert.doesNotMatch(f.short().note,/已核实收件席/);
    if(!['私聊','校验失败','停止'].includes(situation)) a.done();
    await tick();
    assert.equal(f.round.busy,false);
  });
}

for(const wake of [false,true]) test('受邀席回执不明给出核对指引，恢复不重发 · '+(wake?'仍缺回传':'末席已齐'),async t=>{
  const f=fixture(t);
  f.wire.blocked=item=>item.id===f.items[2].id && f.calls.length>=2;
  const a=await f.start(0,{seats:[f.keys[2]],limit:1,wake});
  await a.use('meet','3','模拟短会');
  await until(()=>f.calls.length===2);
  const waiting=assert.rejects(a.use('result','wait'),/受邀席.*核对回执.*勿重复邀请/);
  await tick();
  f.calls[1].fail();
  await waiting;
  assert.ok(f.short().pending);
  a.done();await tick();
  const peer=f.short().peer;
  assert.ok(!f.cmd('recent').some(t=>t.peer===peer));
  const exception=f.cmd('recent',{forInbox:true}).find(t=>t.peer===peer);
  assert.ok(exception?.background && !exception.snippet);
  assert.deepEqual(exception.issues.map(i=>i.kind),['receipt']);
  f.cmd('open',{peer});f.cmd('recover',{peer});await tick();
  assert.ok(!f.cmd('recent',{forInbox:true}).some(t=>t.peer===peer));
  assert.equal(f.short().posts.at(-1).text,'核验到迟到的回复');
  assert.equal(f.short().meeting.state,wake?'dismissed':'answered');
  if(!wake) assert.match(f.short().note,/已收齐，未回传/);
  assert.equal(f.calls.length,2);
});

test('会外收件席回执不确定，重启只收录迟到回复，不重新执行短会',async t=>{
  const f=fixture(t),{helpId}=proposeHelp(f.dir,'提示','问一次',true);
  f.open(f.external(helpId,f.keys[0],[f.keys[1]]).token);
  f.calls[0].done('一条意见');
  await tick();
  f.calls[1].fail();
  await tick();
  assert.equal(helpStatus(f.dir,helpId).status,'uncertain');
  assert.ok(f.short().pending);
  f.restart();
  assert.throws(()=>f.external(helpId),/已处理/);
  const peer=f.short().peer;
  f.cmd('open',{peer});
  f.cmd('recover',{peer});
  await tick();
  assert.equal(helpStatus(f.dir,helpId).status,'answered');
  assert.equal(f.short().meeting.state,'answered');
  assert.equal(f.calls.length,2);
  assert.equal(f.short().posts.at(-1).text,'核验到迟到的回复');
});

test('短会进行中直接重启，只恢复待核对回执。核对第一席不会转发给下一席',async t=>{
  const f=fixture(t),{helpId}=proposeHelp(f.dir,'提示','问一次',true);
  f.open(f.external(helpId).token);
  assert.equal(f.short().meeting.state,'running');
  f.restart();
  await tick();
  const peer=f.short().peer;
  assert.equal(helpStatus(f.dir,helpId).status,'uncertain');
  assert.equal(f.short().meeting.state,'uncertain');
  f.cmd('open',{peer});
  f.cmd('recover',{peer});
  await tick();
  assert.equal(helpStatus(f.dir,helpId).status,'dismissed');
  assert.equal(f.calls.length,1);
  assert.equal(f.short().posts.at(-1).text,'核验到迟到的回复');
});


