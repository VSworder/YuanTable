import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { setImmediate as advance } from 'node:timers/promises';
import { Core } from '../src/core/core.mjs';

function setup(t) {
  const root=resolve('artifacts/tests');
  mkdirSync(root,{recursive:true});
  const dir=mkdtempSync(join(root,'chat-'));
  const calls=[];
  const engine=(input,signal)=>new Promise((done,fail)=>calls.push({ ...input,signal,fail,
    answer:(text,session=input.session)=>done({text,session,actual:'fixture'}) }));
  let core;
  const restart=()=>{ core?.close(); core=new Core(dir,()=>{},engine); };
  restart();
  t.after(()=>{core.close(); rmSync(dir,{recursive:true,maxRetries:4});});
  const cmd=(op,params={})=>core.command({op:'chat.'+op,...params});
  const person=(name,tags,engine)=>cmd('person',{name,tags,persona:name+'的人设',engine});
  const invite=(room,p)=>cmd('invite',{room,member:p.member,approved:true});
  const desk=(name,...people)=>{
    const {room}=cmd('room',{name});
    for (const p of people) invite(room,p);
    return room;
  };
  const view=room=>cmd('snapshot',{room});
  const send=(room,text,opts={})=>{
    const data={room,text,requestId:randomUUID(),...opts};
    return cmd('send',{...data,approval:cmd('preview',data).token});
  };
  return {dir,cmd,person,invite,desk,send,view,calls,restart};
}

test('two identities, two DMs, two tables, persona continuity and incremental sync across restart',async t=>{
  const {person,desk,view,calls,send,restart}=setup(t);
  const a=person('小白','交互'),b=person('小青','代码');
  const first=desk('圆桌',a,b),second=desk('另一桌',a);
  for (const room of [a.room,b.room,first,second]) send(room,room===first?'交互问题':'私有-'+room);
  await advance();
  assert.equal(new Set(calls.map(x=>x.session)).size,4);
  assert.equal(calls[0].member.persona,calls[3].member.persona);
  assert.equal(calls[0].member.model,calls[1].member.model);
  assert.notEqual(calls[0].member.id,calls[1].member.id);
  assert.deepEqual(calls[2].history,[]);
  for (const call of calls) call.answer('好');
  await advance();
  restart();
  send(first,'代码谁来写');
  await advance();
  assert.equal(calls[4].member.id,b.member);
  assert.deepEqual(calls[4].history.map(h=>h.text),['交互问题','好']);
  calls[4].answer('我来写');
  await advance();
  send(first,'交互继续');
  await advance();
  assert.equal(calls[5].session,calls[2].session);
  assert.equal(calls[5].resume,true);
  assert.deepEqual(calls[5].history.map(h=>h.text),['代码谁来写','我来写']);
  assert.equal(view(b.room).posts.length,2);
});

test('explicit names, quote routing, parallel replies, request conflict and no silent substitution',async t=>{
  const {cmd,person,desk,view,calls,send}=setup(t);
  const a=person('小甲'),b=person('小乙'),room=desk('甲乙',a,b);
  const data={room,text:'@小甲 @小乙 来聊聊',requestId:'retry'};
  const {topic}=cmd('send',data);
  assert.equal(cmd('send',data).duplicate,true);
  assert.throws(()=>cmd('send',{...data,text:'别的'}),/内容发生变化/);
  await advance();
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0].history,calls[1].history);
  calls[0].answer('第一条');
  calls[1].answer('第二条');
  await advance();
  assert.equal(view(room).topic.id,topic);
  const quote=view(room).posts[2].id;
  send(room,'为什么',{quote});
  await advance();
  assert.equal(calls[2].member.id,b.member);
  assert.equal(calls[2].message.quote.text,'第二条');
  assert.throws(()=>send(a.room,'泄漏',{quote}),/只能引用/);
  assert.throws(()=>send(room,'@不存在 你好'),/未改派/);
  assert.throws(()=>send(room,'你好',{natural:false}),/仅点名/);
  assert.equal(view(room).topic.calls,1);
});

test('member mentions draw from one reserved budget and never reset it',async t=>{
  const {person,desk,view,calls,send}=setup(t);
  const room=desk('架构',person('阿甲'),person('阿乙'));
  send(room,'@阿甲 来');
  for(let i=0;i<4;i++) {
    await advance();
    assert.equal(calls.length,i+1);
    calls[i].answer(i%2?'@阿甲 再问':'@阿乙 再问');
  }
  await advance();
  assert.equal(view(room).topic.reason,'已达发言上限');
  assert.equal(view(room).topic.calls,4);
  assert.equal(view(room).posts.length,5);
  send(room,'@阿甲 来',{natural:false});
  await advance();
  calls[4].answer('@阿乙 继续');
  await advance();
  assert.equal(calls.length,5);
  assert.equal(view(room).topic.calls,1);
});

test('parallel skips consume calls, mention cascade cannot exceed five calls',async t=>{
  const {person,desk,view,calls,send}=setup(t);
  const room=desk('讨论',...['甲','乙','丙','丁'].map(n=>person(n)));
  send(room,'@全体 发言');
  await advance();
  assert.equal(calls.length,4);
  for (const c of calls.slice(0,3)) c.answer('');
  calls[3].answer('@甲 来');
  await advance();
  calls[4].answer('@乙 也来');
  await advance();
  assert.equal(calls.length,5);
  assert.equal(view(room).topic.reason,'已达调用上限');
  assert.equal(view(room).topic.replies,2);
});

test('interruption, remove and pause exclude late replies and revoke history on re-entry',async t=>{
  const {cmd,invite,person,desk,view,calls,send}=setup(t);
  const a=person('阿甲'),b=person('阿乙'),room=desk('一桌',a,b);
  const seat=state=>cmd('seat',{room,member:a.member,state});
  const old=send(room,'@全体 旧安排');
  await advance();
  send(room,'插话',{to:a.member});
  await advance();
  assert.ok(calls[0].signal.aborted && calls[1].signal.aborted);
  assert.throws(()=>cmd('stop',{room,topic:old.topic}),/已结束/);
  seat('paused');
  assert.ok(calls[2].signal.aborted);
  calls.slice(0,3).forEach(c=>c.answer('迟到'));
  assert.throws(()=>send(room,'@阿甲 谁在'),/未改派/);
  send(room,'暂停期间');
  await advance();
  calls[3].answer('不可见');
  await advance();
  seat('active');
  assert.throws(()=>send(room,'引用',{to:a.member,quote:view(room).posts.at(-1).id}),/看不到/);
  send(room,'@阿甲 回来');
  await advance();
  assert.deepEqual(calls[4].history,[]);
  seat('removed');
  calls[4].answer('迟到');
  await advance();
  invite(room,a);
  send(room,'@阿甲 在吗');
  await advance();
  assert.notEqual(calls[4].session,calls[5].session);
  assert.deepEqual(calls[5].history,[]);
  assert.ok(!view(room).posts.some(p=>p.body==='迟到'));
});

test('native guest needs explicit fork and scoped send consent, promotion starts fresh with selected profile',async t=>{
  const {cmd,dir,person,desk,view,calls,send}=setup(t);
  const a=person('常驻'),room=desk('圆桌',a);
  send(room,'入桌以前的私事');
  await advance();
  calls[0].answer('旧话');
  await advance();
  const guest={room,name:'临时',source:randomUUID(),cwd:dir};
  assert.throws(()=>cmd('guest',guest),/授权/);
  assert.throws(()=>cmd('guest',{...guest,approved:true,source:view(a.room).members[0].session}),/不能复用/);
  const {member}=cmd('guest',{...guest,approved:true});
  const data={room,text:'@临时 新消息',requestId:'guest-1'};
  assert.throws(()=>cmd('send',data),/核对/);
  const {token}=cmd('preview',data);
  assert.throws(()=>cmd('send',{...data,text:'@临时 换内容',approval:token}),/核对/);
  cmd('send',{...data,approval:token});
  await advance();
  assert.equal(calls[1].source,guest.source);
  assert.deepEqual(calls[1].history,[]);
  calls[1].answer('一次回答');
  await advance();
  assert.equal(view(room).members[1].state,'paused');
  const promote={room,member,name:'正式',persona:'用户挑选的内容'};
  assert.throws(()=>cmd('promote',promote),/确认/);
  const created=cmd('promote',{...promote,approved:true});
  send(room,'@正式 再聊');
  await advance();
  assert.equal(calls[2].source,null);
  assert.deepEqual(calls[2].history,[]);
  assert.equal(calls[2].member.origin,member);
  assert.equal(calls[2].member.id,created.member);
  assert.notEqual(calls[1].session,calls[2].session);
  assert.equal(view(room).posts[3].name,'临时');
});

test('interrupting a live native call requires scoped consent and never reuses the uncertain session',async t=>{
  const {cmd,person,view,calls,send}=setup(t);
  const {room}=person('设计师','设计','cc');
  send(room,'第一条');
  await advance();
  const change={room,text:'用户插话',requestId:randomUUID()};
  const preview=cmd('preview',change);
  assert.match(preview.warnings[0],/另开空白会话/);
  assert.throws(()=>cmd('send',change),/核对/);
  assert.equal(calls[0].signal.aborted,false);
  cmd('send',{...change,approval:preview.token});
  await advance();
  assert.equal(calls[0].signal.aborted,true);
  assert.notEqual(calls[0].session,calls[1].session);
  assert.deepEqual(calls[1].history,[]);
  calls[0].answer('迟到结果');
  calls[1].answer('新回答');
  await advance();
  assert.deepEqual(view(room).posts.map(p=>p.body),['第一条','用户插话','新回答']);
});

test('a reply crossing the wall-clock limit cannot reopen the topic or reset the deadline',async t=>{
  const {person,desk,view,calls,send}=setup(t);
  const room=desk('限时',person('甲'),person('乙'));
  const now=Date.now();
  send(room,'@甲 限时回答');
  await advance();
  t.mock.method(Date,'now',()=>now+91000);
  calls[0].answer('@乙 迟到');
  await advance();
  assert.equal(view(room).topic.reason,'已达时间上限');
  assert.equal(view(room).posts.length,1);
  assert.equal(calls.length,1);
});

test('older posts page within their room and can still be quoted after restart',async t=>{
  const {cmd,person,view,calls,send,restart}=setup(t);
  const {room}=person('历史');
  const other=person('私聊').room;
  for (let i=0;i<51;i++) {
    if (i===1) {
      send(other,'请勿带入');
      await advance();
      calls.at(-1).answer('仅另一桌');
      await advance();
    }
    send(room,'编号'+i);
    await advance();
    calls.at(-1).answer('答复'+i);
    await advance();
  }
  restart();
  const latest=view(room);
  assert.equal(latest.more,true);
  assert.equal(latest.posts.length,100);
  const older=cmd('history',{room,before:latest.posts[0].id});
  assert.equal(older.more,false);
  assert.deepEqual(older.posts.map(p=>p.body),['编号0','答复0']);
  send(room,'回看第一条',{quote:older.posts[0].id});
  await advance();
  assert.equal(calls.at(-1).message.quote.text,'编号0');
});

test('unverified native results quarantine the session on restart or mismatch without redelivery',async t=>{
  const {cmd,person,view,calls,send,restart}=setup(t);
  const {room,member}=person('开发','代码','cc');
  send(room,'隔离用例');
  await advance();
  restart();
  calls[0].answer('过期');
  await advance();
  assert.equal(calls.length,1);
  assert.equal(view(room).members[0].state,'uncertain');
  assert.throws(()=>send(room,'再试'),/没有可接话/);
  cmd('reset',{room,member,approved:true});
  send(room,'另开');
  await advance();
  assert.notEqual(calls[1].session,calls[0].session);
  calls[1].answer('错误身份',randomUUID());
  await advance();
  assert.equal(view(room).members[0].state,'uncertain');
  assert.equal(view(room).posts.length,2);
});
