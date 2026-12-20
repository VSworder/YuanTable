import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { setImmediate as settle } from 'node:timers/promises';
import { Rounds } from '../src/core/rounds.mjs';
import { parseQuestions } from '../src/core/round-cards.mjs';
import { identity } from '../src/core/session-wire.mjs';

function fixture(t) {
  const root=path.resolve('artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'cards-'));
  const items=['codex','agy'].map(harness=>({id:randomUUID(),cwd:dir,harness,source:harness,title:harness}));
  const wire={connected:true,calls:[],seq:1,blocked:()=>false,close(){},
    list:()=>({items,errors:[]}),pin:()=>({seq:wire.seq}),recover:async(job,signal,deliver)=>deliver('【询问】核对后怎么办？'),
    send:(job,signal,progress,deliver)=>new Promise((resolve,reject)=>{
      wire.calls.push({...job,reject,finish(text) {try {deliver(text);resolve();} catch(e){reject(e);}}});
    })};
  const db=new DatabaseSync(':memory:');
  let peer,round;
  const cmd=(op,args={})=>round.command({op:'round.'+op,peer,...args});
  const restart=()=>{
    round?.close();
    round=new Rounds(db,dir,()=>{},wire);
    cmd('list');
    peer=(peer?cmd('open'):cmd('create',{title:'隔离卡片',seats:items.map(identity)})).peer;
  };
  t.after(()=>{round.close();db.close();fs.rmSync(dir,{recursive:true,maxRetries:4});});
  restart();
  const send=(args={})=>cmd('send',{token:cmd('preview',{text:'测试题',...args}).token,acceptAuto:true});
  const submit=(id,answers,advance=false)=>cmd('card',{cardId:id,action:'submit',answers,advance});
  const finish=async reply=>{wire.calls.at(-1).finish(reply);await settle();return cmd('status');};
  return {cmd,send,wire,calls:wire.calls,finish,restart,submit,keys:items.map(identity)};
}

test('只解析末尾明示问题，保留无选项的手写入口，忽略示例、引文、混合和越界',()=>{
  assert.deepEqual(parseQuestions('【询问】**题目** | **加粗** | *推荐').questions[0].options,
    [{text:'**加粗**',recommended:false},{text:'推荐',recommended:true}]);
  assert.deepEqual(parseQuestions('一条建议\n【决策·多选】选哪些？｜*甲（更快）｜乙\n【决策】备注？\n【议】提案 | 项目 | 待拍板'),{
    kind:'decision',questions:[
      {title:'选哪些？',multiple:true,options:[{text:'甲（更快）',recommended:true},{text:'乙',recommended:false}]},
      {title:'备注？',multiple:false,options:[]}
    ]});
  for(const text of ['【议】提案 | 方案 | 待拍板','> 【决策】选择？','```\n【决策】问题\n```','~~~\n【决策】问题',
    '【询问】例子\n后面还有其他内容','【决策】问题||乙','【询问】问题|*甲|甲','【决策】选项|1|2|3|4|5|6|7',
    '【询问】问题\n【决策】问题','【询问】问题\n'.repeat(5),'【询问】'+'问'.repeat(151)]) assert.equal(parseQuestions(text),undefined,text);
});

test('询问打断固定顺序，冻结讨论时间，逐题作答只花原预算，连续询问不重投',async t=>{
  const {cmd,send,finish,submit,calls,keys:[a,b]}=fixture(t);
  const real=Date.now;
  let now=real();
  t.mock.method(Date,'now',()=>now);
  const start=send();
  assert.match(calls[0].prompt,/【询问】/);
  const first=await finish('【询问】要什么？|*快|稳\n【询问·多选】哪几项？|A|B|C');
  const card=first.card;
  assert.equal(card.kind,'ask');
  assert.equal(card.source,2);
  assert.equal(card.resume.calls,2);
  assert.equal(first.active,false);
  assert.deepEqual(first.budget.paused.order,[b,a]);
  assert.equal(first.budget.used,1);
  assert.equal(cmd('recent')[0].cardKind,'ask');
  assert.deepEqual(cmd('recent')[0].issues,[{kind:'card',label:'待回答',number:2}]);
  assert.throws(()=>cmd('mode',{mode:'execute'}),/先回答/);
  assert.throws(()=>cmd('preview',{text:'新题'}),/先回答/);
  assert.throws(()=>submit(card.id,[{picks:[0]}]),/逐题/);
  for(const picks of [[],[0,1],[-1],[4],[0,0]]) assert.throws(()=>submit(card.id,[{picks},{picks:[1]}]),/选/);
  const answers=[{picks:[1]},{picks:[2,0],custom:'另加 X'}];
  assert.equal(calls.length,1);
  now+=3600000;
  const accepted=submit(card.id,answers,true);
  assert.equal(accepted.budget.deadline,start.budget.deadline+3600000);
  assert.equal(accepted.budget.used,2);
  assert(!cmd('recent')[0].issues.some(i=>i.kind==='card'));
  assert.equal(accepted.posts[2].kind,'interjection');
  assert.deepEqual(accepted.posts[2].sources,[2]);
  assert.match(accepted.posts[2].text,/答 · 稳\n.*\n答 · C、A、另加 X/);
  assert.match(calls[1].prompt,/答 · 稳/);
  assert.equal(identity(calls[1].item),b);
  const second=await finish('【询问】请填写数量');
  assert.equal(second.card.resume.calls,1);
  assert.throws(()=>submit(card.id,answers,true),/卡片或原话/);
  submit(second.card.id,[{picks:[],custom:'三个'}],true);
  assert.equal(identity(calls[2].item),a);
  assert.match(calls[2].prompt,/三个/);
  const end=await finish('完成');
  assert.equal(end.budget.used,3);
  assert.equal(end.card,undefined);
  assert.equal(cmd('work').decisions.length,0);
  assert.equal(calls.length,3);
});

test('决策卡在重开后可追溯，拒绝自动派发或重复确认，未选项保留在决定板',async t=>{
  const {cmd,send,finish,submit,restart,calls}=fixture(t);
  send();
  const original='## 公开答复\n**推荐说明**\n【决策】如何设计？ | *蓝 | 红\n【决策】自定义名称';
  const captured=await finish(original);
  const id=captured.card.id;
  restart();
  const card=cmd('status').card;
  assert.equal(card.id,id);
  assert.equal(card.resume,undefined);
  assert.equal(cmd('status').posts[card.source-1].text,original);
  const waiting=cmd('recent')[0];
  assert.deepEqual(waiting.issues,[{kind:'card',label:'待拍板',number:card.source}]);
  assert(!JSON.stringify(waiting).includes(card.id));
  assert(!JSON.stringify(waiting).includes('如何设计'));
  const answers=[{picks:[1]},{picks:[],custom:'新名称'}];
  assert.throws(()=>submit(id,answers,true),/续议已失效/);
  assert.equal(cmd('work').decisions.length,0);
  const result=submit(id,answers);
  assert.equal(result.posts.at(-1).kind,'decision');
  assert.equal(result.card,undefined);
  assert(!cmd('recent')[0].issues.some(i=>i.kind==='card'));
  assert.throws(()=>submit(id,answers),/卡片或原话/);
  const [decision]=cmd('work').decisions;
  assert.equal(decision.number,3);
  assert.deepEqual(decision.sources,[2]);
  assert.deepEqual(decision.questions,card.questions);
  assert.doesNotMatch(decision.text,/蓝/);
  assert.match(decision.text,/红/);
  assert.equal(cmd('minutes')[0].entries.at(-1).label,'用户决定');
  cmd('mode',{mode:'execute'});
  assert.equal(calls.length,1);
});

test('原会话变更、重启或动态逐席确认后不能沿用原授权，可记录后再预览',async t=>{
  const {cmd,send,finish,submit,calls,wire,restart,keys:[a,b]}=fixture(t);
  send();
  const first=await finish('【询问】请补充 | 甲 | 乙');
  wire.seq++;
  const answers=[{picks:[0]}];
  assert.throws(()=>submit(first.card.id,answers,true),/原会话有新活动/);
  assert.equal(cmd('status').card.id,first.card.id);
  restart();
  assert.equal(cmd('status').card.resume,undefined);
  assert.throws(()=>submit(first.card.id,answers,true),/续议已失效/);
  const local=submit(first.card.id,answers);
  assert.equal(calls.length,1);
  const preview=cmd('preview',{continueId:local.budget.id,order:[b,a],strategy:'dynamic'});
  assert.equal(preview.calls,1);
  assert.match(preview.targets[0].materials.at(-1).正文,/答 · 甲/);
  cmd('send',{token:preview.token});
  const next=await finish('【询问】还有吗？');
  assert.equal(next.card.resume,undefined);
  assert.throws(()=>submit(next.card.id,[{picks:[],custom:'有'}],true),/续议已失效/);
  const skipped=cmd('card',{action:'skip',cardId:next.card.id});
  assert.equal(skipped.card,undefined);
  assert.equal(skipped.posts.length,next.posts.length);
  assert.equal(calls.length,2);
});

test('自动接话保留已确认的最后一席和原续聊名单，预算用尽不再续发',async t=>{
  const {cmd,send,finish,submit,calls,keys}=fixture(t);
  send({strategy:'auto',limit:2,order:keys,roundMinutes:0});
  const waiting=await finish('【询问】范围？');
  assert.equal(waiting.card.resume.calls,1);
  submit(waiting.card.id,[{picks:[],custom:'按原范围'}],true);
  const end=await finish('已知');
  assert.equal(end.budget.deadline,null);
  assert.equal(end.budget.used,2);
  assert.deepEqual(end.budget.again.order,keys);
  assert.equal(calls.length,2);
  send({order:[keys[1]],limit:1});
  const last=await finish('【询问】最后一问');
  assert.equal(last.card.resume,undefined);
  submit(last.card.id,[{picks:[],custom:'写在本桌'}]);
  assert.equal(calls.length,3);
});

test('待核对时不生成卡片，已核实回执只收录卡片，不恢复发送许可',async t=>{
  const {cmd,send,calls}=fixture(t);
  send();
  calls[0].reject(new Error('隔离中断'));
  await settle();
  assert.equal(cmd('status').pending,true);
  assert.equal(cmd('status').card,undefined);
  cmd('recover');
  await settle();
  const state=cmd('status');
  assert.equal(state.pending,false);
  assert.equal(state.card.kind,'ask');
  assert.equal(state.card.resume,undefined);
  assert.equal(calls.length,1);
});

test('用户原话、成员待拍板信号和定向任务回报不能冒充卡片',async t=>{
  const {cmd,send,finish,calls,keys:[a]}=fixture(t);
  send({order:[a],text:'【询问】不应生成'});
  const state=await finish('【议】提案 | 方案 | 待拍板');
  assert.equal(state.card,undefined);
  cmd('mode',{mode:'execute'});
  const {token}=cmd('preview',{work:{kind:'task',to:a,goal:'只读',scope:'仅限隔离材料',acceptance:'回报'}});
  cmd('send',{token,acceptWork:true});
  const work=await finish('【决策】不应生成 | 甲 | 乙');
  assert.equal(work.card,undefined);
  assert.equal(work.posts.at(-1).private,true);
  assert.equal(calls.length,2);
});

test('工作台只暴露处置类型和原话编号，询问卡只暂停等待时间，保留答复前已经花掉的时间',async t=>{
  const {cmd,send,finish,submit}=fixture(t);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const started=send({roundMinutes:10});
  now+=150000;
  const waiting=await finish('**候选**\n【询问】保留哪项？ | *红 | 蓝');
  const {card}=waiting;
  assert.equal(card.openedAt,now);
  assert.equal(waiting.budget.deadline,started.budget.deadline);
  assert.equal(waiting.budget.deadline-now,450000);
  const row=cmd('recent')[0];
  assert.equal(row.issues.length,1);
  assert.deepEqual(row.issues[0],{kind:'card',label:'待回答',number:card.source});
  for(const hidden of [card.id,'保留哪项','候选','resume','token','仅文字']) assert(!JSON.stringify(row).includes(hidden));
  now+=86400000;
  assert.throws(()=>submit(card.id,[{picks:[]}]),/逐题/);
  now+=5000;
  const local=submit(card.id,[{picks:[1]}]);
  assert.equal(local.budget.deadline-now,450000);
  assert.deepEqual(cmd('recent')[0].issues,[{kind:'pause',label:'讨论已暂停'}]);
  assert.equal(cmd('recent')[0].cardKind,undefined);
});

test('询问卡优先于闲聊插话，未送达补充保留在客户端，答卡不会偷带补充或额外续发',async t=>{
  const {cmd,finish,submit,calls}=fixture(t);
  cmd('mode',{mode:'chat'});
  const preview=cmd('preview',{chat:[{id:'a'.repeat(32),text:'测试闲聊'}]});
  const start=cmd('send',{token:preview.token});
  cmd('chatQueue',{messageId:start.chatQueue.messageId,continueId:start.budget.id,
    chat:[{id:'b'.repeat(32),text:'未确认的补充'}]});
  const waiting=await finish('【询问】有问题吗？');
  assert.equal(waiting.card.kind,'ask');
  assert.equal(waiting.card.resume,undefined);
  assert.match(waiting.phase,/未送达/);
  const local=submit(waiting.card.id,[{picks:[],custom:'没有'}]);
  assert(!local.posts.some(p=>p.text.includes('未确认的补充')));
  assert.equal(calls.length,1);
});

test('再聊两次期间答卡只续余下的一次，显示原批准的总次数和续聊次数',async t=>{
  const {cmd,send,finish,submit,calls}=fixture(t);
  send({strategy:'auto',limit:2});
  await finish('第一版');
  const end=await finish('还有疑点');
  const review=cmd('preview',{strategy:'auto',continueId:end.budget.id,expectedUsed:2,extend:2});
  cmd('send',{token:review.token,acceptAuto:true,acceptExtension:true});
  const wait=await finish('【询问】需要举例吗？');
  assert.equal(wait.card.resume.calls,1);
  submit(wait.card.id,[{picks:[],custom:'需要'}],true);
  assert.match(calls[3].prompt,/本轮已用 4\/4 次 · 本次续聊已用 2\/2 次/);
  const last=await finish('给出示例');
  assert.equal(last.budget.used,4);
  assert.equal(calls.length,4);
  assert.match(last.phase,/本轮已用 4\/4 次 · 本次续聊已用 2\/2 次/);
});
