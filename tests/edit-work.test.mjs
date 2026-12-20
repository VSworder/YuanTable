import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {setImmediate as tick,setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {Rounds} from '../src/core/rounds.mjs';
import {codexIndex,pinCodex} from '../src/core/codex-session.mjs';
import {handleHook,marker} from '../src/core/task-hook.mjs';
import {editCommand} from '../src/core/yt.mjs';
import {boardTests} from './board-cases.mjs';
import {wakeTests} from './wake.test.mjs';
import {batchTests} from './batch-cases.mjs';
import {divergedTests} from './batch-diverged.mjs';

const run=promisify(execFile);
const row=(payload,type='event_msg')=>JSON.stringify({type,payload})+'\n';

// Two isolated native identities, real Git, the live hook pipe and a fresh
// desktop database. No calls to a model, installed hooks or personal history.
export function fixture(t,{separate=false,otherOrigin=false}={}) {
  const parent=path.resolve('artifacts/tests');
  fs.mkdirSync(parent,{recursive:true});
  const base=fs.mkdtempSync(path.join(parent,'共享编辑-'));
  const dir=path.join(base,'simulation-data'),root=path.join(base,'仓库 A');
  const cli=path.join(base,'core/yt.mjs'),sessions=path.join(base,'sessions');
  for(const d of [dir,root,sessions,path.dirname(cli)]) fs.mkdirSync(d);
  fs.copyFileSync(path.resolve('src/core/yt.mjs'),cli);
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^git_/i.test(k)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(base,'no-config')});
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','user.name=Test',
    '-c','user.email=test@example.invalid',...args],{cwd:root,encoding:'utf8',env,windowsHide:true}).trimEnd();
  const write=(f,value)=>fs.writeFileSync(path.join(root,f),value);
  git('init','-q','-b','main');
  git('config','core.autocrlf','false');
  for(const file of ['A','B','other','文 件.txt']) write(file,'base');
  git('add','--','A','B','other','文 件.txt');
  git('commit','-qm','initial');
  const cwd=separate?path.join(base,'原会话文档区'):root;
  if(separate) {
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd,'A'),'not the requested code');
  }
  const id=randomUUID(),file=path.join(sessions,'rollout-test-'+id+'.jsonl');
  fs.writeFileSync(file,row({id,cwd},'session_meta')+row({type:'task_complete'}));
  const [codex]=codexIndex(base,process.execPath);
  const agy={id:randomUUID(),harness:'agy',source:'desktop',file:path.join(base,'app.jsonl'),cwd:otherOrigin?root:cwd};
  const config={installed:true,guarded:true,revision:'v1'};
  const calls=[];
  const wire={
    list:()=>({items:[codex,agy],errors:[]}),access:{hook:()=>config},connected:true,
    blocked:()=>false,checkQueue(){},close(){},
    pin:item=>item.harness==='codex'?{...pinCodex(item),writer:true}:{version:1},
    recover(job,signal,deliver){deliver('已核实');},
    send(job,signal,stage,deliver) {
      const turn=randomUUID(),item=job.item;
      const isApp=item.harness==='agy';
      if(!isApp) fs.appendFileSync(file,row({type:'task_started',turn_id:turn,turn_attribution:{turn_trigger:'queue'}})+
        row({type:'item_completed',thread_id:id,turn_id:turn,item:{type:'UserMessage',content:[{text:job.prompt}]}}));
      const prefix=job.prompt.split('\n').find(line=>line.startsWith('& '));
      const token=prefix?.split(' ').at(-1);
      const args=(...a)=>['--task',token,...a];
      const guard=(cmd,patch={})=>handleHook(dir,item.harness,isApp?
        {hookEventName:'PreToolUse',conversationId:item.id,rootConversationId:item.id,lastUserInput:job.prompt,
          cwd:item.cwd,workspacePaths:[item.cwd],transcriptPath:item.file,
          toolCall:{name:'run_command',args:{CommandLine:cmd}},...patch}:
        {hook_event_name:'PreToolUse',session_id:id,turn_id:turn,transcript_path:file,cwd:item.cwd,
          tool_name:'Bash',tool_input:{command:cmd},...patch});
      const edit=file=>isApp?guard('',{toolCall:{name:'write_file',args:{Path:path.join(root,file)}}}):
        guard('',{tool_name:'apply_patch',tool_input:{command:'*** Begin Patch\n*** Update File: '+file+'\n@@\n-x\n+y\n*** End Patch'}});
      const gate=Promise.withResolvers();
      signal.addEventListener('abort',()=>gate.reject(Error('中断')),{once:true});
      calls.push({guard,edit,job,token,
        cli:(...a)=>editCommand(args(...a),dir),
        async bind(){
          assert.deepEqual(await guard(prefix+' locks'),{});
          const {stdout}=await run(process.execPath,[cli,...args('locks')],{cwd:item.cwd,windowsHide:true});
          return JSON.parse(stdout);
        },
        done(reply='完成'){
          if(!isApp)fs.appendFileSync(file,row({type:'task_complete',turn_id:turn}));
          deliver(reply);gate.resolve();
        }
      });
      return gate.promise;
    }
  };
  let db,round,peer,seats;
  const cmd=(op,fields)=>round.command({op:'round.'+op,peer,...fields});
  const restart=()=>{
    round?.close();db?.close();
    db=new DatabaseSync(path.join(dir,'test.db'));
    round=new Rounds(db,dir,()=>{},wire);
    seats=cmd('list').items.map(i=>i.key);
    if(peer) return cmd('open');
    peer=cmd('create',{title:'协作测试',seats}).peer;
    cmd('mode',{mode:'execute'});
  };
  t.after(()=>{
    round?.close();db?.close();
    assert.equal(path.dirname(fs.realpathSync.native(base)),fs.realpathSync.native(parent));
    fs.rmSync(base,{recursive:true,force:true,maxRetries:4});
  });
  restart();
  const preview=(i,mode='normal',targetRepo)=>cmd('preview',{editMode:mode,targetRepo,
    work:{kind:'task',goal:'修复',scope:'允许修改提交',acceptance:'测试',to:seats[i]}});
  const send=p=>cmd('send',{token:p.token,acceptWork:true,acceptQueue:true});
  const start=async(i,mode,targetRepo)=>{
    const p=preview(i,mode,targetRepo);
    assert.equal(p.editMode,mode??'normal');
    assert.match(p.targets[0].instruction,/--task [a-f0-9]{64}/);
    send(p);await tick();
    return calls.at(-1);
  };
  return {dir,root,cwd,config,git,write,cmd,preview,send,start,restart,calls,seats};
}

boardTests(fixture);
wakeTests(fixture);
batchTests(fixture);
divergedTests(fixture);

test('跨桌同仓仅在严格写前检查生效后允许并行，文件互斥，工作公示与两桌回执分离',async t=>{
  const {cmd,start,calls,seats,write,git,root}=fixture(t);
  const peer=cmd('copy',{title:'另一桌'}).peer;
  const other=(op,fields)=>cmd(op,{peer,...fields});
  const plan=editMode=>other('preview',{editMode,
    work:{kind:'task',to:seats[1],goal:'第二项任务',scope:'可提交 B',acceptance:'核对差异'}});
  cmd('open');
  const a=await start(0,'strict');
  other('open');
  assert.throws(()=>plan('strict'),/写前检查/);
  await a.bind();
  await a.cli('announce','第一桌的私有声明','仅第一桌');
  await a.cli('edit','A','文 件.txt');
  assert.throws(()=>plan('normal'),/跨桌并行/);
  assert.throws(()=>other('batchPreview',{action:'start',root}),/仍有执行任务|编辑权/);
  other('send',{token:plan('strict').token,acceptWork:true,acceptQueue:true});
  await tick();
  assert.equal(calls.length,2);
  const b=calls[1];
  assert.deepEqual((await b.bind()).locks,[]);
  const view=await b.cli('status');
  assert.equal(view.members.length,1);
  assert(!JSON.stringify(view).includes('第一桌'));
  const info=await b.cli('inspect','A');
  assert.equal(info.access,'ro');
  assert.equal(info.editor,'其他圆桌');
  assert(!JSON.stringify(info).includes('文 件.txt'));
  await assert.rejects(b.cli('edit','B','a'),/其他任务.*占用/);
  assert.equal((await b.edit('A')).decision,'deny');
  await b.cli('edit','B');
  assert.deepEqual(await b.edit('B'),{});
  assert.deepEqual(await a.edit('A'),{});
  assert.equal((await a.edit('B')).hookSpecificOutput.permissionDecision,'deny');
  write('A','甲桌');write('B','乙桌');
  await a.cli('commit','A');
  await b.cli('commit','B');
  assert.equal((await b.guard('git commit --only -m bad -- A')).decision,'deny');
  assert.deepEqual(await b.guard('git commit --only -m second -- B'),{});
  git('commit','--only','-qm','second','--','B');
  assert.deepEqual(await a.guard('git commit --only -m first -- A'),{});
  git('commit','--only','-qm','first','--','A');
  await a.cli('release','--all');
  await b.cli('release','--all');
  b.done('乙桌已提交');await tick();
  assert.equal(other('status').posts.at(-1).text,'乙桌已提交');
  const first=cmd('open');
  assert.equal(first.executions.length,1);
  assert.equal(first.posts.length,1);
  a.done('甲桌已提交');await tick();
  assert.equal(cmd('status').posts.at(-1).text,'甲桌已提交');
  assert.equal(other('open').posts.at(-1).text,'乙桌已提交');
  assert.equal(git('status','--porcelain'),'');
});

for(const dirty of [false,true]) test('跨桌同席持锁时可排队，'+(dirty?'遗留未提交文件会拦下出队':'原桌交接后才派发'),async t=>{
  const {cmd,start,calls,seats,write}=fixture(t);
  const peer=cmd('copy',{title:'排队桌'}).peer;
  const other=(op,fields)=>cmd(op,{peer,...fields});
  cmd('open');
  const first=await start(1,'normal');
  await first.bind();
  await first.cli('edit','A');
  other('open');
  const plan=other('preview',{editMode:'normal',
    work:{kind:'task',to:seats[1],goal:'后续任务',scope:'核对 A',acceptance:'检查前置提交'}});
  const queued=other('send',{token:plan.token,acceptWork:true,acceptQueue:true});
  assert.equal(queued.waiting.length,1);
  assert.equal(queued.executions.length,0);
  assert.equal(queued.posts.length,0);
  assert.equal(calls.length,1);
  if(dirty) write('A','尚未提交');
  first.done();await tick();
  for(let n=0;n<100 && calls.length<2 && other('status').active;n++) await delay(10);
  const state=other('status');
  assert.equal(state.waiting.length,0);
  if(dirty) {
    assert.equal(calls.length,1);
    assert.equal(state.posts.length,0);
    assert.match(state.phase,/未交接.*未投递/);
    assert.equal(cmd('open').editRows[0].done,false);
  } else {
    assert.equal(calls.length,2,state.phase);
    assert.equal(state.executions.length,1);
    assert.deepEqual((await calls[1].bind()).locks,[]);
    await calls[1].cli('edit','A');
    calls[1].done();await tick();
    assert.equal(other('status').editRows[0].done,true);
    assert.equal(cmd('open').editRows[0].done,true);
  }
});

test('跨仓协作审批只匹配原目录与明确选定的 Git 根，转录别名不能代领审批',async t=>{
  const {root,cwd,config,preview,cmd,seats,calls}=fixture(t,{separate:true});
  config.approval=true;
  const prompt='命令工作目录始终保持原会话目录';
  assert.ok(!preview(0,'strict',root).targets[0].instruction.includes(prompt));
  const plan=i=>cmd('preview',{nativeReview:true,editMode:'strict',targetRepo:root,
    work:{kind:'task',to:seats[i],goal:'测试',scope:'只改 A',acceptance:'核对提交'}});
  const app=plan(1),codex=plan(0);
  cmd('send',{token:codex.token,acceptWork:true,acceptQueue:true,acceptNativeReview:true});
  for(let n=0;n<200 && !calls.length;n++) await delay(10);
  const a=calls[0];
  assert.ok(a);
  const command=a.job.prompt.split('\n').find(line=>line.startsWith('& '))+' locks';
  const permission=dir=>a.guard(command,{cwd:dir,hook_event_name:'PermissionRequest',
    tool_input:{command,sandbox_permissions:'require_escalated'}});
  assert.deepEqual(await a.guard(command,{cwd:root}),{});
  assert.ok(cmd('status').executions[0].phase.includes('写前检查已响应'));
  assert.deepEqual(await permission(path.dirname(root)),{});
  assert.deepEqual(await permission(path.join(root,'subdir')),{});
  assert.equal(cmd('status').approvals.length,0);
  for(const dir of [root,cwd]) {
    const response=permission(dir);
    let card;
    for(let n=0;n<200 && !card;n++) {
      await delay(10);
      card=cmd('status').approvals[0];
    }
    assert.equal(card?.cwd,dir);
    assert.equal(card.targetRepo,root);
    assert.ok(card.escalated && card.command.includes('〔本轮凭据已隐藏〕') && !card.command.includes(a.token));
    cmd('approvalDecide',{messageId:card.messageId,approvalId:card.id,choice:'deny',confirmed:true});
    assert.equal((await response).hookSpecificOutput.decision.behavior,'deny');
  }
  a.done();
  await tick();
  for(const instruction of [app.targets[0].instruction,codex.targets[0].instruction,a.job.prompt]) {
    assert.ok(instruction.includes(prompt));
    assert.ok(!instruction.includes('或在目标仓库根目录运行工具'));
    assert.ok(instruction.includes("git -C '"+root+"'"));
  }
});

test('严格模式给出可单独核对的重读和追加示例，跨目录接手仍检查编辑权',async t=>{
  const {preview,root,start}=fixture(t,{separate:true});
  const read="Get-Content -LiteralPath '文件绝对路径' -Raw";
  const append="Add-Content -LiteralPath '文件绝对路径' -Value '文本'";
  assert.ok(!preview(0,'normal',root).targets[0].instruction.includes(read));
  const a=await start(0,'strict',root);
  await a.bind();
  const file=path.join(root,'A');
  const example=cmd=>{
    assert.ok(a.job.prompt.includes(cmd));
    return cmd.replace('文件绝对路径',()=>file.replaceAll("'","''"));
  };
  const write=example(append);
  assert.equal((await a.guard(write)).hookSpecificOutput.permissionDecision,'deny');
  await a.cli('edit','A');
  assert.equal((await a.guard("[IO.File]::ReadAllText('"+file+"') | ConvertTo-Json -Compress")).hookSpecificOutput.permissionDecision,'deny');
  assert.deepEqual(await a.guard(example(read)),{});
  assert.deepEqual(await a.guard(write),{});
  await a.cli('release','A');
  assert.equal((await a.guard(write)).hookSpecificOutput.permissionDecision,'deny');
  a.done();await tick();
});

test('从首席起核对真实写前事件，跨引擎竞争同一文件，不同文件独立提交，保留用户暂存内容',async t=>{
  const {dir,git,write,cmd,preview,start,restart}=fixture(t);
  write('other','user');git('add','--','other');
  write('other','user not staged');
  const a=await start(0);
  assert.throws(()=>preview(1),/写前检查/);
  await assert.rejects(a.cli('edit','A'),/写前钩子/);
  assert.equal((await a.edit('A')).hookSpecificOutput.permissionDecision,'deny');
  assert.deepEqual((await a.bind()).locks,[]);
  assert.equal((await a.guard('git add -- A',{cwd:path.join(dir,'other')})).hookSpecificOutput.permissionDecision,'deny');
  assert(!fs.readFileSync(path.join(dir,marker),'utf8').includes(a.token));
  assert.throws(()=>preview(1,'strict'),/相同的协作编辑策略/);
  const b=await start(1);
  await b.bind();
  assert.notEqual(a.token,b.token);
  assert.deepEqual(await b.guard('git add .',{lastUserInput:'窗口另一个私聊'}),{});
  assert.deepEqual(await b.guard('node generate.js'),{});
  await assert.rejects(b.cli('edit','other'),/未提交|暂存/);
  await a.cli('edit','A','文 件.txt');
  await assert.rejects(b.cli('edit','B','a'),/占用/);
  assert.equal((await b.cli('locks')).locks.length,1);
  await b.cli('edit','B');
  assert.equal((await b.edit('A')).decision,'deny');
  assert.deepEqual(await b.edit('B'),{});
  assert.deepEqual(await a.edit('A'),{});
  assert.equal((await a.edit('B')).hookSpecificOutput.permissionDecision,'deny');
  write('A','new owner');
  await assert.rejects(a.cli('release','A'),/未提交/);
  await assert.rejects(a.cli('release','--all'),/未提交/);
  assert.equal((await a.guard('git add -- A')).hookSpecificOutput.permissionDecision,'deny');
  await a.cli('commit','文 件.txt','A');
  assert.deepEqual((await b.cli('commit','B')).group.gitFiles,['B']);
  await assert.rejects(b.cli('commit','A'),/同批/);
  assert.equal((await b.guard('git commit --only -m other -- A')).decision,'deny');
  assert.equal((await a.guard('git add .')).hookSpecificOutput.permissionDecision,'deny');
  assert.equal((await a.guard('git add -- other')).hookSpecificOutput.permissionDecision,'deny');
  assert.equal((await a.guard('git commit -m unsafe')).hookSpecificOutput.permissionDecision,'deny');
  assert.deepEqual(await a.guard('git commit --only -m good -- A'),{});
  git('commit','--only','-qm','test','--','A');
  const hash=git('rev-parse','HEAD');
  const result=await a.cli('release','A','文 件.txt');
  assert.deepEqual(result.released[0].commits,[hash]);
  assert.equal(git('show',':other'),'user');
  assert.equal(git('diff','--cached','--name-only'),'other');
  assert.equal((await a.edit('A')).hookSpecificOutput.permissionDecision,'deny');
  await b.cli('edit','A');
  await b.cli('commit','B');
  assert.equal((await b.cli('release','--all')).released.length,2);
  a.done();b.done();await tick();
  const state=restart();
  assert.equal(state.editRows.length,3);
  assert.deepEqual(state.editRows.find(g=>g.inputNumber===1).commits,[hash]);
  assert(!JSON.stringify(cmd('minutes')).includes(a.token));
  await assert.rejects(a.cli('edit','A'),/没有活动/);
});

test('预览绑定仓库和钩子，拒绝未知策略、失效登记、越界和私聊冒领',async t=>{
  const {config,cmd,preview,send,git,write,start}=fixture(t);
  config.guarded=false;
  assert.throws(()=>preview(1),/PreToolUse/);
  config.guarded=true;
  assert.throws(()=>preview(1,'auto'),/常规/);
  const p=preview(1);
  config.guarded=false;
  assert.throws(()=>send(p),/配置已变化/);
  config.guarded=true;
  const next=preview(1);
  write('B','new');git('commit','-qm','other','--','B');
  assert.throws(()=>send(next),/仓库或分支/);
  const b=await start(1,'strict');
  await b.guard("node yt.mjs --task "+b.token+' locks',{lastUserInput:'外部会话'});
  await assert.rejects(b.cli('edit','B'),/尚未就绪/);
  await b.bind();
  assert.equal((await b.guard('node generate.js')).decision,'deny');
  assert.deepEqual(await b.guard('git status'),{});
  for(const target of ['../secret','.git/config','A:stream','NUL','file.','*','D:\\outside'])
    await assert.rejects(b.cli('edit',target));
  await b.cli('edit','A');
  assert.equal(cmd('status').editRows[0].canCheck,false);
  b.done();await tick();
  assert.equal(cmd('status').editRows[0].phase,'未改动，已释放');
});

test('停止、重启和放弃回执不解锁。先核对再提交，不自动重投或自动清理用户工作',async t=>{
  const {preview,cmd,write,git,start,calls,restart}=fixture(t);
  const b=await start(0);
  await b.bind();
  const group=(await b.cli('edit','B')).group;
  write('B','working');
  cmd('stop',{messageId:b.job.messageId});
  await tick();
  const state=restart();
  const recheck={editId:group.id,confirmed:true};
  assert.equal(state.editRows[0].canCheck,false);
  assert.throws(()=>cmd('editCheck',recheck),/原生回执/);
  cmd('dismiss',{checked:b.job.messageId});
  assert.throws(()=>preview(1),/未交接/);
  assert.throws(()=>cmd('editCheck',recheck),/未提交/);
  assert.throws(()=>cmd('editCheck',{...recheck,confirmed:false}),/确认/);
  git('commit','-qm','manual','--','B');
  const checked=cmd('editCheck',recheck);
  assert.deepEqual(checked.editRows[0].commits,[git('rev-parse','HEAD')]);
  assert.throws(()=>cmd('editCheck',recheck),/确认/);
  assert(preview(1).token);
  assert.equal(calls.length,1);
});

test('两个席位同时请求相同文件只有一个成功，任务结束保留未提交文件',async t=>{
  const {cmd,start,write}=fixture(t);
  const a=await start(0);await a.bind();
  const b=await start(1);await b.bind();
  const results=await Promise.allSettled([a.cli('edit','A','B'),b.cli('edit','A')]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  write('A','unfinished');
  a.done();b.done();await tick();
  const status=cmd('status');
  assert.equal(status.editRows.length,1);
  assert.match(status.editRows[0].phase,/待核对/);
  assert(status.editRows[0].canCheck);
  assert(!status.pending);
  assert.equal(cmd('recent')[0].status,'待核对');
});

test('人工核对最后一份文件后清除旧的未交接提示，重开同桌也不再误报',async t=>{
  const {cmd,start,write,git,restart}=fixture(t);
  const a=await start(0);await a.bind();
  const {group}=await a.cli('edit','A');
  write('A','pending');
  a.done();await tick();
  assert.match(cmd('status').phase,/未交接文件/);
  git('commit','-qm','complete','--','A');
  const after=cmd('editCheck',{editId:group.id,confirmed:true});
  assert.doesNotMatch(after.phase,/未交接文件/);
  assert.match(after.phase,/已收录/);
  assert.doesNotMatch(restart().phase,/未交接文件/);
});

test('同桌另一席已结束，手动复核只交接对应文件，活跃任务的编辑权不受影响',async t=>{
  const {cmd,start,write,git}=fixture(t);
  const a=await start(0);await a.bind();
  const b=await start(1);await b.bind();
  const first=(await a.cli('edit','A')).group;
  const second=(await b.cli('edit','B')).group;
  await a.cli('commit','A');
  write('A','changed');
  a.done();await tick();
  assert.deepEqual((await b.cli('commit','B')).group.gitFiles,['B']);
  git('commit','-qm','complete','--','A');
  const check=editId=>cmd('editCheck',{editId,confirmed:true});
  assert.throws(()=>check(second.id),/原生回执/);
  const after=check(first.id);
  assert.equal(after.active,true);
  assert.deepEqual(after.editRows.find(g=>g.id===first.id).commits,[git('rev-parse','HEAD')]);
  await b.cli('commit','B');
  write('B','other');
  git('commit','-qm','B','--','B');
  b.done();await tick();
  const state=cmd('status');
  assert.deepEqual(state.editRows.find(g=>g.id===second.id).commits,[git('rev-parse','HEAD')]);
  assert.equal(cmd('recent')[0].status,'可继续');
});

test('A 中途存档继续实验，B 仍在修改，另一席可同时持有和使用 C 的提交权',async t=>{
  const {cmd,git,write,start,restart}=fixture(t);
  const a=await start(0);await a.bind();
  const b=await start(1);await b.bind();
  const group=(await a.cli('edit','A','B')).group;
  assert.deepEqual(group.gitFiles,[]);
  await b.cli('edit','C');
  write('A','stable');write('B','working');write('C','other seat');
  const [first,second]=await Promise.all([a.cli('commit','A'),b.cli('commit','C')]);
  assert.deepEqual(first.group.gitFiles,['A']);
  assert.deepEqual(second.group.gitFiles,['C']);
  assert.equal((await a.guard('git add -- B')).hookSpecificOutput.permissionDecision,'deny');
  assert.equal((await a.guard('git commit -m unsafe')).hookSpecificOutput.permissionDecision,'deny');
  assert.equal((await a.guard('git commit --only -m unsafe -- A B')).hookSpecificOutput.permissionDecision,'deny');
  assert.deepEqual(await b.guard('git add -- C'),{});
  git('add','--','C');
  await assert.rejects(a.cli('checkpoint','A'),/没有新的/);
  await assert.rejects(a.cli('checkpoint','B'),/请先领取/);
  assert.deepEqual(await a.guard('git commit --only -m save -- A'),{});
  git('commit','--only','-qm','save','--','A');
  const saved=git('rev-parse','HEAD');
  const snapshot=(await a.cli('checkpoint','A')).group;
  assert.deepEqual(snapshot.files,['A','B']);
  assert.deepEqual(snapshot.gitFiles,[]);
  assert.deepEqual(snapshot.commits,[saved]);
  assert.equal(git('diff','--cached','--name-only'),'C');
  await assert.rejects(b.cli('edit','A'),/占用/);
  assert.deepEqual(await a.edit('A'),{});
  write('A','experiment');
  await assert.rejects(a.cli('release','A'),/未提交/);
  assert.equal((await a.guard('git commit --only -m experiment -- A')).hookSpecificOutput.permissionDecision,'deny');
  assert.deepEqual(await b.guard('git commit --only -m separate -- C'),{});
  git('commit','--only','-qm','separate','--','C');
  const other=git('rev-parse','HEAD');
  assert.deepEqual((await b.cli('release','C')).released[0].commits,[other]);
  await a.cli('commit','A');
  git('commit','--only','-qm','experiment','--','A');
  const experiment=git('rev-parse','HEAD');
  const result=(await a.cli('release','A')).released[0];
  assert.deepEqual(result.files,['A']);
  assert.deepEqual(result.commits,[saved,experiment]);
  const [active]=(await a.cli('locks')).locks;
  assert.equal(active.id,group.id);
  assert.deepEqual(active.files,['B']);
  assert.deepEqual(active.commits,[]);
  const status=cmd('status');
  assert.equal(status.editRows.find(g=>g.id===group.id).done,false);
  assert.equal(status.editRows.find(g=>g.id===result.id).done,true);
  await b.cli('edit','A');
  assert.equal((await a.edit('A')).hookSpecificOutput.permissionDecision,'deny');
  await b.cli('commit','A');
  write('A','new owner');git('commit','--only','-qm','new owner','--','A');
  await b.cli('release','A');
  await assert.rejects(a.cli('release','B'),/未提交/);
  await a.cli('commit','B');
  git('commit','--only','-qm','B','--','B');
  const final=git('rev-parse','HEAD');
  a.done();b.done();await tick();
  const restored=restart().editRows;
  assert(restored.every(g=>g.done && !g.gitFiles.length));
  assert.deepEqual(restored.find(g=>g.id===group.id).commits,[final]);
  assert.deepEqual(restored.find(g=>g.id===result.id).commits,[saved,experiment]);
});

test('同笔 A、B 提交可分别存档，未交接文件后续未提交的实验改动不自动解锁',async t=>{
  const {git,write,start,restart}=fixture(t);
  const a=await start(0);await a.bind();
  await a.cli('edit','A','B');
  await a.cli('commit','A');await a.cli('commit','B');
  write('A','one');write('B','two');
  assert.deepEqual(await a.guard('git commit --only -m both -- A B'),{});
  git('commit','--only','-qm','both','--','A','B');
  const hash=git('rev-parse','HEAD');
  const first=(await a.cli('checkpoint','A')).group;
  assert.deepEqual(first.gitFiles,['B']);
  assert.deepEqual(first.commits,[hash]);
  assert.equal((await a.guard('git add -- A')).hookSpecificOutput.permissionDecision,'deny');
  assert.deepEqual(await a.guard('git add -- B'),{});
  const second=(await a.cli('checkpoint','B')).group;
  assert.deepEqual(second.gitFiles,[]);
  assert.deepEqual(second.commits,[hash]);
  await assert.rejects(a.cli('checkpoint','B'),/请先领取/);
  write('B','new unfinished experiment');
  assert.deepEqual((await a.cli('release','A')).released[0].commits,[hash]);
  a.done();await tick();
  const pending=restart().editRows.find(g=>!g.done);
  assert.deepEqual(pending.files,['B']);
  assert.deepEqual(pending.commits,[hash]);
  assert.match(pending.phase,/待核对/);
});

test('未授权的同批另一文件提交阻止自动归属，不能事后补领提交权',async t=>{
  const {git,write,start,cmd}=fixture(t);
  const a=await start(0);await a.bind();
  await a.cli('edit','A','B');
  await a.cli('commit','A');
  write('B','unrelated');
  git('commit','--only','-qm','external','--','B');
  await assert.rejects(a.cli('commit','B'),/尚未申请/);
  await assert.rejects(a.cli('checkpoint','A'),/尚未申请/);
  a.done();await tick();
  const [pending]=cmd('status').editRows;
  assert(!pending.done && pending.canCheck);
  assert.deepEqual(pending.commits,[]);
  assert.match(pending.phase,/待核对/);
});
