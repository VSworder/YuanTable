import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as step } from 'node:timers/promises';
import { Rounds } from '../src/core/rounds.mjs';
import { armParticipant, participantPlan, participate, setParticipant } from '../src/core/participant.mjs';
import { codexFailure, codexIndex, pinCodex, resumeCodex, codexReceipt, codexHookTurn, directCodexTurn, queueAck } from '../src/core/codex-session.mjs';
import { identity, SessionWire, digest } from '../src/core/session-wire.mjs';
import { configure } from '../tools/table-sidecar.mjs';
import { allowedDesktop, snapshot, readTurn, DesktopBridge, sign } from '../src/core/relay/agy-desktop.mjs';
import { pathToFileURL } from 'node:url';

function temp(t) {
  const root=path.resolve('artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'round-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,maxRetries:4}));
  return dir;
}
function setup(t) {
  const dir=temp(t);
  const items=['codex','agy'].map(harness=>({id:randomUUID(),cwd:dir,harness,source:harness,title:harness}));
  const wire={connected:true,calls:[],version:1,
    list:()=>({items,errors:[]}),pin:item=>({version:wire.version}),blocked:()=>false,close(){},
    send:(job,signal,activity,deliver)=>new Promise((ok,fail)=>wire.calls.push({...job,signal,activity,fail,
      finish(text) {try {deliver(text);ok();} catch(e){fail(e);} }})),
    recover:async(job,signal,deliver)=>deliver('已核实的回复')};
  const db=new DatabaseSync(':memory:');
  let peer,round;
  const cmd=(op,args={})=>{
    const result=round.command({op:'round.'+op,peer,...args});
    if (['create','open','copy'].includes(op)) peer=result.peer;
    return result;
  };
  const choose=(members,title='测试桌')=>{
    cmd('list');
    return cmd('create',{title,seats:members.map(identity)});
  };
  const reorder=members=>cmd('reorder',{seats:members.map(identity)});
  const restart=()=>{
    round?.close();
    round=new Rounds(db,dir,()=>{},wire);
    cmd('list');
    if (peer) cmd('open');
    else choose(items);
  };
  const send=text=>cmd('send',{token:cmd('preview',{text}).token});
  t.after(()=>{round.close();db.close();});
  restart();
  return {cmd,wire,calls:wire.calls,restart,send,items,choose,reorder,db};
}
function checkAutoPrompt(prompt) {
  // Count only the generated instructions. A quoted post may contain fractions.
  const header=prompt.split(/\n\n#\d+ /,1)[0];
  assert.match(header,/^【圆桌 · 测试桌｜(?:转入)?(?:闲聊|议题讨论|本轮收尾)】/);
  assert.doesNotMatch(header,/\d+\/\d+|本轮已用|续聊已用|本轮只余|次数为上限/);
}
test('正式参会只匹配本次投递，首次入桌、接话、切换和压缩后恢复互不串席',async t=>{
  const {cmd,wire,calls,items}=setup(t);
  const dir=wire.participantDir=path.join(items[0].cwd,'participant');
  for(const {harness} of items) setParticipant(dir,harness,true);
  cmd('mode',{mode:'chat'});
  const [a,b]=items.map(identity);
  const start=(order,text)=>cmd('send',{token:cmd('preview',{text,order,close:false}).token});
  start([a,b,a],'示例私密词\n第二段');
  const consume=async (k,load)=>{
    const job=calls[k],{item,prompt,participant}=job;
    const {harness:engine,id,cwd}=item;
    assert.equal(participant.change,load);
    assert(!prompt.includes(job.messageId) && !prompt.includes('【询问】'));
    const codex=engine==='codex';
    const signal=codex?{cwd,session_id:id,turn_id:'test',hook_event_name:'UserPromptSubmit',prompt}:
      {cwd,conversationId:id,rootConversationId:id,hookEventName:'PreInvocation',invocationNum:0,workspacePaths:[cwd],lastUserInput:prompt};
    assert.equal(participate(dir,engine,signal),undefined);
    const finish=armParticipant(dir,job);
    assert.equal(participate(dir,engine,{...signal,cwd:path.join(cwd,'other')}),undefined);
    assert.equal(participate(dir,engine,{...signal,session_id:'other',conversationId:'other'}),undefined);
    assert.equal(participate(dir,engine,{...signal,prompt:prompt+'!',lastUserInput:prompt+'!'}),undefined);
    const out=participate(dir,engine,signal);
    const note=codex?out?.hookSpecificOutput.additionalContext:out?.injectSteps[0].systemMessage.systemMessage;
    if(participant.strategy==='自动接话') {
      checkAutoPrompt(prompt);
      assert.doesNotMatch(note??'',/\d+\/\d+|本轮已用|续聊已用|本轮只余/);
    }
    if(load==='reuse') assert.equal(note,undefined);
    else {
      assert.equal(note.includes('【询问】'),load==='load');
      assert(!note.includes('示例私密词'));
      assert.equal(createHash('sha256').update(note).digest('hex'),participant.expected);
    }
    assert.equal(participate(dir,engine,signal),undefined);
    finish(true);
    job.finish('第'+k+'条回复');
    await step();
  };
  await consume(0,'load');
  assert.match(calls[0].prompt,/\n\n#1 用户\n示例私密词\n　第二段/);
  await consume(1,'load');
  await consume(2,'reuse');
  cmd('mode',{mode:'topic'});
  start([b,a],'议题');
  await consume(3,'delta');
  await consume(4,'delta');
  const {id,cwd}=items[0];
  participate(dir,'codex',{cwd,session_id:id,hook_event_name:'PostCompact'});
  start([a],'补充');
  await consume(5,'load');
  cmd('mode',{mode:'chat'});
  const automatic=cmd('preview',{strategy:'auto',text:'尺寸为 1/2',order:[a,b],limit:3,perSeat:2});
  cmd('send',{token:automatic.token,acceptAuto:true});
  assert.match(calls[6].prompt,/尺寸为 1\/2/);
  await consume(6,'load');
  await consume(7,'load');
  await consume(8,'reuse');
  const state=fs.readdirSync(dir).map(f=>fs.readFileSync(path.join(dir,f),'utf8')).join('');
  for(const value of [id,cwd,'示例私密词','第二段','条回复']) assert(!state.includes(value));
  assert.equal(participantPlan(dir,items[0],'different','议题','固定顺序').change,'load');
});
test('桌面压缩后下一次正式投递重载一次，重复预览与后续私聊不吞掉补载',async t=>{
  const {cmd,wire,calls,items,choose,restart}=setup(t);
  const agy=items[1],{cwd,id}=agy;
  const dir=wire.participantDir=path.join(cwd,'participant');
  const file=path.join(cwd,'transcript.jsonl');
  Object.assign(agy,{source:'desktop',file});
  let index=0;
  const add=(type,source,content)=>fs.appendFileSync(file,JSON.stringify({step_index:index++,
    type,source,content,status:'DONE',created_at:'2026-12-22T11:20:08Z'})+'\n');
  const advance=()=>add('PLANNER_RESPONSE','MODEL','普通答复');
  const compress=()=>add('CHECKPOINT','SYSTEM','私有摘要');
  advance();
  wire.pin=item=>{
    if(item.harness!=='agy') return {version:1};
    const {size,ino,birthtimeMs}=fs.statSync(file);
    return {size,ino,birthtimeMs,step:index-1,anchor:digest(index)};
  };
  choose(items,'压缩测试');
  setParticipant(dir,'agy',true);
  cmd('mode',{mode:'chat'});
  const talk=async expected=>{
    const input={order:[identity(agy)],close:false,text:'第'+calls.length+'问'};
    cmd('preview',input);
    cmd('send',{token:cmd('preview',input).token});
    const job=calls.at(-1);
    assert.equal(job.participant.change,expected);
    assert(!job.prompt.includes('私有摘要'));
    const done=armParticipant(dir,job);
    const response=participate(dir,'agy',{cwd,conversationId:id,rootConversationId:id,
      hookEventName:'PreInvocation',invocationNum:0,workspacePaths:[cwd],lastUserInput:job.prompt});
    const note=response?.injectSteps[0].systemMessage.systemMessage;
    assert.equal(!!note,expected!=='reuse');
    if(note) assert.equal(note.includes('【询问】'),expected==='load');
    done(true);
    advance();
    job.finish('已回答');
    await step();
  };
  await talk('load');
  add('PLANNER_RESPONSE','MODEL','正文里的 CHECKPOINT 不算');
  await talk('reuse');
  compress();
  await talk('load');
  await talk('reuse');
  compress();
  for(let i=0;i<100;i++) add('PLANNER_RESPONSE','MODEL','私聊'.repeat(600));
  restart();
  cmd('mode',{mode:'topic'});
  await talk('load');
  await talk('reuse');
  cmd('mode',{mode:'chat'});
  await talk('delta');
  for(const name of fs.readdirSync(dir)) assert(!fs.readFileSync(path.join(dir,name),'utf8').includes('私有摘要'));
});
test('插件漏接时保留已核实的回复并停止转发，重新预览明确提示已降级',async t=>{
  const {cmd,wire,items,calls}=setup(t);
  const dir=wire.participantDir=path.join(items[0].cwd,'participant');
  setParticipant(dir,'agy',true);
  wire.send=SessionWire.prototype.send;
  wire.sendDesktop=async (job,signal,activity,deliver)=>{
    calls.push(job);
    assert.throws(()=>armParticipant(dir,job),/待核实/);
    deliver('原窗口仍然答复了');
  };
  const order=items.map(identity).reverse();
  const preview=()=>cmd('preview',{text:'测试未收到钩子确认',order});
  cmd('send',{token:preview().token});
  await step();
  const status=cmd('status');
  assert.equal(status.pending,false);
  assert.equal(status.posts.at(-1).text,'原窗口仍然答复了');
  assert.match(status.phase,/参会插件未确认/);
  assert.match(preview().targets[0].hookNote,/恢复随消息/);
  assert.equal(calls.length,1);
  setParticipant(dir,'agy',false);
  assert.equal(participantPlan(dir,items[1],'table','闲聊','自动接话'),undefined);
});
test('同名三席按会话补齐，重排保留历史，不同成员另开桌，草稿预览不能跨桌重放',async t=>{
  const {cmd,choose,reorder,calls,send,items,restart}=setup(t);
  const [a,b]=items;
  const c={...a,id:randomUUID()};
  items.push(c);
  const table=choose([a,b,c]);
  const old=cmd('preview',{text:'不发送'});
  assert.equal(old.calls,4);
  assert.deepEqual(old.targets.map(r=>r.label),['Codex 1','Antigravity App','Codex 2']);
  assert.equal(reorder([c,a,b]).peer,table.peer);
  assert.throws(()=>cmd('send',{token:old.token}),/重新核对/);
  reorder([a,b,c]);
  send('问接口');
  for (const [i,s] of [a,b,c,a].entries()) {
    assert.equal(calls[i].item.id,s.id);
    calls[i].finish(['甲的方案','乙的证据','丙的意见','甲的收尾'][i]);
    await step();
  }
  assert.equal(calls.length,4);
  assert.match(calls[2].prompt,/Codex 1\n甲的方案/);
  assert.match(calls[2].prompt,/Antigravity App\n乙的证据/);
  assert.match(calls[3].prompt,/Codex 2\n丙的意见/);
  assert.doesNotMatch(calls[3].prompt,/甲的方案|问接口/);
  assert.match(cmd('status').phase,/4\/4/);
  restart();
  reorder([c,a,b]);
  const v=cmd('preview',{text:'追问'});
  assert.deepEqual(v.targets.map(x=>x.label),['Codex 2','Codex 1','Antigravity App']);
  assert.deepEqual(v.targets.map(x=>x.materials.map(y=>y.正文)),[
    ['甲的收尾','追问'],['追问'],['丙的意见','甲的收尾','追问']]);
  assert.equal(choose([a,c]).posts.length,0);
  assert.equal(cmd('open',{peer:table.peer}).posts.length,5);
});
test('相同三席独立建桌，重命名和调序保留桌号，消息按活动排序，同桌第二轮只补本桌增量',async t=>{
  const {cmd,choose,items,calls,reorder,send,restart}=setup(t);
  const [a,b]=items,c={...a,id:randomUUID()};
  items.push(c);
  const program=choose(items,'程序');
  const design=choose(items,'设计');
  assert.notEqual(program.peer,design.peer);
  assert.equal(cmd('recent')[0].peer,design.peer);
  cmd('open',{peer:program.peer});
  const offer=cmd('preview',{text:'旧名'});
  assert.equal(cmd('rename',{title:'架构'}).peer,program.peer);
  assert.throws(()=>cmd('send',{token:offer.token}),/重新核对/);
  assert.throws(()=>reorder([a,b,b]),/原桌席位/);
  assert.throws(()=>reorder([a,b]),/原桌席位/);
  assert.equal(reorder([b,c,a]).peer,program.peer);
  restart();
  assert.deepEqual(cmd('status').selected.map(s=>s.label),['Antigravity App','Codex 2','Codex 1']);
  assert.equal(calls.length,0);
  const discuss=async(title,topic)=>{
    const first=calls.length;
    send(topic);
    for(let i=0;i<4;i++) {
      const call=calls[first+i];
      assert(call.prompt.startsWith('【圆桌 · '+title+'｜'+(i===3?'本轮收尾':'议题讨论')+' '+(i+1)+'/4】'));
      assert(!call.prompt.includes(call.messageId));
      call.finish(topic+i);
      await step();
    }
    assert.equal(cmd('status').active,false);
  };
  await discuss('架构','接口');
  assert.equal(cmd('recent')[0].peer,program.peer);
  assert.equal(cmd('open',{peer:design.peer}).posts.length,0);
  await discuss('设计','颜色');
  assert(calls.slice(4).every(c=>!c.prompt.includes('接口')));
  restart();
  const restored=cmd('open',{peer:program.peer});
  assert.equal(restored.title,'架构');
  assert.equal(restored.posts.length,5);
  const next=cmd('preview',{text:'字段'});
  assert.deepEqual(next.targets.map(s=>s.materials.map(m=>m.正文)),[
    ['字段'],['接口2','接口3','字段'],['接口3','字段']]);
  await discuss('架构','字段');
  assert(calls.slice(8).every(c=>!c.prompt.includes('颜色')));
  const list=cmd('recent');
  assert.equal(list.filter(x=>x.peer===program.peer).length,1);
  assert.equal(list[0].snippet,'字段');
  assert.equal(list[0].count,3);
  assert.equal(cmd('open',{peer:design.peer}).posts.length,5);
  assert.deepEqual(cmd('recent'),list);
  assert.equal(calls.length,12);
});
test('复制有未决投递的桌只保留席位和称呼，不能绕过占用、继承预览或认领回执',async t=>{
  const {cmd,wire,items,calls,choose,reorder,send,restart,db}=setup(t);
  const [a,b]=items,c={...a,id:randomUUID()};
  items.push(c);
  const {peer}=choose(items,'原桌');
  const order=reorder([b,c,a]).selected;
  send('仅在原桌');
  calls[0].finish('已发提案');await step();
  const ticket=calls[1].messageId;
  restart();
  calls[1].finish('迟到的旧进程答复');await step();
  const get=id=>db.prepare('SELECT data FROM session_tables WHERE peer=?').get(id).data;
  const previous=get(peer);
  const copy=cmd('copy',{title:'新桌'});
  assert.notEqual(copy.peer,peer);
  // A blocked original session makes a fresh scope check unavailable on the copy.
  assert.deepEqual(copy.selected,order.map(({route,scopeStamp,...seat})=>seat));
  assert.equal(copy.pending,false);
  assert.deepEqual(copy.posts,[]);
  const fresh=JSON.parse(get(copy.peer));
  assert.deepEqual(Object.values(fresh.read),[0,0,0]);
  assert.deepEqual(fresh.skipped,{});
  assert.equal(fresh.pending,undefined);
  assert.equal(get(peer),previous);
  assert.equal(cmd('recent').find(s=>s.peer===peer).status,'待核对');
  assert.deepEqual(cmd('recent').find(s=>s.peer===peer).issues,[{kind:'receipt',label:'发言回执待核对'}]);
  assert(!JSON.stringify(cmd('recent')).includes(ticket));
  assert.throws(()=>cmd('recover'),/没有待核对/);
  assert.throws(()=>cmd('dismiss',{checked:ticket}),/核对/);
  assert.throws(()=>cmd('preview',{text:'新题'}),/另一张桌/);
  restart();
  assert.throws(()=>cmd('preview',{text:'新题'}),/另一张桌/);
  cmd('open',{peer});
  assert.equal(cmd('inspect').id,ticket);
  cmd('recover');await step();
  assert.equal(cmd('status').posts.length,3);
  cmd('open',{peer:copy.peer});
  const preview=cmd('preview',{text:'新题'});
  assert.deepEqual(preview.targets.map(x=>x.materials.map(m=>m.正文)),[['新题'],['新题'],['新题']]);
  cmd('copy',{title:'另一张桌'});
  assert.throws(()=>cmd('send',{token:preview.token}),/重新核对/);
  assert.equal(wire.calls.length,2);
});
test('打开原桌显示忙碌席位，保留对底层读盘错误的脱敏，刷新后重新核实',t=>{
  const {cmd,wire,calls}=setup(t);
  const pin=wire.pin;
  wire.pin=()=>{throw Object.assign(new Error('Codex 正忙或上轮未确认结束，请先在原窗口核对。'),{code:'INVALID'});};
  const busy=cmd('open');
  assert.equal(busy.readOnly,false);
  assert(busy.selected.every(s=>!('scopeStamp' in s) && !('route' in s)));
  assert.match(busy.phase,/Codex · Codex 正忙/);
  assert.throws(()=>cmd('preview',{text:'忙时不重投'}),/正忙/);
  wire.pin=()=>{throw Object.assign(new Error('private-log-path'),{code:'EACCES'});};
  const denied=cmd('open');
  assert.match(denied.phase,/Codex · 本机记录或接入文件不可用/);
  assert.doesNotMatch(denied.phase,/private-log-path/);
  wire.pin=pin;
  assert.equal(cmd('open').phase,'');
  assert.equal(calls.length,0);
});
test('通讯录刷新发现新会话，保持原桌、议题草稿预览、预算和权限基线，过期候选不能入桌',async t=>{
  const {cmd,wire,calls,items,db}=setup(t);
  const key=identity(items[0]);
  cmd('send',{token:cmd('preview',{text:'已发送',order:[key]}).token});
  calls[0].finish('已回复');await step();
  const state=cmd('status');
  const saved=()=>db.prepare('SELECT data FROM session_tables WHERE peer=?').get(state.peer).data;
  const before=saved();
  const draft=cmd('preview',{text:'仍在编辑的议题',order:[key]});
  const fresh={...items[0],id:randomUUID(),title:'接任会话'};
  items.push(fresh);
  const target=identity(fresh);
  const pin=wire.pin;
  wire.pin=()=>assert.fail('刷新候选不应重新核对原席权限');
  assert.throws(()=>cmd('members.refresh',{peer:'other'}),/当前圆桌/);
  const refreshed=cmd('members.refresh');
  assert.equal(refreshed.items.find(s=>s.key===target).title,fresh.title);
  assert.deepEqual(refreshed.book,cmd('members.list'));
  assert.deepEqual(refreshed.errors,[]);
  assert.deepEqual(cmd('status'),state);
  assert.equal(saved(),before);
  assert.equal(calls.length,1);
  wire.pin=pin;
  cmd('send',{token:draft.token});
  assert.match(calls[1].prompt,/仍在编辑的议题/);
  calls[1].finish('回复');await step();
  const change=cmd('members.preview',{action:'replace',key,target,history:'none'});
  items.pop();
  assert.throws(()=>cmd('members.apply',{token:change.token,confirmed:true}),/会话目录或分段已变/);
  assert.equal(cmd('status').selected[0].key,key);
  assert.equal(cmd('members.refresh').items.some(s=>s.key===target),false);
  assert.throws(()=>cmd('members.preview',{action:'join',key:target,history:'none'}),/刷新/);
});
test('通讯录刷新失败明示，部分索引缺席不沿用旧候选，建桌前重验选定分段',t=>{
  const {cmd,wire,calls,items}=setup(t);
  const state=cmd('status'),list=wire.list;
  wire.list=()=>{throw Object.assign(new Error('private-path'),{code:'EACCES'});};
  assert.throws(()=>cmd('members.refresh'),/本机记录或接入文件不可用/);
  assert.deepEqual(cmd('status'),state);
  wire.list=()=>({items:[items[1]],errors:['Codex 会话索引不可用']});
  const partial=cmd('members.refresh');
  assert.deepEqual(partial.errors,['Codex 会话索引不可用']);
  assert.deepEqual(partial.items.map(x=>x.key),[identity(items[1])]);
  assert.deepEqual(cmd('status'),state);
  wire.list=list;
  cmd('list');
  const c={...items[0],id:randomUUID(),originFile:'original',file:'part-1'};
  items.push(c);
  const fresh=cmd('members.refresh',{peer:null});
  assert(fresh.items.some(s=>s.key===identity(c)));
  items[2]={...c,file:'part-2'};
  const create=()=>cmd('create',{title:'新桌',seats:[identity(c),identity(items[1])]});
  assert.throws(create,/分段已变/);
  items.pop();
  assert.throws(create,/原会话/);
  assert.equal(cmd('recent').length,1);
  assert.equal(calls.length,0);
});
test('旧多人桌按原号只读恢复，会话改工作区或同名替代都不可投递，找回后可继续',t=>{
  const {cmd,items,db,restart,calls}=setup(t);
  const [a,b]=items,c={...a,id:randomUUID()};
  items.push(c);
  const seats=[c,b,a],peer='table-'+digest(seats.map(identity).sort());
  const saved=JSON.stringify({peer,seats,read:{},posts:[{author:'user',time:7,text:'早期议题'}]});
  db.prepare('INSERT INTO session_tables VALUES (?,?)').run(peer,saved);
  items[0]={...a,cwd:a.cwd+'-elsewhere'};
  items[2]={...c,id:randomUUID()};
  restart();
  assert.equal(cmd('recent').find(row=>row.peer===peer).snippet,'早期议题');
  assert.equal(cmd('recent').find(row=>row.peer===peer).updated,7);
  const old=cmd('open',{peer});
  assert(old.readOnly);
  assert.equal(old.posts[0].text,'早期议题');
  assert.equal(old.selected[0].id,c.id);
  assert.equal(old.selected[2].cwd,a.cwd);
  assert.match(old.phase,/缺席/);
  assert.throws(()=>cmd('preview',{text:'新题'}),/仅可回看/);
  assert.throws(()=>cmd('rename',{title:'测试'}),/仅可回看/);
  assert.throws(()=>cmd('copy',{title:'测试'}),/仅可回看/);
  assert.equal(db.prepare('SELECT data FROM session_tables WHERE peer=?').get(peer).data,saved);
  items[0]=a;items[2]=c;
  cmd('list');
  assert(!cmd('open',{peer}).readOnly);
  assert.equal(cmd('preview',{text:'新题'}).calls,4);
  assert.equal(calls.length,0);
});
test('只有确认建桌才保存，新桌标题不允许伪造多行消息头，不能按成员猜桌号',t=>{
  const {cmd,items,calls}=setup(t);
  const before=cmd('recent');
  const seats=items.map(identity);
  for (const title of ['   ','甲\n乙','甲】','a'.repeat(49)]) {
    assert.throws(()=>cmd('create',{title,seats}),/桌名/);
    assert.throws(()=>cmd('copy',{title}),/桌名/);
  }
  assert.throws(()=>cmd('open',{seats}),/桌号/);
  assert.throws(()=>cmd('open',{peer:'table-missing'}),/找不到/);
  assert.deepEqual(cmd('recent'),before);
  assert.equal(calls.length,0);
});
test('点名只核对被选席位，跳过离线引擎，重复发言按实际顺序只收上次之后的材料',async t=>{
  const {cmd,choose,items,calls,wire}=setup(t);
  const [a,b]=items,c={...a,id:randomUUID()};
  items.push(c);
  choose(items);
  wire.connected=false;
  wire.pin=s=>{assert.notEqual(s,b);return {};};
  const order=[c,a,c,a].map(identity);
  const preview=cmd('preview',{text:'测试',order,close:true});
  assert.deepEqual(preview.order,order);
  assert.deepEqual(preview.targets.map(s=>s.label),['Codex 2','Codex 1']);
  assert.equal(preview.calls,4);
  cmd('send',{token:preview.token});
  for(const [i,k] of order.entries()) {
    assert.equal(identity(calls[i].item),k);
    if(i>=2) assert(!calls[i].prompt.includes('用户\n测试'));
    if(i) assert(calls[i].prompt.includes('发言'+(i-1)));
    calls[i].finish('发言'+i);await step();
  }
  assert.equal(cmd('status').budget.used,4);
  assert.equal(cmd('status').budget.counts[identity(b)],undefined);
  wire.connected=true;
  wire.pin=()=>({});
  const other=cmd('preview',{text:'请点评',order:[identity(b)]});
  assert.equal(other.calls,1);
  assert.equal(other.targets[0].materials.length,6);
  assert.throws(()=>cmd('preview',{text:'越权',order:['unknown']}),/有效席位/);
  assert.throws(()=>cmd('preview',{text:'重复',order:[identity(b),identity(b)]}),/连续/);
});
test('我要插话保留当前答复但暂停下一席，重开后把插话与未读原话合并，只按新顺序继续',async t=>{
  const {cmd,items,calls,choose,restart}=setup(t);
  items.push({...items[0],id:randomUUID()});
  choose(items);
  const [a,b,c]=items.map(identity);
  const original=cmd('preview',{text:'讨论原题'});
  cmd('send',{token:original.token});
  calls[0].finish('最初提案');await step();
  const state=cmd('pause');
  assert(state.pausing && state.active);
  assert(!calls[1].signal.aborted);
  assert.throws(()=>cmd('preview',{text:'太早'}),/尚未停下/);
  calls[1].finish('这里有个反例');await step();
  assert.equal(calls.length,2);
  assert(!cmd('status').active);
  restart();
  const {budget}=cmd('status');
  assert.deepEqual(budget.paused.order,[c,a]);
  assert.equal(budget.used,2);
  assert.throws(()=>cmd('send',{token:original.token}),/重新核对/);
  const review=cmd('preview',{continueId:budget.id,text:'先回应反例',order:[a,c],close:false});
  assert.deepEqual(review.targets[0].materials.map(m=>m.正文),['这里有个反例','先回应反例']);
  assert.equal(calls.length,2);
  cmd('send',{token:review.token});
  assert.equal(identity(calls[2].item),a);
  assert.match(calls[2].prompt,/这里有个反例/);
  assert.match(calls[2].prompt,/先回应反例/);
  assert(!calls[2].prompt.includes('最初提案'));
  calls[2].finish('接受这个反例');await step();
  assert.equal(identity(calls[3].item),c);
  assert.equal(calls[3].kind,'response');
  assert.equal(calls[3].prompt.match(/先回应反例/g).length,1);
  calls[3].finish('补充');await step();
  const done=cmd('status');
  assert.equal(done.budget.used,4);
  assert.equal(done.budget.paused,undefined);
  assert.equal(done.budget.counts[b],1);
  assert.equal(done.posts.filter(p=>p.kind==='interjection').length,1);
  assert.equal(cmd('minutes').length,1);
  assert.equal(calls.length,4);
});
test('自然接话无需填写顺序和预算，开场轮换，引用不扩大名单，预览不消耗次数',async t=>{
  const {cmd,items,choose,calls}=setup(t);
  items.push({...items[0],id:randomUUID()});
  choose(items);
  const [a,b,c]=items.map(identity);
  const preview=extra=>cmd('preview',{text:'先看看这项方案',strategy:'auto',...extra});
  const first=preview();
  assert.deepEqual(first.order,[a,b,c]);
  assert.equal(first.autoLead,true);
  assert.equal(first.calls,30);
  assert.equal(first.budget.perSeat,30);
  assert.equal(first.budget.roundMinutes,60);
  assert.throws(()=>cmd('preview',{text:'固定',strategy:'fixed',autoLead:true}),/自动选首席/);
  assert.throws(()=>preview({autoLead:'true'}),/自动选首席/);
  const selected=preview({order:[c,a],autoLead:true});
  assert.deepEqual(selected.order,[a,c]);
  assert.deepEqual(selected.targets.map(row=>row.key),[a,c]);
  assert.equal(calls.length,0);
  cmd('send',{token:selected.token,acceptAuto:true});
  for(const text of ['建议静默','同意静默','补充提示','提醒已完整\n【议】补充 | 夜航提示 | 已解决',
      '这项已核实\n【议】支持 | 夜航提示 | 已解决']) {
    calls.at(-1).finish(text);await step();
  }
  const end=cmd('status');
  assert.ok(!end.active && !end.pending);
  assert.equal(end.budget.used,5);
  assert.equal(end.budget.counts[a],3);
  assert.ok(!end.budget.counts[b]);
  assert.match(end.phase,/已解决/);
  assert.equal(end.budget.again.autoLead,true);
  const more=cmd('preview',{strategy:'auto',continueId:end.budget.id,expectedUsed:5,extend:25});
  assert.equal(more.calls,25);
  assert.equal(more.budget.limit,30);
  assert.equal(more.budget.perSeat,30);
  assert.equal(more.budget.deadline,end.budget.deadline);
  assert.throws(()=>cmd('send',{token:more.token,acceptAuto:true}),/续聊/);
  assert.equal(preview({order:[a,c],autoLead:true}).order[0],c);
  assert.equal(preview({order:[c,a],autoLead:true,quotes:[2]}).order[0],a);
  assert.deepEqual(preview({order:[b,c],autoLead:true,quotes:[2]}).order,[b,c]);
  assert.equal(preview({order:[a,c],limit:5,perSeat:2}).order[0],a);
  assert.deepEqual(cmd('status').budget,end.budget);
  assert.equal(calls.length,5);
});

test('自动选首席暂停后不让上一席自答，沿用旧时限、次数与每席限制',async t=>{
  const {cmd,calls,items}=setup(t);
  const [a,b]=items.map(identity);
  const initial=cmd('preview',{text:'先看规则',strategy:'auto',limit:5,perSeat:3,roundMinutes:10});
  cmd('send',{token:initial.token,acceptAuto:true});
  cmd('pause');
  calls[0].finish('暂时只给建议');await step();
  const {budget}=cmd('status');
  const after=cmd('preview',{strategy:'auto',autoLead:true,continueId:budget.id,order:[a,b]});
  assert.equal(after.order[0],b);
  assert.equal(after.budget.limit,5);
  assert.equal(after.budget.perSeat,3);
  assert.equal(after.budget.deadline,budget.deadline);
  assert.equal(after.calls,4);
  assert.equal(calls.length,1);
  assert.deepEqual(cmd('status').budget,budget);
});

test('自动接话仅凭当次令牌和明确确认起步，先核对名单内所有原会话和队列',async t=>{
  const {cmd,items,calls,wire}=setup(t);
  const [a,b]=items.map(identity);
  const plan={text:'下一位',strategy:'auto',order:[b,a],limit:8,perSeat:2};
  assert.equal(cmd('health').scheduling.auto,true);
  for(const bad of [{order:[a]},{order:[b,a,b]},{order:[b,'X']},{limit:1},
    {history:'selected'},{work:{}},{pauseEach:true},{close:true}])
    assert.throws(()=>cmd('preview',{...plan,...bad}));
  wire.pin=s=>s.harness==='codex'?{writer:'active'}:{};
  wire.checkQueue=()=>{};
  const show=()=>cmd('preview',plan);
  const v=show();
  assert.equal(v.auto,true);
  assert.equal(v.calls,4);
  assert.deepEqual(v.targets.map(s=>s.route),['sidecar','queue']);
  assert.throws(()=>cmd('send',{token:v.token,acceptQueue:true}),/自动接话/);
  assert.throws(()=>cmd('send',{token:v.token,acceptQueue:true,acceptAuto:true}),/重新核对/);
  assert.throws(()=>cmd('send',{token:show().token,acceptAuto:true}),/队列/);
  const old=show();
  wire.pin=()=>({version:2});
  assert.throws(()=>cmd('send',{token:old.token,acceptAuto:true,acceptQueue:true}),/新活动/);
  assert.equal(calls.length,0);
  assert.equal(cmd('status').budget,undefined);
});

test('自动模式按身份在名单内接话，限定增量、单席与总数，收尾后只展示核实结果',async t=>{
  const {cmd,items,choose,calls,db}=setup(t);
  items.push({...items[0],id:randomUUID()});
  choose(items);
  const [a,b,c]=items.map(identity);
  const plan=cmd('preview',{text:'开题',strategy:'auto',order:[c,a],limit:6,perSeat:2});
  assert.equal(plan.calls,4);
  assert.deepEqual(plan.targets.map(s=>s.key),[c,a]);
  cmd('send',{token:plan.token,acceptAuto:true});
  for(const [i,key] of [c,a,c,a].entries()) {
    assert.equal(identity(calls[i].item),key);
    assert.deepEqual(calls[i].included,[[1],[1,2],[3],[4]][i]);
    assert.match(calls[i].prompt,/自动接话/);
    checkAutoPrompt(calls[i].prompt);
    calls[i].finish(['先发\n【建议下一席】2','介绍方案\n【议】提案 | 路线 | 待讨论',
      '采纳\n【议】依赖 #3 | 路线 | 待讨论','归纳'][i]);
    await step();
  }
  const end=cmd('status');
  assert.equal(calls.length,4);
  assert.deepEqual(end.budget.counts,{[a]:2,[c]:2});
  assert.ok(!end.active && !end.pending && !end.budget.paused && !end.budget.counts[b]);
  const obs=cmd('observe');
  assert.match(obs.summary,/#2 后.*自动选择.*后续有其他席位引用推进/);
  assert.ok(!db.prepare('SELECT data FROM session_tables WHERE peer=?').get(end.peer).data.includes('自动选择'));
});

test('同桌自动接话连续三轮，留题与后续引用各改变一次选席，旧正文不补发',async t=>{
  const {cmd,items,choose,calls}=setup(t);
  items.push({...items[0],id:randomUUID()});
  choose(items);
  const [a,b,c]=items.map(identity);
  for(const [i,answers] of [
    ['开场','夜航需要照明\n**留待讨论** 夜航 · 想讨论续航','同意'],
    ['新焦点\n【议】补充 | 夜航 | 待讨论','检查电量\n【议】提案 | 电量 | 待讨论',
      '用这个值算续航\n【议】依赖 #7 | 电量 | 待讨论'],
    ['重开\n【议】补充 | 电量 | 待讨论','实测后报告','记录']
  ].entries()) {
    const p=cmd('preview',{text:'新问题'+i,strategy:'auto',limit:3,perSeat:1,
      order:i?[c,a,b]:[a,b,c],history:'current'});
    cmd('send',{token:p.token,acceptAuto:true});
    for(const [j,answer] of answers.entries()) {
      const call=calls[i*3+j];
      assert.equal(identity(call.item),(i?[c,b,a]:[a,b,c])[j]);
      assert.ok(call.included.every(n=>n>=i*4+1));
      call.finish(answer);
      await step();
    }
    assert.equal(cmd('status').budget.used,3);
  }
  const copy=cmd('copy',{title:'空白新桌'});
  assert.equal(copy.posts.length,0);
  assert.ok(!cmd('observe').summary);
});

test('自动接话只考虑已准入的席位，连续复读可以在预算充足时提前停止',async t=>{
  const {cmd,items,choose,calls}=setup(t);
  items.push({...items[0],id:randomUUID()});
  choose(items);
  const [a,b]=items.map(identity);
  const v=cmd('preview',{text:'重复',strategy:'auto',order:[a,b],limit:10,perSeat:5});
  cmd('send',{token:v.token,acceptAuto:true});
  for(let i=0;i<3;i++) {
    calls[i].finish('这就是我们的唯一意见');await step();
  }
  assert.match(cmd('status').phase,/重复/);
  assert.equal(calls.length,3);
});

test('重开后旧轮缺收件证明，仅沿用公开留题，不以残缺的引用猜测原作者',async t=>{
  const {cmd,items,choose,calls,restart}=setup(t);
  items.push({...items[0],id:randomUUID()});
  choose(items);
  const [a,b,c]=items.map(identity);
  const plan=cmd('preview',{text:'上一轮',order:[b,a,c],limit:3});
  cmd('send',{token:plan.token});
  for(const m of ['来源\n【议】提案 | 夜航 | 待讨论\n【留题】风向 | 另聊',
    '采用\n【议】依赖 #2 | 夜航 | 待讨论','反例\n【议】质疑 #2 | 夜航 | 待核验']) {
    calls.at(-1).finish(m);await step();
  }
  restart();
  const begin=cmd('preview',{strategy:'dynamic',order:[c],text:'回访',limit:5});
  cmd('send',{token:begin.token});
  calls[3].finish('现在聊夜航\n【议】补充 | 夜航 | 待讨论');await step();
  assert.equal(cmd('observe').seat,cmd('status').selected[0].label);
  const next=cmd('preview',{strategy:'dynamic',order:[c],text:'再问风向',continueId:5});
  cmd('send',{token:next.token});
  calls[4].finish('改聊风向\n【议】补充 | 风向 | 待讨论');await step();
  assert.equal(cmd('observe').seat,cmd('status').selected[1].label);
});

test('自动发言中途暂停和插话必须重新预览，重启不保留授权',async t=>{
  const {cmd,items,calls,restart,wire}=setup(t);
  const [a,b]=items.map(identity);
  const v=cmd('preview',{text:'暂停测试',strategy:'auto',limit:4});
  cmd('send',{token:v.token,acceptAuto:true});
  assert.ok(cmd('status').canPause);
  cmd('pause');
  calls[0].finish('不要替我批准');await step();
  assert.equal(calls.length,1);
  restart();
  const {budget}=cmd('status');
  assert.equal(budget.paused.auto,true);
  assert.deepEqual(budget.paused.order,[b,a]);
  assert.throws(()=>cmd('preview',{continueId:budget.id}),/重新指定/);
  const resume=()=>cmd('preview',{continueId:budget.id,text:'换方向',strategy:'auto',order:[b,a]});
  assert.equal(resume().calls,3);
  assert.throws(()=>cmd('send',{token:resume().token}),/自动接话/);
  cmd('send',{token:resume().token,acceptAuto:true});
  assert.match(calls[1].prompt,/换方向/);
  wire.blocked=s=>s.harness==='agy'; // A real, unresolved Sidecar reservation.
  cmd('stop');
  calls[1].finish('迟到答复');await step();
  assert.ok(cmd('status').pending);
  wire.blocked=()=>false;
  cmd('recover');await step();
  assert.ok(!cmd('status').pending);
  assert.equal(calls.length,2);
  assert.equal(cmd('status').budget.used,2);
});

test('自动接话遇到重复待拍板、后席变化、过长消息和不明回执均停止',async t=>{
  for(const cause of ['decision','pin','length','pending']) {
    const {cmd,calls,wire}=setup(t);
    const p=cmd('preview',{strategy:'auto',text:'本题',limit:4,perSeat:2});
    cmd('send',{token:p.token,acceptAuto:true});
    if(cause==='pin') wire.version++;
    if(cause==='pending') calls[0].fail(new Error('暂时无法核对'));
    else calls[0].finish(cause==='length'?'长'.repeat(12000):'由你决定\n【议】提案 | 方向 | 待拍板');
    await step();
    if(cause==='decision') {
      calls[1].finish('请决定\n**补充 · 方向待拍板**');await step();
      assert.match(cmd('status').phase,/拍板/);
    }
    assert.equal(calls.length,cause==='decision'?2:1);
    assert.equal(cmd('status').active,false);
    assert.equal(cmd('status').pending,cause==='pending');
    if(cause==='pending') {cmd('recover');await step();assert.equal(calls.length,1);}
  }
});

// Use only the simulated wire. A second preview is a fresh grant over the
// same public topic, never another user message or a reset of read cursors.
async function autoPair({cmd,calls},options={},replies=['先给出两个方向','选择其中一个方案']) {
  const p=cmd('preview',{text:'本轮议题',strategy:'auto',limit:2,perSeat:1,...options});
  cmd('send',{token:p.token,acceptAuto:true,acceptQueue:p.targets.some(r=>r.route==='queue')});
  for(const reply of replies) {
    calls.at(-1).finish(reply);
    await step();
  }
  assert.equal(cmd('status').active,false);
  return cmd('status').budget;
}
const extendRound=(b,extend=2)=>({strategy:'auto',continueId:b.id,expectedUsed:b.used,extend});
const confirmExtension=token=>({token,acceptAuto:true,acceptExtension:true});

test('重开再聊时旧质疑的收件证据不全，不能把局部共识当作整轮已解决',async t=>{
  const {cmd,items,choose,calls,restart}=setup(t);
  items.push({...items[0],id:randomUUID()});
  choose(items);
  const first=cmd('preview',{text:'路线和颜色',strategy:'auto',history:'current',limit:3,perSeat:3});
  cmd('send',{token:first.token,acceptAuto:true});
  for(const text of ['走南线。\n【议】提案 | 路线 | 待讨论','用蓝色。\n【议】提案 | 颜色 | 待讨论',
    '南线已关。\n【议】质疑 #2 | 路线 | 待讨论']) {
    calls.at(-1).finish(text);await step();
  }
  assert.deepEqual(calls[2].included,[1,2,3]);
  assert.equal(cmd('status').posts.at(-1).replyTo,3);
  restart();
  const next=cmd('preview',extendRound(cmd('status').budget,3));
  cmd('send',confirmExtension(next.token));
  for(const text of ['蓝色够用。\n【议】支持 | 颜色 | 已解决','库存已核实。\n【议】支持 | 颜色 | 已解决']) {
    calls.at(-1).finish(text);await step();
  }
  assert.equal(calls.length,6);
  calls[5].finish('路线还需要处理。');await step();
});

test('再聊从最后一席的新质疑开始，请被质疑者接话，缺原名单的旧记录不推断参与范围',async t=>{
  const {cmd,items,choose,calls,restart,db}=setup(t);
  items.push({...items[0],id:randomUUID()});
  choose(items);
  const start=cmd('preview',{text:'校对简报',strategy:'auto',limit:3,perSeat:2});
  cmd('send',{token:start.token,acceptAuto:true});
  for(const text of ['保留附件\n【议】提案 | 附件 | 待讨论','原样发送\n【议】依赖 #2 | 附件 | 待讨论',
    '附件还有旧图\n【议】质疑 #3 | 附件 | 待讨论']) {
    calls.at(-1).finish(text);await step();
  }
  assert.equal(calls[2].item.id,items[2].id);
  assert.match(calls[2].prompt,/可直接认可/);
  checkAutoPrompt(calls[2].prompt);
  const state=cmd('status');
  assert.match(state.phase,/首次发言/);
  const request=extendRound(state.budget);
  const next=cmd('preview',request);
  assert.equal(next.order[0],identity(items[1]));
  assert.equal(next.budget.perSeat,2);
  cmd('send',confirmExtension(next.token));
  assert.deepEqual(calls[3].included,[4]);
  assert.match(calls[3].prompt,/回应刚才的质疑/);
  calls[3].finish('换成新图\n【议】修正 #4 | 附件 | 待讨论');await step();
  calls[4].finish('附件已核实');await step();
  checkAutoPrompt(calls[3].prompt);
  assert.match(calls[3].prompt,/用户已确认续聊/);
  assert.match(cmd('status').phase,/本轮已用 5\/5 次 · 本次续聊已用 2\/2 次。已到本轮次数上限/);
  const following=extendRound(cmd('status').budget);
  db.prepare("UPDATE session_tables SET data=json_remove(data,'$.budget.again') WHERE peer=?").run(state.peer);
  restart();
  assert.throws(()=>cmd('preview',following));
  assert.equal(calls.length,5);
});

test('自动接话回应质疑后让未发言席参与，保留其后回应机会',async t=>{
  const {cmd,items,choose,calls}=setup(t);
  items.push({...items[0],id:randomUUID()});
  choose(items);
  const p=cmd('preview',{strategy:'auto',text:'如何安排班车？',limit:6,perSeat:3});
  cmd('send',{token:p.token,acceptAuto:true});
  for(const [i,reply] of [
    '早班只停一站\n【议】提案 | 站点 | 待讨论',
    '这样会漏掉北门\n**质疑 #2 · 站点待讨论**',
    '加上北门\n**修正 #3 · 站点待讨论**',
    '需核对首班车时间','确定班次','整理接驳安排'
  ].entries()) {
    if(i<4) assert.equal(calls[i].item.id,items[[0,1,0,2][i]].id);
    if(i===4) assert.ok(calls[i].included.includes(5));
    calls[i].finish(reply);
    await step();
  }
  assert.equal(calls.length,6);
  assert.equal(cmd('status').active,false);
});

test('再聊重开仍按原名单续同一题，核对后才加次数，旧缺口和原期限不变',async t=>{
  const ctx=setup(t),{cmd,calls,items,choose,restart,reorder}=ctx;
  items.push({...items[0],id:randomUUID()});
  choose(items);
  const [a,b,c]=items.map(identity);
  cmd('send',{token:cmd('preview',{text:'旧题',order:[c]}).token});
  calls[0].finish('旧记录');await step();
  const original=await autoPair(ctx,{order:[b,a],history:'current',roundMinutes:30});
  assert.deepEqual(original.again.order,[b,a]);
  assert.equal(original.again.mode,'topic');
  assert.equal(original.again.through,5);
  const request=extendRound(original);
  const discarded=cmd('preview',request);
  assert.deepEqual(cmd('status').budget,original);
  restart();
  assert.throws(()=>cmd('send',confirmExtension(discarded.token)));
  reorder([items[2],items[0],items[1]]);
  const p=cmd('preview',request);
  assert.ok(p.auto && p.continuing && p.extension);
  assert.equal(p.calls,2);
  assert.deepEqual(p.order,[b,a]);
  assert.deepEqual(p.targets.map(s=>s.key),[b,a]);
  assert.deepEqual(p.targets.map(s=>s.materials.map(m=>m.number)),[[5],[]]);
  assert.deepEqual(p.targets.map(s=>s.deferred),[[1,2],[1,2]]);
  assert.equal(p.budget.limit,4);
  assert.equal(p.budget.perSeat,2);
  assert.equal(p.budget.deadline,original.deadline);
  assert.deepEqual(cmd('status').budget,original);
  assert.equal(calls.length,3);
  cmd('send',confirmExtension(p.token));
  assert.equal(cmd('status').budget.used,3);
  for(const [i,reply] of ['比较两个方案','补上最后一项'].entries()) {
    const call=calls[3+i];
    assert.equal(identity(call.item),p.order[i]);
    assert.deepEqual(call.included,[5+i]);
    assert.equal(call.inputNumber,null);
    assert.doesNotMatch(call.prompt,/旧题|旧记录|本轮议题/);
    call.finish(reply);await step();
  }
  assert.throws(()=>cmd('send',confirmExtension(p.token)));
  assert.throws(()=>cmd('preview',request));
  const {budget,posts}=cmd('status');
  assert.equal(budget.id,original.id);
  assert.equal(budget.used,4);
  assert.equal(budget.deadline,original.deadline);
  assert.deepEqual(budget.counts,{[b]:2,[a]:2});
  assert.equal(posts.filter(p=>p.author==='user').length,2);
  assert.equal(cmd('minutes').length,2);
  assert.equal(cmd('minutes')[1].entries.length,4);
  const one=cmd('preview',extendRound(budget,1));
  assert.equal(one.calls,1);
  cmd('send',confirmExtension(one.token));
  assert.equal(identity(calls[5].item),b);
  assert.deepEqual(calls[5].included,[7]);
  calls[5].finish('最后一次');await step();
  assert.equal(calls.length,6);
  assert.equal(cmd('status').budget.used,5);
  assert.equal(cmd('status').active,false);
});

test('8 次预算在第 3 次收口，确认再聊 2 次后，仅用户侧显示 4/8 和 1/2',async t=>{
  const {cmd,items,choose,calls,restart}=setup(t);
  items.push({...items[0],id:randomUUID()});
  choose(items);
  const start=cmd('preview',{strategy:'auto',text:'能否自动加预算？',limit:8,perSeat:3});
  cmd('send',{token:start.token,acceptAuto:true});
  assert.match(calls[0].prompt,/\*\*动作 · 关键词状态\*\*/);
  assert.doesNotMatch(calls[0].prompt,/【议】|【留题】/);
  for(const reply of ['仅用户可以。\n**提案 · 预算待讨论**','同意。\n**支持 #2 · 预算已解决**',
    '赞同原提案。\n**支持 #2 · 预算已解决**']) {
    calls.at(-1).finish(reply);await step();
  }
  const stopped=cmd('status');
  assert.match(stopped.phase,/3\/8 次。.*已解决/);
  assert.doesNotMatch(stopped.phase,/本次续聊/);
  const next=cmd('preview',extendRound(stopped.budget));
  assert.equal(next.calls,2);
  assert.equal(next.budget.limit,8);
  assert.equal(cmd('status').phase,stopped.phase);
  cmd('send',confirmExtension(next.token));
  const usage='本轮已用 4/8 次 · 本次续聊已用 1/2 次';
  const waiting=cmd('status').phase;
  calls[3].activity('等待原会话');
  const activity=cmd('status').phase;
  calls[3].finish('核验后维持原案。\n【议】支持 | 预算 | 已解决');await step();
  const done=cmd('status');
  assert.equal(calls.length,4);
  checkAutoPrompt(calls[3].prompt);
  assert.ok(waiting.includes(usage));
  assert.ok(activity.includes(usage));
  assert.ok(done.phase.includes(usage));
  assert.match(done.phase,/已解决/);
  assert.equal(done.budget.used,4);
  assert.equal(done.budget.limit,8);
  restart();
  assert.equal(cmd('status').phase,done.phase);
});

test('再聊从提前收口继续，只放行首步，新收口信号仍可停止且不恢复整个未用预算',async t=>{
  const ctx=setup(t),{cmd,calls}=ctx;
  const before=await autoPair(ctx,{limit:24,perSeat:12},[
    '选用蓝色\n【议】提案 | 配色 | 已解决',
    '确认蓝色\n【议】支持 #2 | 配色 | 已解决'
  ]);
  assert.equal(before.used,2);
  assert.match(cmd('status').phase,/已解决|收口/);
  const first=cmd('preview',extendRound(before,4));
  assert.equal(first.calls,4);
  assert.equal(first.budget.limit,24);
  assert.equal(first.budget.perSeat,12);
  cmd('send',confirmExtension(first.token));
  calls[2].finish('复核通过\n【议】支持 #3 | 配色 | 已解决');await step();
  assert.equal(cmd('status').active,false);
  assert.equal(calls.length,3);
  const next=cmd('preview',extendRound(cmd('status').budget));
  cmd('send',confirmExtension(next.token));
  for(const reply of ['另一个方向是深蓝','比较两者的明度']) {
    calls.at(-1).finish(reply);await step();
  }
  assert.equal(calls.length,5);
  assert.equal(cmd('status').active,false);
  assert.equal(cmd('status').budget.limit,24);
  checkAutoPrompt(calls[3].prompt);
  checkAutoPrompt(calls[4].prompt);
  assert.match(calls[4].prompt,/本轮收尾】[\s\S]*答完本轮结束/);
  assert.match(cmd('status').phase,/本轮已用 5\/24 次 · 本次续聊已用 2\/2 次。已到本次确认的续聊次数/);
});

test('再聊拒绝伪造轮次、名单、输入、补收范围和预算，预览过期及权限变化均不投递',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const ctx=queuedTable(t),{cmd,calls,wire}=ctx;
  const original=await autoPair(ctx,{history:'current'});
  const request=extendRound(original);
  for(const bad of [
    {strategy:'fixed'},{strategy:'dynamic'},{continueId:99},{expectedUsed:1},{expectedUsed:undefined},
    {order:original.again.order.toReversed()},{history:'all'},{text:'夹带一句'},{quote:1},{quotes:[1]},
    {work:{}},{limit:99},{perSeat:10},{roundMinutes:0},
    ...[0,-1,1.5,'2',true,Number.MAX_SAFE_INTEGER].map(extend=>({extend}))
  ]) assert.throws(()=>cmd('preview',{...request,...bad}),{code:'INVALID'});
  const preview=()=>cmd('preview',request);
  const approve=token=>({...confirmExtension(token),acceptQueue:true});
  for(const key of ['acceptAuto','acceptExtension','acceptQueue']) {
    const token=preview().token;
    assert.throws(()=>cmd('send',{...approve(token),[key]:false}),{code:'INVALID'});
    assert.throws(()=>cmd('send',approve(token)));
  }
  const stale=preview();
  wire.policy='changed';
  assert.throws(()=>cmd('send',approve(stale.token)),/新活动/);
  const expired=preview();
  t.mock.timers.tick(120001);
  assert.throws(()=>cmd('send',approve(expired.token)));
  t.mock.timers.tick(original.deadline-Date.now()-1000);
  const nearEnd=preview();
  t.mock.timers.tick(1000);
  assert.throws(()=>cmd('send',approve(nearEnd.token)));
  assert.throws(preview);
  assert.deepEqual(cmd('status').budget,original);
  assert.equal(calls.length,2);
});

test('再聊不能接管固定或动态顺序、已切换的模式、已改变的记录和缺席原会话',async t=>{
  for(const strategy of ['fixed','dynamic']) {
    const {cmd,calls,items}=setup(t);
    const p=cmd('preview',{strategy,text:'原题',order:items.map(identity),limit:4});
    cmd('send',{token:p.token});
    calls[0].finish('先说');await step();
    if(strategy==='fixed') {calls[1].finish('已回复');await step();}
    assert.throws(()=>cmd('preview',extendRound(cmd('status').budget)));
  }
  for(const change of ['chat','execute','decision','missing']) {
    const ctx=setup(t),{cmd,items,calls,restart}=ctx;
    const request=extendRound(await autoPair(ctx));
    const old=cmd('preview',request);
    if(change==='missing') {items.pop();restart();}
    else if(change==='decision') cmd('decide',{text:'新的决定',sources:[2]});
    else cmd('mode',{mode:change});
    assert.throws(()=>cmd('send',confirmExtension(old.token)));
    assert.throws(()=>cmd('preview',request));
    assert.equal(calls.length,2);
  }
});

test('再聊期间插话，暂停提示区分原轮和本次使用次数',async t=>{
  const ctx=setup(t),{cmd,calls}=ctx;
  const request=extendRound(await autoPair(ctx));
  cmd('send',confirmExtension(cmd('preview',request).token));
  cmd('pause');
  calls[2].finish('收到，等你补充');await step();
  const state=cmd('status');
  assert.match(state.phase,/已暂停.*本轮已用 3\/4 次 · 本次续聊已用 1\/2 次/);
  assert.equal(calls.length,3);
});

test('再聊投递中断或用户停止后只核对原回执，不能沿用旧授权或回收已用次数',async t=>{
  for(const stop of [false,true]) {
    const ctx=setup(t),{cmd,calls,restart}=ctx;
    const request=extendRound(await autoPair(ctx));
    cmd('send',confirmExtension(cmd('preview',request).token));
    if(stop) cmd('stop');
    calls[2].fail(new Error('模拟回执中断'));await step();
    const {budget,pending}=cmd('status');
    assert.match(cmd('status').phase,/请核对原会话.*本轮已用 3\/4 次 · 本次续聊已用 1\/2 次/);
    assert.ok(pending);
    assert.equal(budget.used,3);
    assert.ok(!budget.again);
    assert.throws(()=>cmd('preview',extendRound(budget)));
    restart();
    cmd('recover');await step();
    assert.equal(cmd('status').pending,false);
    assert.equal(cmd('status').budget.used,3);
    assert.throws(()=>cmd('preview',extendRound(budget)));
    assert.equal(calls.length,3);
  }
});

test('观察只读当前桌，不清预览，不触发引擎，不动顺序、回执或增量',async t=>{
  const {items,cmd,calls,wire,choose,reorder,db,restart}=setup(t);
  items.push({...items[0],id:randomUUID()});
  choose(items);
  assert.ok(cmd('observe').stop);
  assert.throws(()=>cmd('observe',{peer:'wrong'}),/打开/);
  const [a,b,c]=items.map(identity);
  const first=cmd('preview',{text:'第一轮',order:[a,b,c],strategy:'dynamic',limit:6,perSeat:2});
  cmd('send',{token:first.token});
  assert.ok(cmd('observe').stop);
  calls[0].finish('先核实\n【议】提案 | 进程 | 待讨论\n【建议下一席】3');
  await step();
  reorder([items[1],items[0],items[2]]);
  const before=cmd('status');
  const next=cmd('preview',{continueId:1,order:[b],strategy:'dynamic'});
  const dump=()=>db.prepare('SELECT data FROM session_tables').all();
  const snapshot=dump();
  const pin=wire.pin;
  wire.pin=()=>assert.fail('观察不应查原生会话');
  const obs=cmd('observe');
  wire.pin=pin;
  assert.equal(before.budget.paused.suggested,c);
  // An unsupported nomination remains a member's suggestion. V1 independently
  // chooses the first tied silent seat, without touching the pending preview.
  assert.equal(obs.seat,before.selected.find(x=>x.key===b).label);
  assert.deepEqual(obs.materials,[1,2]);
  assert.equal(obs.calls,1);
  assert.equal(obs.signals,1);
  assert.deepEqual(dump(),snapshot);
  assert.deepEqual(cmd('status').budget,before.budget);
  assert.equal(calls.length,1);
  cmd('send',{token:next.token});
  calls[1].finish('只看退出不行\n【议】质疑 #1 | 进程 | 待核验');
  await step();
  assert.equal(cmd('observe').invalid,0);
  assert.equal(cmd('observe').signals,2);
  restart();
  assert.equal(cmd('observe').invalid,1); // replyTo #2 is the only proof retained on disk.
  assert.equal(calls.length,2);
  cmd('finish',{continueId:1});
  assert.ok(cmd('observe').stop);
  assert.throws(()=>cmd('preview',{text:'不能使用',strategy:'smart'}),/尚未接入/);
});
test('观察不向只发本次输入的轮次补历史，也不把其他任务的定向材料当公开标记',async t=>{
  const {cmd,calls,items,db,restart}=setup(t);
  const first=cmd('preview',{text:'测试',order:items.map(identity),history:'selected',strategy:'dynamic'});
  cmd('send',{token:first.token});
  calls[0].finish('发言');await step();
  assert.match(cmd('observe').reason,/本次输入/);
  const table=JSON.parse(db.prepare('SELECT data FROM session_tables').get().data);
  const save=()=>{
    db.prepare('UPDATE session_tables SET data=?').run(JSON.stringify(table));
    restart();
  };
  table.budget.history='all';save();
  const baseline=cmd('observe');
  assert.equal(baseline.stop,false);
  for(const flags of [{private:true},{withdrawn:true}])
    table.posts.push({author:identity(items[1]),text:'私下内容\n【议】质疑 #2 | X | 待核验',...flags});
  save();
  assert.deepEqual(cmd('observe'),baseline);
  table.budget.deadline=1;save();
  assert.match(cmd('observe').reason,/时限/);
});
test('动态预览只核对本次一席，建议按发送时座次解释，不会自行发出或继承同意',async t=>{
  const {items,cmd,calls,choose,wire,restart,reorder}=setup(t);
  items.push({...items[0],id:randomUUID()});
  choose(items);
  const [a,b,c]=items.map(identity);
  wire.connected=false;
  const first=cmd('preview',{text:'一次一席',pauseEach:true});
  assert.equal(first.calls,1);
  assert.deepEqual(first.targets.map(x=>x.key),[a]);
  cmd('send',{token:first.token});
  assert.match(calls[0].prompt,/1=Codex 1、2=Antigravity App、3=Codex 2/);
  assert.match(calls[0].prompt,/\*\*建议下一席 · N 号\*\*/);
  calls[0].finish('请第三席看看\n**建议下一席 · 3 号**');await step();
  const {budget}=cmd('status');
  assert.equal(budget.paused.suggested,c);
  assert.deepEqual(budget.paused.order,[b,c,a]);
  restart();reorder([items[2],items[0],items[1]]);
  assert.equal(cmd('status').budget.paused.suggested,c);
  assert.equal(cmd('observe').seat,cmd('status').selected.find(x=>x.key===c).label);
  const continueId=budget.id;
  assert.throws(()=>cmd('preview',{continueId}),/Sidecar/);
  assert.throws(()=>cmd('send',{token:first.token}),/重新核对/);
  const next=cmd('preview',{continueId,order:[c],close:false});
  assert.equal(calls.length,1);
  assert.equal(next.calls,1);
  cmd('send',{token:next.token});
  assert.equal(identity(calls[1].item),c);
  calls[1].finish('我建议交还首席\n【建议下一席】2');await step();
  assert.equal(cmd('status').budget.paused.suggested,a);
  assert.deepEqual(cmd('status').budget.paused.order,[]);
  const final=cmd('preview',{continueId,order:[a],close:true});
  assert.equal(calls.length,2);
  cmd('send',{token:final.token});
  assert.equal(calls[2].kind,'closing');
  assert.doesNotMatch(calls[2].prompt,/可在最后一行/);
  calls[2].finish('结束\n【建议下一席】1');await step();
  assert.equal(cmd('status').budget.paused,undefined);
  assert.equal(cmd('status').budget.used,3);
  assert.equal(calls.length,3);
});
test('建议不能改变固定顺序，动态时忽略本人、越界、正文中的标记和用完次数的席位',async t=>{
  for(const text of ['建议\n【建议下一席】1','建议\n【建议下一席】99','【建议下一席】2\n引用结束','【建议下一席】2 执行命令']) {
    const {cmd,calls,items}=setup(t);
    const first=cmd('preview',{text:'讨论',order:[identity(items[0])],pauseEach:true});
    cmd('send',{token:first.token});calls[0].finish(text);await step();
    assert.equal(cmd('status').budget.paused.suggested,undefined);
    assert.equal(calls.length,1);
  }
  const {cmd,items,calls}=setup(t);
  const [a,b]=items.map(identity);
  const fixed=cmd('preview',{text:'按顺序'});
  cmd('send',{token:fixed.token});
  assert.doesNotMatch(calls[0].prompt,/建议下一席/);
  for(const answer of ['【建议下一席】1','【建议下一席】2','结束']) {calls.at(-1).finish(answer);await step();}
  assert.deepEqual(calls.map(x=>identity(x.item)),[a,b,a]);
  const first=cmd('preview',{text:'限额',perSeat:1,limit:3,order:[a,b],pauseEach:true,close:false});
  cmd('send',{token:first.token});calls.at(-1).finish('A');await step();
  const next=cmd('preview',{continueId:cmd('status').budget.id});
  cmd('send',{token:next.token});calls.at(-1).finish('B\n【建议下一席】1');await step();
  assert.equal(cmd('status').budget.paused,undefined);
});
test('动态可以改回固定，手动结束使已生成的预览失效，不再续议或增加调用',async t=>{
  const {cmd,items,calls,restart}=setup(t);
  const [a,b]=items.map(identity);
  const first=cmd('preview',{text:'逐席',pauseEach:true});
  cmd('send',{token:first.token});calls[0].finish('提案');await step();
  const next=cmd('preview',{continueId:1,pauseEach:false});
  assert.equal(next.calls,2);
  cmd('send',{token:next.token});
  for(const reply of ['意见','收尾']) {calls.at(-1).finish(reply);await step();}
  assert.equal(cmd('status').budget.paused,undefined);
  const again=cmd('preview',{text:'又一轮',order:[a],pauseEach:true});
  cmd('send',{token:again.token});calls.at(-1).finish('回答');await step();
  const continueId=cmd('status').budget.id;
  const stale=cmd('preview',{continueId,order:[b]});
  assert.throws(()=>cmd('finish',{continueId:1}),/本轮/);
  cmd('finish',{continueId});
  assert.throws(()=>cmd('send',{token:stale.token}),/重新核对/);
  restart();
  assert.equal(cmd('status').budget.paused,undefined);
  assert.throws(()=>cmd('preview',{continueId,order:[b],text:'追问'}),/结束/);
  assert.equal(calls.length,4);
});
test('逐席暂停不轮询，不必填无意义插话，最后一棒可指定他人，超时不继续',async t=>{
  const {cmd,calls,items,db,restart}=setup(t);
  const [a,b]=items.map(identity);
  let review=cmd('preview',{order:[a,b,a],pauseEach:true,text:'测试'});
  cmd('send',{token:review.token});
  calls[0].finish('提案');await step();
  assert.equal(calls.length,1);
  const {id,paused,deadline}=cmd('status').budget;
  assert.deepEqual(paused.order,[b,a]);
  assert.throws(()=>cmd('preview',{continueId:id,order:[a]}),/没有新材料/);
  review=cmd('preview',{continueId:id,order:[b],close:true,pauseEach:true});
  cmd('send',{token:review.token});
  assert.equal(calls[1].kind,'closing');
  assert.equal(calls[1].prompt.match(/测试桌/g).length,1);
  calls[1].finish('【共识】同意');await step();
  assert.equal(calls.length,2);
  assert.equal(cmd('status').budget.deadline,deadline);
  assert.equal(cmd('status').posts.length,3);
  db.exec("UPDATE session_tables SET data=json_set(data,'$.budget.deadline',1)");
  restart();
  assert.throws(()=>cmd('preview',{continueId:id,order:[a],text:'不能续期'}),/十分钟/);
  assert.equal(calls.length,2);
});
test('两种顺序的整轮时限仅接受菜单值，未选择时仍为十分钟',t=>{
  const {cmd,calls}=setup(t);
  for(const strategy of ['fixed','dynamic']) {
    const preview=opts=>cmd('preview',{text:'时限',strategy,...opts});
    for(const roundMinutes of [undefined,null,10,30,60,0])
      assert.equal(preview({roundMinutes}).budget.roundMinutes,roundMinutes??10);
    for(const roundMinutes of ['0','30',false,-1,0.5,15,120,{}])
      assert.throws(()=>preview({roundMinutes}),{code:'INVALID'});
  }
  assert.equal(calls.length,0);
});
test('动态从首次确认起计时，暂停重开不续期，预览仍有效时整轮到期也不能发',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const {cmd,calls,restart}=setup(t);
  const first=cmd('preview',{text:'时限',strategy:'dynamic',roundMinutes:30});
  t.mock.timers.tick(5000);
  cmd('send',{token:first.token});
  const {id,deadline}=cmd('status').budget;
  assert.equal(deadline,Date.now()+30*60000);
  calls[0].finish('第一席');await step();
  t.mock.timers.tick(30*60000-1000);
  restart();
  const resume=opts=>cmd('preview',{continueId:id,...opts});
  for(const roundMinutes of [0,10,60]) assert.throws(()=>resume({roundMinutes}),{code:'INVALID'});
  const next=resume();
  assert.equal(next.budget.deadline,deadline);
  assert.equal(next.budget.roundMinutes,30);
  t.mock.timers.tick(1000);
  assert.throws(()=>cmd('send',{token:next.token}),{code:'INVALID'});
  assert.throws(()=>resume(),{code:'INVALID'});
  assert.equal(cmd('status').budget.used,1);
  assert.equal(calls.length,1);
});
test('不限整轮时可跨小时续谈和切换顺序，重开不恢复已用的总次数与单席额度',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const {cmd,calls,items,restart}=setup(t);
  const [a,b]=items.map(identity);
  const first=cmd('preview',{text:'慢聊',order:[a,b],strategy:'dynamic',roundMinutes:0,limit:2,perSeat:1});
  cmd('send',{token:first.token});
  calls[0].finish('第一席');await step();
  t.mock.timers.tick(90*60000);
  restart();
  const {id,deadline,roundMinutes,paused}=cmd('status').budget;
  assert.equal(deadline,null);
  assert.equal(roundMinutes,0);
  assert.deepEqual(paused.order,[b]);
  const next={continueId:id,text:'追问',strategy:'fixed',limit:99,perSeat:99};
  assert.throws(()=>cmd('preview',{...next,order:[a]}),/单席/);
  const review=cmd('preview',next);
  assert.equal(review.budget.deadline,null);
  cmd('send',{token:review.token});
  calls[1].finish('第二席');await step();
  assert.throws(()=>cmd('preview',{...next,order:[a]}),/总次数/);
  assert.equal(calls.length,2);
});
test('旧暂停记录缺少时限选项，仍沿用已有十分钟截止时间',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const {cmd,calls,db,restart}=setup(t);
  const first=cmd('preview',{text:'旧版',strategy:'dynamic'});
  cmd('send',{token:first.token});
  calls[0].finish('第一席');await step();
  const {id,deadline}=cmd('status').budget;
  assert.equal(deadline,Date.now()+600000);
  db.exec("UPDATE session_tables SET data=json_remove(data,'$.budget.roundMinutes')");
  t.mock.timers.tick(590000);
  restart();
  assert.throws(()=>cmd('preview',{continueId:id,roundMinutes:0}),{code:'INVALID'});
  assert.equal(cmd('preview',{continueId:id}).budget.deadline,deadline);
  t.mock.timers.tick(10000);
  assert.throws(()=>cmd('preview',{continueId:id}),{code:'INVALID'});
  assert.equal(calls.length,1);
});
test('不改安排的暂停续议与连续讨论逐席同文、同序、同角色（32 种组合）',async t=>{
  async function run(history,quote,pauseAt,reload) {
    const {items,choose,cmd,calls,restart}=setup(t);
    items.push({...items[0],id:randomUUID()});
    choose(items);
    const [a,b,c]=items.map(identity);
    for(let i=0;i<5;i++) {
      const {token}=cmd('preview',{text:'旧题'+i,order:[b],close:i===3});
      cmd('send',{token});
      calls.at(-1).finish('旧答'+i);await step();
    }
    const preview=cmd('preview',{text:'本轮',history,quote,order:[a,b,c,a]});
    cmd('send',{token:preview.token});
    for(let i=1;i<=4;i++) {
      if(i===pauseAt) cmd('pause');
      calls.at(-1).finish('答复'+i);await step();
      if(i===pauseAt) {
        if(reload) restart();
        const {budget}=cmd('status');
        assert.equal(budget.history,history);
        const next=cmd('preview',{continueId:budget.id});
        assert.deepEqual(next.order,[a,b,c,a].slice(i));
        cmd('send',{token:next.token});
      }
    }
    assert.equal(cmd('status').budget.used,4);
    assert.deepEqual(calls.at(-1).included,[13,14],'收尾不能扩大首轮预览的历史范围');
    const turns=calls.slice(5);
    assert.equal(new Set(turns.map(call=>call.messageId)).size,turns.length);
    return turns.map(call=>{
      assert(!call.prompt.includes(call.messageId));
      return [call.kind,call.prompt,call.included];
    });
  }
  for(const history of ['all','recent','closing','current']) for(const quote of [null,2]) {
    const baseline=await run(history,quote);
    for(const pauseAt of [1,2]) for(const reload of [false,true]) {
      assert.deepEqual(await run(history,quote,pauseAt,reload),baseline,
        JSON.stringify({history,quote,pauseAt,reload}));
    }
  }
});
test('插话带新引用不会冲掉原问题的引用，收件后不重复附带，显式切换范围需新预览',async t=>{
  const {items,cmd,calls,restart}=setup(t);
  const [a,b]=items.map(identity);
  const first=cmd('preview',{text:'背景',order:[a]});
  cmd('send',{token:first.token});
  calls.at(-1).finish('原话');await step();
  const pre=cmd('preview',{text:'讨论',quote:2,history:'current',pauseEach:true});
  cmd('send',{token:pre.token});
  calls.at(-1).finish('首答');await step();
  restart();
  const continueId=cmd('status').budget.id;
  const wider=cmd('preview',{continueId,history:'all'});
  assert.deepEqual(wider.targets[0].materials.map(x=>x.number),[1,2,3,4]);
  const next=cmd('preview',{continueId,text:'补充',quote:1,pauseEach:false});
  assert.deepEqual(next.order,[b,a]);
  assert.deepEqual(next.targets[0].materials.map(x=>x.number),[1,2,3,4,5]);
  assert.deepEqual(next.targets[1].materials.map(x=>x.number),[1,5]);
  cmd('send',{token:next.token});
  assert.deepEqual(calls.at(-1).included,[1,2,3,4,5]);
  calls.at(-1).finish('回应');await step();
  assert.deepEqual(calls.at(-1).included,[1,5,6]);
  calls.at(-1).finish('收尾');await step();
  assert.equal(cmd('status').budget.used,3);
});
test('最近八条以各席预览为准，连续第二次接话不会卷入更早的旧发言',async t=>{
  const {cmd,items,calls}=setup(t);
  const [a,b]=items.map(identity);
  for(let i=0;i<5;i++) {
    const {token}=cmd('preview',{text:'历史'+i,order:[b]});
    cmd('send',{token});calls.at(-1).finish('回答'+i);await step();
  }
  const review=cmd('preview',{text:'讨论',order:[a,b,a],history:'recent'});
  assert.deepEqual(review.targets[0].deferred,[1,2]);
  cmd('send',{token:review.token});
  for(const reply of ['提案','反驳','收尾']) {calls.at(-1).finish(reply);await step();}
  assert.deepEqual(calls.at(-1).included,[13]);
  assert.deepEqual(cmd('preview',{text:'新议题',order:[a]}).targets[0].materials.map(r=>r.number),[1,2,15]);
});
test('续议沿用原期限和双重调用上限，重开不刷新，收件不确定也占用一次',async t=>{
  const {cmd,calls,items,restart}=setup(t);
  const [a,b]=items.map(identity);
  const first=cmd('preview',{text:'请回答',order:[a],limit:2,perSeat:1});
  cmd('send',{token:first.token});
  const budget=cmd('status').budget;
  assert.equal(budget.used,1);
  restart();
  calls[0].finish('过时');await step();
  cmd('recover');await step();
  const next={text:'补充',continueId:budget.id,limit:999,perSeat:999};
  assert.throws(()=>cmd('preview',{...next,order:[a]}),/单席/);
  assert.throws(()=>cmd('preview',{...next,order:[b,a]}),/总次数/);
  const preview=cmd('preview',{...next,order:[b]});
  assert.equal(preview.budget.deadline,budget.deadline);
  assert.equal(preview.budget.perSeat,1);
  cmd('send',{token:preview.token});
  calls[1].finish('已收到补充');await step();
  assert.throws(()=>cmd('preview',{...next,order:[a]}),/总次数/);
  assert.equal(cmd('status').budget.used,2);
  assert.equal(cmd('minutes').length,1);
  assert.equal(calls.length,2);
});
test('超过八条的缺口跨重启保留，选择最近八条并引用一条，后续只补遗漏',async t=>{
  const {cmd,items,calls,restart}=setup(t);
  const [a,b]=items.map(identity);
  for(let i=0;i<6;i++) {
    const {token}=cmd('preview',{text:'题'+i,order:[a]});
    cmd('send',{token});
    calls[i].finish('答'+i);await step();
  }
  const preview=cmd('preview',{text:'请回应',order:[b],history:'recent',quote:2});
  assert.deepEqual(preview.targets[0].deferred,[1,3,4]);
  assert.deepEqual(preview.targets[0].materials.map(m=>m.number),[2,5,6,7,8,9,10,11,12,13]);
  cmd('send',{token:preview.token});
  assert.match(calls[6].prompt,/#2 Codex\n答0/);
  assert.equal(calls[6].prompt.match(/答0/g).length,1);
  calls[6].finish('我看过了');await step();
  restart();
  const next=cmd('preview',{text:'继续',order:[b]});
  assert.deepEqual(next.targets[0].materials.map(m=>m.number),[1,3,4,15]);
  cmd('send',{token:next.token});
  calls[7].finish('齐了');await step();
  assert.equal(cmd('preview',{text:'下一题',order:[b]}).targets[0].materials.length,1);
  assert.throws(()=>cmd('preview',{text:'引用',quote:99}),/引用/);
});
test('收尾原话生成本地纪要，按需只补收结论，不额外唤醒席位',async t=>{
  const {cmd,calls,items,send,restart}=setup(t);
  send('怎么做');
  const closing='【共识】先试\n【分歧】渠道\n【待办】联调\n【待定】发布时间';
  for(const [i,text] of ['提案甲','有疑问',closing].entries()) {
    calls[i].finish(text);await step();
  }
  restart();
  const summary=cmd('minutes')[0];
  assert.deepEqual(summary.entries.map(x=>x.label),['提案','回应','共识','分歧','待办','待定']);
  assert.equal(summary.entries.at(-1).number,4);
  assert.equal(summary.entries.at(-1).text,'发布时间');
  const [a,b]=items.map(identity);
  const {token}=cmd('preview',{text:'另一话题',order:[a]});
  cmd('send',{token});calls[3].finish('插入的回答');await step();
  const pre=cmd('preview',{text:'请继续',order:[b],history:'closing'});
  assert.deepEqual(pre.targets[0].materials.map(m=>m.正文),[closing,'请继续']);
  assert.deepEqual(pre.targets[0].deferred,[5,6]);
  assert.equal(calls.length,4);
});
test('缩小补收范围后仍能定位超长缺口，放弃待核对也不会把缺口一起丢掉',async t=>{
  const {cmd,items,calls,send,restart}=setup(t);
  send('旧题');
  calls[0].finish('长'.repeat(12100));await step();
  const b=identity(items[1]);
  assert.match(cmd('status').phase,/#2/);
  const preview=cmd('preview',{text:'仅本次',history:'current',order:[b]});
  assert.deepEqual(preview.targets[0].deferred,[1,2]);
  cmd('send',{token:preview.token});
  assert(!calls[1].prompt.includes('旧题'));
  restart();
  calls[1].finish('迟到');await step();
  cmd('dismiss',{checked:cmd('inspect').id});
  assert.throws(()=>cmd('preview',{text:'补齐',order:[b]}),/12000/);
  assert.deepEqual(cmd('preview',{text:'试试',history:'current',order:[b]}).targets[0].deferred,[1,2]);
});
test('五席按预览发言六次，纯 Codex 桌可在反重力离线时使用，重复或未接入的席位拒绝',async t=>{
  const {cmd,choose,calls,send,items,wire}=setup(t);
  const {engines}=cmd('list');
  assert.deepEqual(engines.filter(e=>e.ready).map(e=>e.id),['codex','agy']);
  assert.deepEqual(engines.filter(e=>!e.ready).map(e=>e.id),['cc','opencode','dsh']);
  const a=items[0];
  const seats=[a,...Array.from({length:4},()=>({...a,id:randomUUID()}))];
  const unknown={...a,harness:'cc',id:randomUUID()};
  items.push(...seats.slice(1),unknown);
  assert.throws(()=>choose([a,a]),/重复/);
  assert.throws(()=>choose([a,unknown]),/暂未接入/);
  assert.throws(()=>new SessionWire(a.cwd).pin(unknown),/暂未接入/);
  wire.connected=false;
  choose(seats);
  assert.equal(cmd('preview',{text:'问'}).calls,6);
  send('问');
  for (let i=0;i<6;i++) {
    assert.equal(calls[i].item.id,seats[i%5].id);
    calls[i].finish('回复'+i);
    await step();
  }
  assert.equal(calls.length,6);
  assert.equal(cmd('status').active,false);
  assert.match(cmd('status').phase,/6\/6/);
});
test('反重力可首发再收尾，另一条同引擎会话独立补收，确认后变动中间席位会停止',async t=>{
  const {cmd,choose,calls,wire,items,send}=setup(t);
  const [a,b]=items,c={...b,id:randomUUID()};
  items.push(c);
  const versions=new Map();
  wire.pin=s=>({version:versions.get(s.id)??1});
  choose([b,c,a]);
  send('议题');
  for(const [i,s] of [b,c,a,b].entries()) {
    assert.equal(calls[i].item.id,s.id);
    versions.set(s.id,i+2);
    calls[i].finish('意见'+i);
    await step();
  }
  assert.equal(cmd('status').active,false);
  assert.deepEqual(cmd('preview',{text:'新题'}).targets[1].materials.map(m=>m.正文),['意见2','意见3','新题']);
  send('新题');
  versions.set(c.id,10);
  calls.at(-1).finish('新提案');await step();
  assert.equal(calls.length,5);
  assert.match(cmd('status').phase,/Antigravity App 2 原会话有新活动/);
});
test('第三席排队也要明确同意，重排后的迟到回执只归原席，不能接着跑',async t=>{
  const {cmd,choose,reorder,calls,items,wire,restart}=setup(t);
  const [a,b]=items, c={...a,id:randomUUID()};
  items.push(c);
  wire.pin=s=>s.id===c.id?{writer:[1,22],held:true}:{};
  wire.checkQueue=()=>{};
  choose([b,a,c]);
  const preview=()=>cmd('preview',{text:'新议题'});
  const offer=preview();
  assert.deepEqual(offer.targets.map(x=>x.route),['sidecar','exec','queue']);
  assert.throws(()=>cmd('send',{token:offer.token}),/权限/);
  cmd('send',{token:preview().token,acceptQueue:true});
  calls[0].finish('乙提案');await step();
  calls[1].finish('甲回应');await step();
  const {messageId}=calls[2];
  restart();
  reorder([c,b,a]);
  calls[2].finish('旧进程迟到的回复');
  await step();
  assert.equal(cmd('inspect').id,messageId);
  assert.equal(cmd('inspect').recipient,'Codex 2');
  cmd('recover');await step();
  assert.equal(cmd('status').posts.at(-1).speaker,'Codex 2');
  assert.equal(calls.length,3);
  assert.deepEqual(preview().targets[0].materials.map(x=>x.正文),['新议题']);
});
test('A 版双人桌和待核对投递保持原编号，反向选座仍能按原席位恢复',async t=>{
  const {cmd,reorder,items,db,restart}=setup(t);
  const [codex,agy]=items,peer='table-'+digest(items.map(identity)),messageId=randomUUID();
  const legacy={peer,codex,agy,read:{codex:2,agy:3},posts:[
    {author:'user',text:'旧题'},{author:'codex',text:'提案',to:'user'},{author:'agy',text:'反例',to:'codex'}],
    pending:{peer,messageId,item:codex,step:2,prompt:'原投递指纹',route:'queue',queueId:randomUUID()}};
  db.prepare('INSERT INTO session_tables VALUES (?,?)').run(peer,JSON.stringify(legacy));
  assert(cmd('recent').some(t=>t.peer===peer && t.status==='待核对'));
  const table=cmd('open',{peer});
  assert.equal(table.peer,peer);
  assert.equal(table.posts[1].speaker,'Codex');
  assert.equal(cmd('inspect').prompt,legacy.pending.prompt);
  assert.equal(cmd('inspect').queueId,legacy.pending.queueId);
  assert.deepEqual(JSON.parse(db.prepare('SELECT data FROM session_tables WHERE peer=?').get(peer).data),legacy);
  reorder([agy,codex]);
  cmd('recover');await step();
  reorder([codex,agy]);
  restart();
  assert.equal(cmd('status').posts.length,4);
  assert.equal(cmd('status').posts.at(-1).speaker,'Codex');
  assert.deepEqual(cmd('preview',{text:'新题'}).targets.map(x=>x.materials.map(m=>m.正文)),
    [['新题'],['已核实的回复','新题']]);
});
test('原会话只接收各自未读的材料，三次后即停，重新开桌保持位置',async t=>{
  const {cmd,calls,send,restart}=setup(t);
  send('原始议题');
  assert.equal(calls[0].item.harness,'codex');
  const long='完整提案'+'文'.repeat(2600)+'结尾';
  calls[0].finish(long);
  await step();
  assert.equal(calls[1].item.harness,'agy');
  assert(calls[1].prompt.includes(long));
  assert(calls[1].prompt.includes('原始议题'));
  calls[1].finish('不同意见');
  await step();
  assert.equal(calls[2].item.harness,'codex');
  assert(calls[2].prompt.includes('不同意见'));
  assert(!calls[2].prompt.includes('完整提案') && !calls[2].prompt.includes('原始议题'));
  calls[2].finish('@全体 继续讨论');
  await step();
  assert.equal(calls.length,3);
  assert.equal(cmd('status').active,false);
  restart();
  assert.equal(cmd('status').posts.length,4);
  const preview=cmd('preview',{text:'追问'});
  assert.deepEqual(preview.targets[0].materials.map(x=>x.正文),['追问']);
  assert.deepEqual(preview.targets[1].materials.map(x=>x.正文),['@全体 继续讨论','追问']);
});
test('拒绝错误绑定、离线、过期预览及无授权重放',async t=>{
  const {cmd,wire,calls}=setup(t);
  assert.throws(()=>cmd('create',{codex:'任意ID',agy:'其他会话'}),/请选择/);
  assert.throws(()=>cmd('send',{token:'猜测'}),/重新核对/);
  wire.connected=false;
  assert.throws(()=>cmd('preview',{text:'题目'}),/未连接/);
  wire.connected=true;
  const preview=cmd('preview',{text:'题目'});
  wire.version++;
  assert.throws(()=>cmd('send',{token:preview.token}),/新活动/);
  assert.throws(()=>cmd('send',{token:preview.token}),/重新核对/);
  assert.equal(calls.length,0);
});
test('叫停后迟到的结果不能接话，人工核对后新问题不会重送旧问题',async t=>{
  const {cmd,calls,send}=setup(t);
  send('原消息');
  cmd('stop');
  assert(calls[0].signal.aborted);
  calls[0].finish('迟到');
  await step();
  assert.equal(calls.length,1);
  assert.equal(cmd('status').posts.length,1);
  assert.throws(()=>send('第二次'),/回执/);
  const {id}=cmd('inspect');
  assert.throws(()=>cmd('dismiss',{checked:'wrong'}),/核对/);
  assert.equal(cmd('dismiss',{checked:id}).draft,'原消息');
  assert.deepEqual(cmd('preview',{text:'新问题'}).targets[1].materials.map(x=>x.正文),['新问题']);
  send('新问题');
  assert(!calls[1].prompt.includes('原消息'));
  calls[1].fail(new Error('演示中断'));
  await step();
});
test('崩溃重开只核对回执，不接着跑，不重复调用',async t=>{
  const {cmd,calls,send,restart}=setup(t);
  send('题目');
  restart();
  assert.equal(cmd('status').pending,true);
  calls[0].finish('旧进程结果');
  await step();
  assert.equal(cmd('status').posts.length,1);
  cmd('recover');
  await step();
  assert.equal(cmd('status').posts[1].text,'已核实的回复');
  assert.equal(calls.length,1);
  assert.throws(()=>cmd('recover'),/没有待核对/);
});
test('旧版在首段压缩后绑定的 Codex 席位，升级后可核对原回执，不重复投递或换绑',async t=>{
  const {items,cmd,choose,restart,calls}=setup(t);
  const home=items[0].cwd,id=items[0].id,dir=path.join(home,'sessions');
  fs.mkdirSync(dir);
  const base=path.join(dir,'rollout-day-'+id);
  const segment=()=>base+'_'+randomUUID()+'.jsonl',file=segment();
  const content=(cwd=home)=>JSON.stringify({type:'session_meta',payload:{id,session_id:id,cwd}})+'\n';
  fs.writeFileSync(base+'.jsonl.zst',zstdCompressSync(content()));
  fs.writeFileSync(file,content());
  const activate=target=>{
    const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY,archived INTEGER,rollout_path TEXT)');
      db.prepare('INSERT OR REPLACE INTO threads VALUES (?,0,?)').run(id,target);
    } finally {db.close();}
  };
  activate(file);
  const index=()=>codexIndex(home,process.execPath)[0];
  const current=index();
  assert.equal(current.originFile,base+'.jsonl');
  items[0]={...current,originFile:undefined};
  const key=identity(items[0]),peer=choose(items).peer;
  const token=cmd('members.preview',{action:'register',key,name:'原联系人'}).token;
  const card=cmd('members.apply',{token,confirmed:true}).cards[0];
  const p=cmd('preview',{text:'待核对样本',order:[key]});
  cmd('send',{token:p.token,acceptQueue:true});
  await step();
  assert.equal(calls.length,1);
  items[0]=current;
  restart();
  assert.equal(cmd('status').readOnly,false);
  assert.ok(cmd('status').pending);
  assert.deepEqual(cmd('members.list').cards,[card]);
  assert.equal(cmd('status').peer,peer);
  cmd('recover');
  await step();
  assert.ok(!cmd('status').pending);
  const catalog=()=>cmd('list').items.filter(s=>s.id===id);
  assert.deepEqual(catalog().map(s=>[s.key,s.label]),[[key,card.name]]);
  const next=segment();
  fs.writeFileSync(next,content());
  activate(next);
  items[0]=index();
  assert.equal(catalog()[0].key,key);
  fs.writeFileSync(file+'.zst',zstdCompressSync(content()));
  fs.unlinkSync(file);
  items[0]=index();
  restart();
  assert.equal(cmd('status').readOnly,false);
  assert.equal(catalog()[0].key,key);
  cmd('create',{title:'升级后新桌',seats:[key,identity(items[1])]});
  assert.equal(cmd('members.list').seats[key].id,card.id);
  fs.writeFileSync(next,content(dir));
  items[0]=index();
  restart();
  assert.ok(cmd('status').readOnly);
  fs.writeFileSync(next,content());
  fs.unlinkSync(file+'.zst');
  items[0]=index();
  restart();
  assert.ok(cmd('status').readOnly);
  assert.equal(calls.length,1);
});

test('Codex 跨日切段并压缩首段后，通讯录、旧桌和新桌仍认同一人，旧投递不能跟着换段',t=>{
  const {items,cmd,choose,restart,calls}=setup(t);
  const home=items[0].cwd,id=items[0].id,dir=path.join(home,'sessions');
  const log=(day,suffix='')=>path.join(dir,day,'rollout-'+day+'-'+id+suffix+'.jsonl');
  const first=log('01'),second=log('02','_'+randomUUID()),third=log('03','_'+randomUUID());
  const write=(file,cwd=home)=> {
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id,session_id:id,cwd}})+'\n'+
      JSON.stringify({type:'event_msg',payload:{type:'task_complete'}})+'\n');
  };
  const list=()=>codexIndex(home,process.execPath);
  write(first);
  items[0]=list()[0];
  const key=identity(items[0]),peer=choose(items,'分段前').peer;
  const {token}=cmd('members.preview',{action:'register',key,name:'老搭档'});
  const card=cmd('members.apply',{token,confirmed:true}).cards[0];
  const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY,archived INTEGER,rollout_path TEXT)');
    write(second);
    db.prepare('INSERT INTO threads VALUES (?,0,?)').run(id,second);
    fs.writeFileSync(first+'.zst',zstdCompressSync(fs.readFileSync(first)));
    assert.equal(identity(list()[0]),key); // Both names can exist during compression.
    fs.unlinkSync(first);
    const [current]=list();
    assert.equal(current.problem,undefined);
    assert.equal(current.file,second);
    assert.equal(current.originFile,first);
    assert.equal(identity(current),key);
    pinCodex(current);
    write(third);
    db.prepare('UPDATE threads SET rollout_path=?').run(third);
    assert.throws(()=>pinCodex(current),/分段/);
    fs.writeFileSync(second+'.zst',zstdCompressSync(fs.readFileSync(second)));
    fs.unlinkSync(second);
    assert.equal(list().length,1);
    items[0]=list()[0];
    assert.equal(items[0].file,third);
    assert.equal(identity(items[0]),key);
    restart();
    assert.equal(cmd('status').peer,peer);
    const checkBinding=()=>{
      const book=cmd('members.list');
      assert.deepEqual(book.cards,[card]);
      assert.equal(book.seats[key].id,card.id);
      assert.equal(cmd('list').items.find(x=>x.key===key)?.label,card.name);
    };
    checkBinding();
    choose(items,'分段后');
    checkBinding();
    assert.equal(calls.length,0);
    write(third,dir);
    assert.notEqual(identity(list()[0]),key);
    write(third);
    const other=log('04')+'.zst';
    fs.mkdirSync(path.dirname(other));
    fs.copyFileSync(first+'.zst',other);
    assert.match(list()[0].problem,/分段/);
    fs.unlinkSync(other);
    fs.writeFileSync(first+'.zst','not an archive');
    assert.match(list()[0].problem,/分段/);
    fs.unlinkSync(third);
    assert.deepEqual(list(),[]);
  } finally {db.close();}
});
test('Codex 只取官方索引指向的分段，保持旧桌身份，切段后旧预览失效',t=>{
  const home=temp(t),dir=path.join(home,'sessions'),id=randomUUID(),cwd=home;
  fs.mkdirSync(dir);
  const base=path.join(dir,'rollout-test-'+id+'.jsonl');
  const segment=base.replace('.jsonl','_'+randomUUID()+'.jsonl');
  const content=who=>JSON.stringify({type:'session_meta',payload:{id:who,session_id:who,cwd}})+'\n'+
    JSON.stringify({type:'event_msg',payload:{type:'task_complete'}})+'\n';
  fs.writeFileSync(base,content(id));
  const list=()=>codexIndex(home,process.execPath);
  const original=identity(list()[0]);
  fs.writeFileSync(segment,content(id));
  assert.equal(list().length,1);
  assert.match(list()[0].problem,/索引/);
  const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY,archived INTEGER,rollout_path TEXT)');
    db.prepare('INSERT INTO threads VALUES (?,0,?)').run(id,segment);
    const [current]=list();
    assert.equal(current.file,segment);
    assert.equal(current.id,id);
    assert.equal(identity(current),original);
    assert.equal(current.problem,undefined);
    pinCodex(current);
    fs.writeFileSync(segment,content(randomUUID()));
    assert.match(list()[0].problem,/编号不符/);
    db.prepare('UPDATE threads SET rollout_path=?').run(base);
    assert.throws(()=>pinCodex(current),/分段/);
    assert.match(list()[0].problem,/分段/);
  } finally {db.close();}
});
function codexWal(t,source='state_5.sqlite') {
  const home=temp(t),id=randomUUID(),dir=path.join(home,'sessions'),state=path.join(home,source);
  fs.mkdirSync(dir);
  const base=path.join(dir,'rollout-test-'+id);
  const segment=()=>base+'_'+randomUUID()+'.jsonl',first=segment(),second=segment();
  for(const file of [base+'.jsonl',first,second]) fs.writeFileSync(file,
    JSON.stringify({type:'session_meta',payload:{id,cwd:home}})+'\n'+
    JSON.stringify({type:'event_msg',payload:{type:'task_complete'}})+'\n');
  const db=new DatabaseSync(state);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;'+
    'CREATE TABLE threads(id TEXT PRIMARY KEY,archived INTEGER,rollout_path TEXT); PRAGMA wal_checkpoint(TRUNCATE)');
  db.prepare('INSERT INTO threads VALUES (?,0,?)').run(id,first);
  const index=()=>codexIndex(home,process.execPath)[0];
  return {home,state,db,index,first,second};
}
test('Codex WAL · 新登记的分段未写回主库时可识别，不触发检查点',t=>{
  const {db,state,index,first}=codexWal(t);
  try {
    const main=fs.readFileSync(state),wal=fs.readFileSync(state+'-wal');
    assert.ok(wal.length);
    const item=index();
    assert.equal(item.problem,undefined);
    assert.equal(item.file,first);
    pinCodex(item);
    assert.deepEqual(fs.readFileSync(state),main);
    assert.deepEqual(fs.readFileSync(state+'-wal'),wal);
  } finally {db.close();}
});
test('Codex WAL · 切段只看已提交的版本，旧读者保留原快照，归档后旧席失效',t=>{
  const {db,state,index,first,second}=codexWal(t);
  const reader=new DatabaseSync(state,{readOnly:true});
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const original=index(),switchTo=db.prepare('UPDATE threads SET rollout_path=?');
    reader.exec('BEGIN');
    const snapshot=()=>reader.prepare('SELECT rollout_path FROM threads WHERE archived=0').get()?.rollout_path;
    assert.equal(snapshot(),first);
    db.exec('BEGIN IMMEDIATE');
    switchTo.run(second);
    assert.equal(index().file,first);
    pinCodex(original);
    db.exec('ROLLBACK');
    assert.equal(index().file,first);
    switchTo.run(second);
    assert.throws(()=>pinCodex(original),/分段/);
    const current=index();
    assert.equal(current.file,second);
    assert.equal(identity(current),identity(original));
    pinCodex(current);
    db.exec('UPDATE threads SET archived=1');
    assert.ok(index().problem);
    assert.throws(()=>pinCodex(current));
    assert.equal(snapshot(),first);
    reader.exec('COMMIT');
    assert.equal(snapshot(),undefined);
  } finally {reader.close();db.close();}
});
test('Codex WAL · 缺少共享内存文件时不认主库的旧登记，也不创建文件',t=>{
  const {db,home,state,index}=codexWal(t,'source.sqlite');
  const target=path.join(home,'state_5.sqlite');
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); UPDATE threads SET archived=1');
    // Copy the quiescent pair. Never remove an active writer's shared memory.
    for(const suffix of ['','-wal']) fs.copyFileSync(state+suffix,target+suffix);
  } finally {db.close();}
  const wal=fs.readFileSync(target+'-wal');
  assert.ok(wal.length);
  assert.ok(index().problem);
  assert.equal(fs.existsSync(target+'-shm'),false);
  assert.deepEqual(fs.readFileSync(target+'-wal'),wal);
});
test('Codex WAL · 干净关闭后仍能核对分段，不遗留日志或共享内存文件',t=>{
  const {db,state,index,first}=codexWal(t);
  db.close();
  const sidecars=()=>['-wal','-shm'].filter(s=>fs.existsSync(state+s));
  assert.deepEqual(sidecars(),[]);
  const current=index();
  assert.equal(current.file,first);
  pinCodex(current);
  assert.deepEqual(sidecars(),[]);
});
test('Codex 回滚日志 · PERSIST 保留日志时只读核对，不读取未提交的分段',t=>{
  const {db,state,index,first,second}=codexWal(t);
  try {
    db.exec('PRAGMA journal_mode=PERSIST; BEGIN IMMEDIATE');
    db.prepare('UPDATE threads SET rollout_path=?').run(second);
    assert.equal(index().file,first);
    db.exec('COMMIT');
  } finally {db.close();}
  const log=fs.readFileSync(state+'-journal');
  assert.ok(log.length);
  const item=index();
  assert.equal(item.file,second);
  pinCodex(item);
  assert.deepEqual(fs.readFileSync(state+'-journal'),log);
});
test('Codex 失败区分退出阶段，不回显原始日志或误报未登录',()=>{
  const msg=codexFailure('thread is locked password=private-value',1,false,false,false);
  assert.match(msg,/占用/);
  assert.match(msg,/退出码 1/);
  assert.doesNotMatch(msg,/private-value|登录/);
  assert.match(codexFailure('401 unauthorized',2,true,false,false),/身份验证/);
  assert.match(codexFailure('opaque',4,true,false,false),/本轮未完成/);
  assert.match(codexFailure('thread/resume failed: thread '+randomUUID()+' already has an active writer (code -32600)',1,false,false,false),/占用/);
});
test('原生写入者在空闲时仍可持有会话，接续前必须核对占用变化',async t=>{
  const home=temp(t),id=randomUUID(),dir=path.join(home,'sessions');
  fs.mkdirSync(dir);
  const file=path.join(dir,'rollout-test-'+id+'.jsonl');
  fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id,cwd:home}})+'\n'+
    JSON.stringify({type:'event_msg',payload:{type:'task_complete'}})+'\n');
  const [item]=codexIndex(home,process.execPath);
  const before=pinCodex(item);
  assert.equal(before.writer,null);
  const locks=path.join(home,'thread-writer-locks');
  fs.mkdirSync(locks);
  const lock=path.join(locks,id+'.lock');
  fs.writeFileSync(lock,'');
  const now=pinCodex(item);
  assert(now.writer);
  const resume=pin=>resumeCodex(item,pin,'test',new AbortController().signal,{exe:process.execPath});
  await assert.rejects(resume(before),/重新核对/);
  await assert.rejects(resume(now),/其他进程持有/);
  assert(fs.existsSync(lock));
});
function liveCodexLog(t) {
  const home=temp(t),id=randomUUID(),file=path.join(home,'rollout-test-'+id+'.jsonl');
  const locks=path.join(home,'thread-writer-locks');
  fs.mkdirSync(locks);
  const lock=path.join(locks,id+'.lock');
  fs.writeFileSync(lock,'');
  const read=fs.readSync,ino=fs.statSync(lock).ino;
  t.mock.method(fs,'readSync',(fd,buf,offset,count,pos)=>{
    if(count===1 && pos===0 && fs.fstatSync(fd).ino===ino)
      throw Object.assign(new Error('held'),{code:'EBUSY'});
    return read(fd,buf,offset,count,pos);
  });
  const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY,archived INTEGER,rollout_path TEXT)');
    db.prepare('INSERT INTO threads VALUES (?,0,?)').run(id,file);
  } finally {db.close();}
  const row=(type,payload)=>JSON.stringify({type,payload})+'\r\n';
  const previous=randomUUID(),turn=randomUUID();
  const event=(type,turn_id=turn)=>row('event_msg',{type,turn_id});
  const context=(extra={})=>row('turn_context',{turn_id:turn,cwd:home,model:'model-b',effort:'high',
    permission_profile:{type:'managed'},approval_policy:'on-request',...extra});
  const base=row('session_meta',{id,cwd:home})+event('task_started',previous)+
    context({turn_id:previous,model:'model-a'})+event('task_complete',previous);
  const pin=tail=>{
    fs.writeFileSync(file,base+tail);
    return pinCodex({file,home,cwd:home,id});
  };
  return {pin,row,context,event,previous,start:event('task_started'),end:event('task_complete')};
}
test('Codex 原生历史替换后可基于保留的末轮重新预览，旧回执不可复用',t=>{
  const home=temp(t),id=randomUUID(),file=path.join(home,'rollout-'+id+'.jsonl');
  const item={file,id,cwd:home},prompt='分工测试';
  const line=(type,payload)=>JSON.stringify({type,payload})+'\n';
  const turn=(key,answer)=>line('event_msg',{type:'task_started',turn_id:key})+
    line('turn_context',{turn_id:key,cwd:home,model:key})+
    line('event_msg',{type:'user_message',message:prompt})+
    line('event_msg',{type:'task_complete',turn_id:key,last_agent_message:answer});
  const kept=line('session_meta',{id,cwd:home})+turn('a','保留');
  fs.writeFileSync(file,kept+turn('b','撤回'));
  const old=pinCodex(item);
  assert.equal(old.model,'b');
  fs.writeFileSync(file,kept);
  assert.throws(()=>codexReceipt(item,old,prompt),/撤回/);
  const fresh=pinCodex(item);
  assert.equal(fresh.model,'a');
  fs.appendFileSync(file,turn('c','本次'));
  assert.equal(codexReceipt(item,fresh,prompt,false,'c',{sealing:true}),'本次');
  assert.throws(()=>codexReceipt(item,old,prompt),/撤回/);
  for(const type of ['thread_rolled_back','thread_reverted']) {
    const marker=line('event_msg',{type,num_turns:1});
    fs.writeFileSync(file,kept+turn('c','本次')+marker);
    assert.throws(()=>codexReceipt(item,fresh,prompt),/撤回/);
    assert.throws(()=>codexReceipt(item,fresh,prompt,false,'c',{sealing:true}),/撤回/);
    assert.throws(()=>pinCodex(item),/撤回/);
    fs.appendFileSync(file,turn('d','重新建立上下文'));
    assert.equal(pinCodex(item).model,'d');
    const direct=line('event_msg',{type:'task_started',turn_id:'e',turn_attribution:{turn_trigger:'composer'}})+
      line('event_msg',{type:'user_message',message:prompt});
    fs.writeFileSync(file,kept+direct);
    assert.equal(directCodexTurn(item),'e');
    fs.appendFileSync(file,marker);
    assert.equal(directCodexTurn(item),undefined);
    assert.throws(()=>codexHookTurn({item,pin:fresh,prompt}),/撤回/);
    fs.writeFileSync(file,kept+marker+turn('c','本次'));
    assert.throws(()=>codexReceipt(item,fresh,prompt),/撤回/);
  }
});

test('Codex 撤回标记不能让原进程借用已撤回轮次的模型和权限',t=>{
  const {pin,row,context,start,end}=liveCodexLog(t);
  const back=row('event_msg',{type:'thread_rolled_back',num_turns:1});
  assert.throws(()=>pin(start+context()+end+back),/撤回/);
  assert.equal(pin(back+start+context()+end).model,'model-b');
});

test('原进程上轮超过 1 MiB，跨块读取同轮模型和权限，支持长单行和中文边界',t=>{
  const {pin,row,context,start,end}=liveCodexLog(t);
  const expected=pin(start+context()+end);
  assert.equal(expected.held,true);
  assert.ok(expected.policy);
  const output=text=>row('response_item',{type:'function_call_output',output:text});
  const user=row('event_msg',{type:'item_completed',item:{type:'UserMessage'}});
  const long=output('长输出'.repeat(125000));
  const padding=1024*1024-Buffer.byteLength(output('')+end);
  for(const tail of [user+long,output('x'.repeat(padding)),output('x'.repeat(padding-16))]) {
    const actual=pin(start+context()+tail+end);
    assert.equal(actual.model,'model-b');
    assert.equal(actual.effort,'high');
    assert.equal(actual.policy,expected.policy);
  }
  assert.notEqual(pin(start+context({approval_policy:'never'})+long+end).policy,expected.policy);
});
test('原进程缺失或错配上下文不借前轮权限，忙碌和半行仍阻止投递',t=>{
  const {pin,context,event,previous,start,end}=liveCodexLog(t);
  for(const tail of [start+end,end]) assert.throws(()=>pin(tail),/未找到.*上下文/);
  assert.throws(()=>pin(start+context({turn_id:previous})+end),/轮次/);
  assert.throws(()=>pin(start+context({approval_policy:null})+end),/权限/);
  assert.throws(()=>pin(start+context({model:null})+end),/模型/);
  assert.throws(()=>pin(start+context({cwd:path.resolve('.')})+end),/工作区/);
  const valid=start+context()+end;
  for(const tail of [start,start+context(),event('user_message')])
    assert.throws(()=>pin(valid+tail),/正忙/);
  assert.throws(()=>pin(valid.trimEnd()),/尚未写完/);
  assert.equal(pin(start+context()+event('turn_aborted')).model,'model-b');
});
function queuedTable(t) {
  const ctx=setup(t),{wire}=ctx;
  wire.writer=[1,123];
  wire.policy='original';
  wire.checkQueue=()=>{};
  wire.pin=s=>s.harness==='codex'?{writer:wire.writer,held:!!wire.writer,policy:wire.policy}:{};
  ctx.preview=()=>ctx.cmd('preview',{text:'相同的问题'});
  ctx.queue=()=>ctx.cmd('send',{token:ctx.preview().token,acceptQueue:true});
  return ctx;
}
test('选桌记录每席投递范围，预览不改基线，原生水位不影响权限摘要，发起后仅更新获准席',async t=>{
  const {wire,cmd,items,calls,db,choose}=queuedTable(t);
  const [a,b]=items,c={...a,id:randomUUID()};
  items.push(c);
  const live={writer:[1,42],held:true,policy:'policy-one',model:'test-model',effort:'high'};
  wire.pin=s=>s.harness==='agy'?{step:wire.version}:{...live,size:wire.version,anchor:'msg-'+wire.version};
  const {peer,selected}=choose(items);
  const aKey=identity(a);
  const view=rows=>rows.map(({key,route,scopeStamp})=>({key,route,scopeStamp}));
  const current=()=>view(cmd('status').selected);
  const preview=()=>cmd('preview',{text:'下一题'});
  assert.deepEqual(selected.map(s=>s.route),['queue','sidecar','queue']);
  assert.equal(selected[1].scopeStamp,'sidecar');
  assert.match(selected[0].scopeStamp,/^[0-9a-f]{64}$/);
  wire.version++;
  assert.deepEqual(view(preview().targets),view(selected));
  for(const [field,value] of Object.entries({writer:[2,77],policy:'policy-two',model:'other',effort:'low'})) {
    const old=live[field];
    live[field]=value;
    assert.notEqual(preview().targets[0].scopeStamp,selected[0].scopeStamp);
    live[field]=old;
  }
  live.policy='policy-two';
  const stale=preview();
  assert.deepEqual(current(),view(selected));
  wire.version++;
  assert.throws(()=>cmd('send',{token:stale.token,acceptQueue:true}),/新活动/);
  assert.deepEqual(current(),view(selected));
  const reviewed=cmd('preview',{text:'只问第一席',order:[aKey]});
  const sent=cmd('send',{token:reviewed.token,acceptQueue:true});
  const expected=view([reviewed.targets[0],selected[1],selected[2]]);
  assert.deepEqual(view(sent.selected),expected);
  calls[0].finish('已答');await step();
  assert.deepEqual(current(),expected);
  assert.doesNotMatch(db.prepare('SELECT data FROM session_tables WHERE peer=?').get(peer).data,/scopeStamp/);
  live.writer=null;
  assert.equal(preview().targets[0].route,'exec');
  assert.deepEqual(current(),expected);
  assert.equal(cmd('open').selected[0].route,'exec');
});
test('换绑后按接任会话重新核实，发送最后检查失败不改变基线',async t=>{
  const {wire,cmd,items,calls,choose}=queuedTable(t);
  const [a,b]=items,c={...a,id:randomUUID()};
  items.push(c);
  const {selected}=choose([a,b]);
  const [key,target]=[a,c].map(identity);
  wire.pin=s=>s.id===c.id?{writer:null,model:'new'}:{};
  const change=cmd('members.preview',{action:'replace',key,target,history:'none'});
  cmd('members.apply',{token:change.token,confirmed:true});
  const current=()=>cmd('status').selected[0];
  const replacement=current();
  assert.equal(replacement.key,target);
  assert.equal(replacement.route,'exec');
  assert.notEqual(replacement.scopeStamp,selected[0].scopeStamp);
  let reads=0;
  wire.pin=()=>({writer:[1,8],held:true,policy:'changed',size:++reads>2?2:1});
  const review=cmd('preview',{text:'换绑之后',order:[target]});
  assert.equal(review.targets[0].route,'queue');
  cmd('send',{token:review.token,acceptQueue:true});
  await step();
  assert.match(cmd('status').phase,/新活动/);
  assert.deepEqual(current(),replacement);
  assert.equal(calls.length,0);
});
test('队列须单独确认，预览过期、投递路径和权限变化均不自动改投',async t=>{
  const {wire,cmd,calls,preview,queue}=queuedTable(t);
  wire.checkQueue=()=>{throw Error('不支持 queue');};
  assert.throws(preview,/不支持 queue/);
  wire.checkQueue=()=>{};
  const review=preview();
  assert.equal(review.targets[0].route,'queue');
  assert.throws(()=>cmd('send',{token:review.token}),/权限/);
  assert.throws(()=>cmd('send',{token:review.token,acceptQueue:true}),/重新核对/);
  const next=preview();
  wire.writer=null;
  assert.throws(()=>cmd('send',{token:next.token,acceptQueue:true}),/新活动/);
  assert.equal(calls.length,0);
  const direct=preview();
  assert.equal(direct.targets[0].route,'exec');
  wire.writer=[2,456];
  assert.throws(()=>cmd('send',{token:direct.token}),/新活动/);
  queue();
  wire.policy='changed';
  calls[0].finish('已回复');
  await step();
  assert.equal(calls.length,1);
  assert.match(cmd('status').phase,/权限/);
});
test('排队和接收不推进发言，停止后可跨重启核对，其他桌不能抢占或重投',async t=>{
  const {cmd,calls,queue,restart,items}=queuedTable(t);
  queue();
  const [job]=calls,queueId=randomUUID(),turn=randomUUID();
  assert.equal(job.route,'queue');
  assert(!job.prompt.includes(job.messageId));
  job.activity('已排队',{queueId});
  assert.equal(cmd('status').posts.length,1);
  assert.equal(calls.length,1);
  job.activity('已接收',{turn});
  cmd('stop');
  job.finish('迟到');
  await step();
  assert.match(cmd('status').phase,/无法撤回/);
  restart();
  const inspect=cmd('inspect');
  assert.equal(inspect.queueId,queueId);
  assert.equal(inspect.turn,turn);
  assert.equal(inspect.route,'queue');
  items.push({...items[1],id:randomUUID()});
  const original=cmd('status').peer;
  cmd('list');
  const other=cmd('create',{title:'测试副桌',seats:[identity(items[0]),identity(items[2])]});
  assert.throws(()=>cmd('preview',{peer:other.peer,text:'抢占'}),/另一张桌/);
  cmd('open',{peer:original});
  restart();
  cmd('recover');
  await step();
  assert.equal(calls.length,1);
  assert.equal(cmd('status').posts.length,2);
  assert.equal(cmd('status').pending,false);
});
test('重复议题的每笔排队投递有独立标记，回执不明不切换到独立进程',async t=>{
  const {queue,calls,cmd}=queuedTable(t);
  queue();
  calls[0].fail(Error('入队回执不明'));
  await step();
  assert.equal(cmd('status').pending,true);
  assert.throws(queue,/回执/);
  assert.equal(calls.length,1);
  cmd('dismiss',{checked:cmd('inspect').id});
  queue();
  assert.notEqual(calls[0].prompt,calls[1].prompt);
  assert.equal(calls[1].route,'queue');
  calls[1].fail(Error('中断'));
  await step();
});
test('核对队列来源、完整输入、会话、轮次和工作区，拒绝插话、同文多轮与半行',t=>{
  const home=temp(t),id=randomUUID(),queueId=randomUUID(),turn=randomUUID(),dir=path.join(home,'sessions');
  const ack='Queued message '+queueId+' for thread '+id+'.\n';
  assert.equal(queueAck(ack,id),queueId);
  assert.throws(()=>queueAck(ack,randomUUID()),/入队/);
  assert.throws(()=>queueAck(ack+ack,id),/入队/);
  fs.mkdirSync(dir);
  const file=path.join(dir,'rollout-test-'+id+'.jsonl');
  const row=(payload,type='event_msg')=>JSON.stringify({type,payload})+'\n';
  const base=row({id,cwd:home},'session_meta')+row({type:'task_complete'});
  fs.writeFileSync(file,base);
  const [item]=codexIndex(home,process.execPath),pin=pinCodex(item);
  const prompt='【'+randomUUID()+'】请讨论';
  const begin=row({type:'task_started',turn_attribution:{turn_trigger:'queue'},turn_id:turn});
  const context=row({turn_id:turn,cwd:home},'turn_context');
  const user=row({type:'item_completed',thread_id:id,turn_id:turn,
    item:{type:'UserMessage',id:randomUUID(),content:[{type:'text',text:prompt}]}});
  const end=row({type:'task_complete',turn_id:turn,last_agent_message:'答复'});
  const complete=begin+context+user+end;
  const read=(tail,expect=turn)=>{
    fs.writeFileSync(file,base+tail);
    return codexReceipt(item,pin,prompt,true,expect);
  };
  for(const bad of ['',begin,begin+context+user,complete.trimEnd(),complete+complete,complete+begin,
    complete.replace('queue','user'),complete.replace(id,randomUUID()),complete.replace('请讨论','请回应'),
    begin+context+user+user+end,begin+context+user+end.replace(turn,randomUUID()),
    begin+row({turn_id:turn,cwd:dir},'turn_context')+user+end]) assert.throws(()=>read(bad),/Codex/);
  assert.throws(()=>read(complete,randomUUID()),/轮次/);
  const failure=code=>row({type:'error',turn_id:turn,codex_error_info:code,message:'quota_exhausted'});
  assert.throws(()=>read(begin+context+user+failure('usage_limit_exceeded')),e=>e.code==='usage_limit_reached');
  assert.throws(()=>read(begin+context+user+failure('rate_limit')),e=>e.code!=='usage_limit_reached');
  assert.throws(()=>read(begin+context+user+user+failure('usage_limit_exceeded')),e=>e.code!=='usage_limit_reached');
  assert.equal(read(complete),'答复');
});
test('超出原会话输入上限时停止，不截掉增量或静默推进游标',async t=>{
  const {cmd,calls,send}=setup(t);
  send('题目');
  calls[0].finish('提案'.repeat(6100));
  await step();
  assert.match(cmd('status').phase,/12000/);
  assert.equal(calls.length,1);
  assert.throws(()=>cmd('preview',{text:'再问'}),/12000/);
});
test('反重力只接收匹配会话、工作区和来源的授权，签名不可重放',t=>{
  const cwd=temp(t),id=randomUUID(),peer='table-'+'b'.repeat(64);
  const item={id,harness:'agy',source:'desktop',cwd};
  const cfg={enabled:true,desktopRelay:{enabled:true,grants:[{sessionId:id,peer,workspace:cwd}]}};
  assert(allowedDesktop(cfg,peer,item));
  for (const change of [{cwd:cwd+'2'},{source:'cli'},{id:randomUUID()}])
    assert(!allowedDesktop(cfg,peer,{...item,...change}));
  const bridge=new DesktopBridge(),token=randomUUID(),nonce=Date.now()+'-'+randomUUID();
  const headers={'x-yuan-action':'claim','x-yuan-nonce':nonce,'x-yuan-proof':sign(token,nonce+'/claim')};
  assert.equal(bridge.poll('wrong',headers),null);
  assert(bridge.poll(token,headers));
  assert.equal(bridge.poll(token,headers),null);
});
function truncatedTurn(t) {
  const dir=temp(t),id=randomUUID(),brain=path.join(dir,'brain');
  const logs=path.join(brain,id,'.system_generated','logs');
  fs.mkdirSync(logs,{recursive:true});
  const file=path.join(logs,'transcript.jsonl'),full=path.join(logs,'transcript_full.jsonl');
  const write=(file,rows)=>fs.writeFileSync(file,rows.map(x=>JSON.stringify(x)+'\n').join(''));
  const row=(i,content)=>({step_index:i,created_at:'2026-01-01T00:00:0'+i+'Z',content,
    type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE'});
  const anchor=row(0,'原会话旧回复');
  write(file,[anchor]);
  const base=snapshot({desktopBrainDir:brain},id);
  const gap='字'.repeat(234)+'ab',text='甲'.repeat(680)+gap+'乙'.repeat(650);
  const user={...row(1,'<USER_REQUEST>\n'+text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n本机信息'),
    type:'USER_INPUT',source:'USER_EXPLICIT'};
  const answer={...row(2,'结论'+gap+'收尾'),thinking:'不公开'};
  const brief=r=>({...r,content:r.content.replace(gap,'\n<truncated 704 bytes>\n'),truncated_fields:['content']});
  const rewrite=rows=>write(full,rows);
  fs.appendFileSync(file,[brief(user),brief(answer)].map(r=>JSON.stringify(r)+'\n').join(''));
  return {text,base,full,anchor,user,answer,gap,rewrite};
}
test('反重力简版省略 704 字节时核对同一轮完整输入和最终答复，不能只比首尾或长度',t=>{
  const {base,text,anchor,user,answer,gap,rewrite}=truncatedTurn(t);
  rewrite([anchor,user,answer]);
  assert.equal(readTurn(base,text),answer.content);
  assert.throws(()=>readTurn(base,text.replace(gap,'另'.repeat(234)+'ab')),/不符/);
  rewrite([anchor,{...user,content:user.content.replace(gap,'另'.repeat(234)+'ab')},answer]);
  assert.throws(()=>readTurn(base,text),/不符/);
});
test('反重力缺少完整记录、跨轮错配、工具调用或完整文件出现新输入时拒绝确认',t=>{
  const {base,text,anchor,user,answer,gap,rewrite,full}=truncatedTurn(t);
  assert.throws(()=>readTurn(base,text),/完整记录/);
  for(const rows of [
    [anchor,user],
    [{...anchor,content:'另一条基线'},user,answer],
    [anchor,{...user,created_at:'其他时间'},answer],
    [anchor,user,{...answer,step_index:3}],
    [anchor,user,{...answer,content:answer.content.replace(gap,'少了')}],
    [anchor,user,{...answer,content:answer.content.replace('结论','修改')}],
    [anchor,user,{...answer,tool_calls:[{name:'private'}]}],
    [anchor,user,{...answer,truncated_fields:['content']}],
    [anchor,user,answer,{...user,step_index:3}]
  ]) {
    rewrite(rows);
    assert.throws(()=>readTurn(base,text),/完整记录/);
  }
  rewrite([anchor,user,answer]);
  fs.appendFileSync(full,'{"step_index":');
  assert.throws(()=>readTurn(base,text),/完整记录/);
});
test('旧版投递中断后从完整记录找回长输入和短收尾，失配时保留回执，匹配后只收一次',async t=>{
  const {base,text,anchor,user,answer,gap,rewrite}=truncatedTurn(t);
  const file=base.file,brain=path.resolve(file,'../../../..'),id=path.basename(path.resolve(file,'../../..'));
  const dir=path.dirname(brain),peer='table-'+'c'.repeat(64);
  const index=new DatabaseSync(path.join(dir,'conversation_summaries.db'));
  index.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT)');
  index.prepare('INSERT INTO conversation_summaries VALUES (?,?)').run(id,JSON.stringify([pathToFileURL(dir).href]));
  index.close();
  const cfg={enabled:true,dataDir:dir,desktopBrainDir:brain,desktopRelay:{enabled:true,grants:[{peer,sessionId:id,workspace:dir}]}};
  const item={id,cwd:dir,source:'desktop',harness:'agy'};
  const [savedAnchor,brief]=fs.readFileSync(file,'utf8').split('\n');
  fs.writeFileSync(file,savedAnchor+'\n');
  const sending=new DesktopBridge(),nonce=Date.now()+'-'+randomUUID(),token=randomUUID();
  let active=true;
  const running=sending.run(cfg,peer,item,text,()=>active,{messageId:'4',tick:5});
  await step();
  const claimed=sending.poll(token,{'x-yuan-action':'claim','x-yuan-nonce':nonce,'x-yuan-proof':sign(token,nonce+'/claim')});
  assert.equal(JSON.parse(claimed.payload).text,text);
  active=false;
  await assert.rejects(running,/可能已送达/);
  const closing={...answer,content:'完整收尾'};
  fs.appendFileSync(file,brief+'\n'+JSON.stringify(closing)+'\n');
  const received=[],bridge=new DesktopBridge();
  const recover=()=>bridge.recover(cfg,peer,item,()=>true,reply=>received.push(reply),5);
  rewrite([anchor,{...user,content:user.content.replace(gap,'X'.repeat(704))},closing]);
  await assert.rejects(recover(),/不符/);
  assert(bridge.pending(cfg,peer,item));
  assert.equal(received.length,0);
  rewrite([anchor,user,closing]);
  assert(await recover());
  assert.equal(await recover(),false);
  assert.deepEqual(received,['完整收尾']);
  assert(!bridge.pending(cfg,peer,item));
});
test('桌面接续只收录本轮最终答复，中断后只恢复一次，拒绝串话',async t=>{
  const dir=temp(t),id=randomUUID(),peer='table-'+'a'.repeat(64),brain=path.join(dir,'brain');
  const logs=path.join(brain,id,'.system_generated','logs');
  fs.mkdirSync(logs,{recursive:true});
  const file=path.join(logs,'transcript.jsonl');
  const index=new DatabaseSync(path.join(dir,'conversation_summaries.db'));
  index.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT)');
  index.prepare('INSERT INTO conversation_summaries VALUES (?,?)').run(id,JSON.stringify([pathToFileURL(dir).href]));
  index.close();
  const cfg={enabled:true,dataDir:dir,desktopBrainDir:brain,desktopRelay:{enabled:true,grants:[{peer,sessionId:id,workspace:dir}]}};
  const item={id,cwd:dir,source:'desktop',harness:'agy'};
  const line=(step_index,content,other={})=>fs.appendFileSync(file,JSON.stringify({
    step_index,content,type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',...other})+'\n');
  line(0,'私人记录');
  const base=snapshot(cfg,id);
  const bridge=new DesktopBridge(),nonce=Date.now()+'-'+randomUUID(),token=randomUUID();
  let active=true;
  const running=bridge.run(cfg,peer,item,'讨论',()=>active,{messageId:'1',tick:5});
  await step();
  const claimed=bridge.poll(token,{'x-yuan-action':'claim','x-yuan-nonce':nonce,'x-yuan-proof':sign(token,nonce+'/claim')});
  assert.equal(JSON.parse(claimed.payload).item.id,id);
  active=false;
  await assert.rejects(running,/可能已送达/);
  line(1,'<USER_REQUEST>\n讨论\n</USER_REQUEST>',{type:'USER_INPUT',source:'USER_EXPLICIT'});
  line(2,'中途答复',{tool_calls:[{name:'test'}]});
  line(3,'私有工具结果',{type:'GENERIC'});
  assert.equal(readTurn(base,'讨论'),null);
  line(4,'最终答复');
  assert.throws(()=>readTurn(base,'其他问题'),/不符/);
  const delivered=[];
  const recover=()=>bridge.recover(cfg,peer,item,()=>true,x=>delivered.push(x),5);
  assert(await recover());
  assert.equal(await recover(),false);
  assert.deepEqual(delivered,['最终答复']);
  line(5,'其他发言',{type:'USER_INPUT',source:'USER_EXPLICIT'});
  assert.throws(()=>readTurn(base,'讨论'),/其他输入/);
});
test('独立 Sidecar 只增改自己的开关，原样备份，拒绝覆盖陌生文件',t=>{
  const folder=temp(t),base=path.join(folder,'release'),target=path.join(base,'core','relay');
  fs.mkdirSync(target,{recursive:true});
  for (const file of ['agy-sidecar.mjs','agy-desktop.mjs','index.mjs']) fs.writeFileSync(path.join(target,file),'// fixture');
  const app=path.join(base,'YuanTable.exe');
  fs.writeFileSync(app,'fixture');
  const opts={folder,app,base};
  const global=path.join(folder,'config.json');
  const original='{"sidecars":{"another":{"enabled":true}},"test":42}\r\n';
  fs.writeFileSync(global,original);
  const result=configure('enable',opts);
  assert(result.enabled && result.matched);
  assert.equal(fs.readFileSync(result.backup,'utf8'),original);
  assert.equal(configure('enable',opts).backup,undefined);
  assert.equal(configure('disable',opts).enabled,false);
  const config=JSON.parse(fs.readFileSync(global));
  assert.equal(config.test,42);
  assert.equal(config.sidecars.another.enabled,true);
  fs.appendFileSync(path.join(folder,'sidecars','yuantable-desktop','sidecar.json'),' ');
  assert.throws(()=>configure('enable',opts),/conflict/);
});
