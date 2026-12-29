// Child of trial-package.mjs. Run the extracted package's Node, hook and
// CLI as separate processes, without a real model, app, login or user home.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {appendFileSync,existsSync,realpathSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const base=realpathSync.native('.'),temp=path.dirname(base),env=process.env;
const engine=process.argv[2],codex=engine==='codex';
assert(codex || engine==='agy');
assert.equal(path.dirname(temp),realpathSync.native(path.resolve(import.meta.dirname,'../artifacts/tests')));
assert(path.basename(temp).startsWith('试用 校验-') && path.basename(base)==='全新 解压目录');
assert.equal(env.USERPROFILE,path.join(temp,'临时用户'));
assert.equal(env.CODEX_HOME,path.join(env.USERPROFILE,'codex'));
const data=path.join(base,'simulation-data'),folder=path.join(env.USERPROFILE,'.gemini','config');
const core=name=>path.join(base,'core',name+'.mjs');
const load=name=>import(pathToFileURL(core(name)));
const {Rounds}=await load('rounds'),{identity}=await load('session-wire'),{inspectHooks}=await load('hook-setup');
const {marker,notices,consultMarker}=await load('task-hook');
assert(!existsSync(path.join(data,marker)));
const run=(exe,args,input,environment=env)=>new Promise((resolve,reject)=>{
  const child=execFile(exe,args,{cwd:temp,windowsHide:true,timeout:12000,env:environment},
    (error,text,err)=>{
      // Do not log argv on failure. It contains the disposable credential.
      if(error || err) return reject(Error('Extracted '+path.basename(exe)+' failed ('+(error?.code??'stderr')+')'));
      try {resolve(JSON.parse(text));} catch {reject(Error('Invalid packaged response'));}
    });
  child.stdin.end(input?JSON.stringify(input):'');
});
const hook=input=>run(process.execPath,[core('task-hook'),engine],input);
const shell=path.join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
const items=['甲','乙'].map(title=>({harness:'agy',source:'desktop',id:randomUUID(),title,
  cwd:temp,file:path.join(temp,title+'.jsonl')}));
const turn=randomUUID(),row=(payload,type='event_msg')=>JSON.stringify({type,payload})+'\n';
const {pinCodex,codexIndex}=await load('codex-session');
const codexHome=env.CODEX_HOME;
if(codex) {
  const id=randomUUID(),file=path.join(codexHome,'sessions','rollout-package-'+id+'.jsonl');
  writeFileSync(file,row({id,cwd:temp},'session_meta')+row({type:'task_complete'}),{flag:'wx'});
  const [owner]=codexIndex(codexHome,process.execPath);
  assert.equal(owner.id,id);
  items[0]=owner;
}
const calls=[],db=new DatabaseSync(':memory:');
const wire={access:{hook:id=>inspectHooks(id,{folder,base,codexHome})},list:()=>({items,errors:[]}),
  blocked:()=>false,connected:true,checkQueue(){},close(){},
  pin:s=>s.harness==='codex'?{...pinCodex(s),writer:true}:{version:1},
  send(job,signal,progress,deliver){
    const gate=Promise.withResolvers();
    if(job.item.harness==='codex') appendFileSync(job.item.file,
      row({type:'task_started',turn_id:turn,turn_attribution:{turn_trigger:'queue'}})+
      row({type:'item_completed',turn_id:turn,thread_id:job.item.id,item:{type:'UserMessage',content:[{text:job.prompt}]}}));
    signal.addEventListener('abort',()=>gate.reject(Error('interrupted')),{once:true});
    calls.push({job,done:text=>{deliver(text);gate.resolve();}});
    return gate.promise;
  }};
const rounds=new Rounds(db,data,()=>{},wire);
async function until(fn) {
  for(let i=0;i<500;i++) {if(fn()) return;await delay(10);}
  throw Error('Timed out waiting for extracted meeting');
}
try {
  assert(wire.access.hook(engine).guarded);
  const [owner,guest]=items.map(identity);
  rounds.command({op:'round.list'});
  const {peer}=rounds.command({op:'round.create',title:'试用校验',seats:[owner,guest]});
  const cmd=(op,fields)=>rounds.command({op:'round.'+op,peer,...fields});
  cmd('mode',{mode:'execute'});
  const preview=cmd('preview',{work:{kind:'task',to:owner,goal:'仅此席可见',scope:'测试',acceptance:'收到建议'},
    meeting:{seats:[guest],limit:1,wake:false}});
  cmd('send',{token:preview.token,acceptWork:true,acceptMeeting:true,acceptQueue:codex});
  await until(()=>calls.length===1);
  const {job,done}=calls[0],{item}=job;
  const prefix=job.prompt.split('\n').find(s=>s.startsWith('& ')),token=prefix.split(' ').at(-1);
  const quote=s=>"'"+s.replaceAll("'","''")+"'";
  assert.match(token,/^[a-f0-9]{64}$/);
  assert(prefix===['&',quote(process.execPath),quote(core('yt')),'--task',token].join(' '));
  const event=codex?{session_id:item.id,turn_id:turn,cwd:item.cwd,transcript_path:item.file}:
    {conversationId:item.id,rootConversationId:item.id,lastUserInput:job.prompt,cwd:item.cwd,
    workspacePaths:[item.cwd],transcriptPath:item.file};
  const invoke=async (...args)=>{
    const cmd=[prefix,...args.map(quote)].join(' ');
    const proof=await hook(codex?{...event,hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{command:cmd}}:
      {...event,hookEventName:'PreToolUse',
      toolCall:{name:'run_command',args:{CommandLine:cmd}}});
    assert.deepEqual(proof,{});
    // Exercise PowerShell's actual literal argument parsing, including
    // spaces, apostrophes and a Unicode install path. No external input.
    return run(shell,['-NoProfile','-NonInteractive','-Command',
      '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); '+cmd+'; exit $LASTEXITCODE']);
  };
  const ack=await invoke('meet','2',"中文 '短会' 只问一次");
  assert.equal(ack.maximum,1);
  await until(()=>calls.length===2);
  assert(calls[1].job.prompt.includes("中文 '短会' 只问一次"));
  assert(!calls[1].job.prompt.includes(token) && !calls[1].job.prompt.includes('仅此席可见'));
  calls[1].done('跨进程答复');
  await until(()=>cmd('status').executions[0]?.phase.includes('待查收'));
  const notify=()=>hook(codex?{...event,hook_event_name:'PostToolUse'}:
    {...event,hookEventName:'PreInvocation',invocationNum:1});
  assert(JSON.stringify(await notify()).includes(notices.meeting));
  assert.deepEqual(await notify(),{});
  const result=await invoke('result');
  assert.equal(result.answers[0].text,'跨进程答复');
  if(codex) appendFileSync(item.file,row({type:'task_complete',turn_id:turn}));
  done('已取回');
  await until(()=>!rounds.busy && !existsSync(path.join(data,marker)));
  assert.equal(calls.length,2);
  const child=cmd('status').posts[0].shortPeer;
  assert(child && child!==peer);
  assert.deepEqual(rounds.recent().map(t=>t.peer),[peer]);
  // Leave the task desk. A private exchange must not depend on an open desk
  // or on that desk's settings, aliases or previous invitation.
  cmd('list');
  for(const [key,name] of [[owner,'发起方'],[guest,'接收方']]) {
    const {token}=cmd('members.preview',{peer:null,action:'register',key,name});
    cmd('members.apply',{peer:null,token,confirmed:true});
  }
  assert((await rounds.consult.ready).enabled && existsSync(path.join(data,consultMarker)));
  const direct=randomUUID(),text='私聊仅作轮次核对';
  if(codex) appendFileSync(item.file,
    row({type:'task_started',turn_id:direct,turn_attribution:{turn_trigger:'composer'}})+
    row({type:'item_completed',turn_id:direct,thread_id:item.id,item:{type:'UserMessage',content:[{text}]}}));
  else writeFileSync(item.file,JSON.stringify({type:'USER_INPUT',step_index:3,source:'USER_EXPLICIT',status:'DONE',
    content:'<USER_REQUEST>\n'+text+'\n</USER_REQUEST>'})+'\n',{flag:'wx'});
  let issued;
  const consult=async (...args)=>{
    const command=['&',quote(process.execPath),quote(core('yt')),'--consult',...args.map(quote)].join(' ');
    issued=command;
    const proof=await hook(codex?{...event,turn_id:direct,hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{command}}:
      {...event,lastUserInput:text,hookEventName:'PreToolUse',toolCall:{name:'run_command',args:{CommandLine:command}}});
    assert.deepEqual(proof,{});
    // The App may run its CLI with a different TEMP from the desktop and hook.
    return run(shell,['-NoProfile','-NonInteractive','-Command',
      '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); '+command+'; exit $LASTEXITCODE'],
      null,codex?env:{...env,TEMP:env.USERPROFILE,TMP:env.USERPROFILE});
  };
  const book=await consult('list');
  assert.equal(book.contacts.length,1);
  assert.deepEqual(Object.keys(book.contacts[0]).sort(),['code','name']);
  assert.equal(book.contacts[0].name,'接收方');
  const reply=consult(book.contacts[0].code,'询问一项建议');
  await until(()=>calls.length===3);
  assert(calls[2].job.prompt.includes('询问一项建议') && !calls[2].job.prompt.includes(text));
  assert(calls[2].job.prompt.includes('发起方') && !calls[2].job.prompt.includes('试用校验'));
  if(!codex) {
    // Simulate the App moving this exact CLI command to the background
    // and posting a progress message before the guest is finished.
    const steps=[
      {type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',step_index:4,
        tool_calls:[{name:'run_command',args:{CommandLine:JSON.stringify(issued)}}]},
      {type:'GENERIC',source:'MODEL',status:'RUNNING',step_index:5,content:
        'Created At: fixture\nTool is running as a background task with task id: '+item.id+
        '/task-5\nTask Description: '+issued+'\nTask logs are available at: fixture'},
      {type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',step_index:6,content:'正在等回复。'}
    ];
    appendFileSync(item.file,steps.map(r=>JSON.stringify(r)+'\n').join(''));
  }
  calls[2].done('私聊短会答复');
  assert.equal((await reply).text,'私聊短会答复');
  assert.equal(calls.length,3);
  assert.deepEqual(cmd('recent',{forInbox:true}).map(t=>t.peer),[peer]);
  assert.equal(cmd('open',{peer:child}).posts[0].shortPeer,peer);
  console.log(engine+' private consultation '+(codex?'encrypted temp':'pipe with separate TEMP and background progress')+' OK');
  console.log(engine+' extracted core, registered hook, PowerShell CLI, one-shot notice and reply OK');
} finally {rounds.close();db.close();}
assert(!existsSync(path.join(data,consultMarker)));

