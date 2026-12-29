import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import path from 'node:path';
import { Rounds } from '../src/core/rounds.mjs';
import { identity } from '../src/core/session-wire.mjs';

const part=text=>({id:randomUUID().replaceAll('-',''),text});
function fixture(t) {
  const dir=path.resolve('artifacts/tests',randomUUID());
  const items=['codex','agy'].map(harness=>({id:randomUUID(),cwd:dir,harness,source:harness,title:harness}));
  const calls=[],db=new DatabaseSync(':memory:');
  const wire={connected:true,version:1,list:()=>({items,errors:[]}),pin:()=>({version:wire.version}),
    blocked:()=>false,close(){},
    send:(ticket,signal,activity,deliver)=>new Promise((ok,fail)=>{
      signal.addEventListener('abort',()=>fail(new Error('已中断')),{once:true});
      calls.push({...ticket,signal,fail,answer(text='答复') {try{deliver(text);ok();}catch(e){fail(e);}}});
    }),
    recover:async(job,signal,deliver)=>deliver('回查确认')};
  let peer,round;
  const cmd=(op,args={})=>round.command({op:'round.'+op,peer,...args});
  const seats=items.map(identity);
  function restart() {
    round?.close();
    round=new Rounds(db,dir,()=>{},wire);
    cmd('list');
    if(peer) return cmd('open');
    peer=cmd('create',{title:'隔离闲聊',seats}).peer;
    cmd('mode',{mode:'chat'});
  }
  const send=preview=>cmd('send',{token:preview.token,acceptAuto:true,acceptExtension:true});
  const status=()=>cmd('status');
  const queue=(chat,extra={})=>cmd('chatQueue',{messageId:status().chatQueue?.messageId,
    continueId:status().budget.id,chat,...extra});
  restart();
  t.after(()=>{round.close();db.close();});
  return {cmd,seats,calls,wire,queue,send,status,restart,db};
}

test('闲聊三条只占一次调用，插话只追加已确认的消息，按核实顺序向后分发',async t=>{
  const {cmd,seats,calls,queue,send,status,db}=fixture(t);
  const chat=['第一句','第二句\n换行','第三句'].map(part);
  const preview=cmd('preview',{chat,order:[...seats,seats[0]],close:false,limit:4,history:'focused'});
  assert.equal(calls.length,0);
  assert.equal(preview.budget.used,0);
  const state=send(preview);
  assert.equal(state.posts.length,1);
  assert.equal(state.budget.used,1);
  assert.deepEqual(state.posts[0].chatIds,chat.map(p=>p.id));
  assert.equal(state.posts[0].chatDelivery,'等待回执');
  assert.match(calls[0].prompt,/第一句[\s\S]*第二句[\s\S]*第三句/);
  assert.ok(!calls[0].prompt.includes(chat[0].id));
  const addition=part('核实后再补充'),second=part('随后又确认了一句');
  assert.deepEqual(queue([addition]).chatQueue.queued,[addition.id]);
  assert.throws(()=>queue([addition]),/重复/);
  assert.throws(()=>queue(chat),/投递记录/);
  assert.throws(()=>queue([second],{continueId:99}),/未发送/);
  queue([second]);
  assert.equal(status().budget.used,1);
  assert.equal(status().posts.length,1);
  assert.ok(!db.prepare('SELECT data FROM session_tables').get().data.includes(addition.text));
  calls[0].answer('已答复首轮');
  await tick();
  assert.equal(calls.length,2);
  assert.equal(status().budget.used,2);
  assert.equal(status().posts[0].chatDelivery,'已送达');
  assert.equal(status().posts[2].text,addition.text+'\n'+second.text);
  assert.deepEqual(status().chatQueue.queued,[]);
  assert.match(calls[1].prompt,/已答复首轮[\s\S]*核实后再补充[\s\S]*随后又确认了一句/);
  assert.throws(()=>queue([part('过晚')],{messageId:state.chatQueue.messageId}),/未发送/);
  calls[1].answer();
  await tick();
  assert.equal(status().chatQueue.messageId,null);
  assert.throws(()=>queue([part('最后一席不可续')]),/未发送/);
  assert.match(calls[2].prompt,/核实后再补充/);
  calls[2].answer();
  await tick();
  assert.equal(status().budget.used,3);
  assert.throws(()=>cmd('preview',{chat:[addition],continueId:1}),/投递记录/);
});

test('暂停和核对失败都不会顺手补发插话，重启只核对原回执',async t=>{
  const {cmd,calls,queue,send,status,restart,seats}=fixture(t);
  send(cmd('preview',{chat:[part('第一条')]}));
  const extra=part('未送达内容');
  queue([extra]);
  cmd('pause');
  assert.throws(()=>queue([part('绕过暂停')]),/未发送/);
  calls[0].answer();
  await tick();
  assert.equal(calls.length,1);
  assert.match(status().phase,/1 条补充未送达/);
  send(cmd('preview',{continueId:1,order:seats,chat:[extra]}));
  assert.match(calls[1].prompt,/未送达内容/);
  const local=part('绝不顺手发');
  queue([local]);
  calls[1].fail(new Error('断开'));
  await tick();
  assert.equal(status().pending,true);
  assert.equal(status().posts.at(-1).chatDelivery,'待核对');
  assert.equal(status().chatQueue,undefined);
  restart();
  assert.equal(status().chatQueue,undefined);
  cmd('recover');
  await tick();
  assert.equal(calls.length,2);
  assert.equal(status().posts.at(-2).chatDelivery,'已送达');
  assert.ok(!JSON.stringify(status()).includes(local.text));
});

test('自动接话耗尽后保留原预算，切桌重开不刷新，续聊需逐批确认',async t=>{
  const {cmd,calls,queue,send,status,restart}=fixture(t);
  send(cmd('preview',{chat:[part('有限预算')],strategy:'auto',limit:2}));
  assert.match(calls[0].prompt,/普通闲聊直接回答/);
  assert.doesNotMatch(calls[0].prompt,/【议】|【留题】/);
  queue([part('已确认插话')]);
  calls[0].answer();
  await tick();
  assert.match(calls[1].prompt,/已确认插话/);
  assert.equal(status().budget.used,2);
  assert.throws(()=>queue([part('超额')]),/未发送/);
  calls[1].answer();
  await tick();
  restart();
  const chat=[part('申请续聊时补充')];
  assert.throws(()=>cmd('preview',{chat}),/沿用本段/);
  const params={chat,strategy:'auto',extend:2,expectedUsed:2,continueId:1};
  const first=cmd('preview',params);
  assert.equal(first.budget.limit,4);
  assert.equal(status().budget.limit,2);
  assert.equal(calls.length,2);
  assert.throws(()=>cmd('send',{token:first.token,acceptAuto:true}),/确认本轮续聊/);
  send(cmd('preview',params));
  assert.equal(status().budget.used,3);
  assert.equal(status().budget.limit,4);
  assert.match(calls[2].prompt,/申请续聊时补充/);
  calls[2].answer();
  await tick();
  calls[3]?.answer();
  await tick();
});

test('拒绝越界输入，核对失败不将排队消息记为成功，不刷新预算',async t=>{
  const {cmd,calls,wire,queue,send,status}=fixture(t);
  const chat=[part('安全边界')];
  assert.throws(()=>cmd('preview',{chat,text:'替换'}));
  assert.throws(()=>cmd('preview',{chat:[part('  ')]}));
  assert.throws(()=>cmd('preview',{chat:Array.from({length:65},()=>part('字'))}));
  assert.throws(()=>cmd('preview',{chat:[part('多'.repeat(3501))]}));
  cmd('mode',{mode:'topic'});
  assert.throws(()=>cmd('preview',{chat}));
  cmd('mode',{mode:'chat'});
  send(cmd('preview',{chat}));
  const extra=part('等待投递');
  assert.throws(()=>queue([extra],{peer:'另一张桌'}));
  assert.throws(()=>queue([extra],{quotes:[1]}));
  queue([extra]);
  wire.version++;
  calls[0].answer();
  await tick();
  assert.equal(calls.length,1);
  assert.equal(status().budget.used,1);
  assert.equal(status().posts.length,2);
  assert.match(status().phase,/未送达/);
});

test('自然收口后仍可核对并只用余额中的最后一次，不能默认另开预算',async t=>{
  const {cmd,calls,send,status,restart}=fixture(t);
  const topics={strategy:'auto',history:'focused',limit:3};
  const first=[part('颜色')];
  assert.throws(()=>cmd('preview',{...topics,limit:1,chat:first}),/至少/);
  send(cmd('preview',{...topics,chat:first}));
  calls[0].answer('选用蓝色\n【议】提案 | 配色 | 已解决');
  await tick();
  calls[1].answer('确认蓝色\n【议】支持 #2 | 配色 | 已解决');
  await tick();
  assert.equal(status().active,false);
  assert.equal(status().budget.used,2);
  restart();
  const chat=[part('再看一眼')];
  assert.throws(()=>cmd('preview',{...topics,chat}),/沿用本段/);
  const last=cmd('preview',{...topics,continueId:1,chat});
  assert.equal(last.calls,1);
  assert.equal(last.budget.limit,3);
  assert.equal(last.budget.used,2);
  assert.equal(calls.length,2);
  send(last);
  assert.match(calls[2].prompt,/再看一眼/);
  calls[2].answer();
  await tick();
  assert.equal(calls.length,3);
  assert.equal(status().budget.used,3);
  const fresh=cmd('preview',{...topics,newChatRound:true,chat:[part('新一段')]});
  assert.equal(fresh.budget.used,0);
  assert.equal(status().budget.used,3);
  assert.equal(calls.length,3);
});

test('已确认的插话可以接在收口之后，但不能绕过询问卡',async t=>{
  const {cmd,calls,queue,send,status}=fixture(t);
  send(cmd('preview',{chat:[part('颜色')],strategy:'auto',limit:4}));
  calls[0].answer('选用蓝色\n【议】提案 | 配色 | 已解决');
  await tick();
  queue([part('夜间模式还需要配色')]);
  calls[1].answer('确认蓝色\n【议】支持 #2 | 配色 | 已解决');
  await tick();
  assert.equal(calls.length,3);
  assert.match(calls[2].prompt,/夜间模式还需要配色/);
  queue([part('未发出的确认')]);
  calls[2].answer('需要指定颜色。\n【询问】选哪一个 | 蓝 | 黑');
  await tick();
  assert.equal(calls.length,3);
  assert.ok(status().card);
  assert.match(status().phase,/未送达/);
  assert.ok(!JSON.stringify(status()).includes('未发出的确认'));
});

test('重启不重放排队项，未核对的批次不能在原桌再次投递',async t=>{
  const {cmd,calls,queue,send,status,restart}=fixture(t);
  const submitted=part('已进入投递'),waiting=part('仍在本地');
  send(cmd('preview',{chat:[submitted]}));
  const before=queue([waiting]);
  restart();
  await tick();
  assert.equal(status().pending,true);
  assert.equal(status().posts[0].chatDelivery,'待核对');
  assert.equal(status().chatQueue,undefined);
  assert.throws(()=>queue([waiting],{messageId:before.chatQueue.messageId}),/未发送/);
  assert.throws(()=>cmd('preview',{chat:[submitted],continueId:1}),/核对/);
  cmd('recover');
  await tick();
  assert.equal(status().posts.length,2);
  assert.equal(status().posts[0].chatDelivery,'已送达');
  assert.equal(calls.length,1);
  assert.equal(status().budget.used,1);
  assert.throws(()=>cmd('preview',{chat:[submitted],continueId:1}),/投递记录/);
  assert.ok(!JSON.stringify(status()).includes(waiting.text));
});

test('第二席投递不明确，人工放弃只撤下当次插话，保留第一批',async t=>{
  const {cmd,seats,calls,queue,send,status}=fixture(t);
  send(cmd('preview',{chat:[part('首批')],order:[...seats].reverse()}));
  queue([part('本次插话')]);
  calls[0].answer('核实第一批');
  await tick();
  calls[1].fail(new Error('失联'));
  await tick();
  assert.equal(status().posts.at(-1).chatDelivery,'待核对');
  const dismissal=cmd('dismiss',{checked:calls[1].messageId});
  assert.equal(dismissal.draft,'本次插话');
  assert.equal(dismissal.posts.at(-1).withdrawn,true);
  assert.equal(dismissal.posts[0].chatDelivery,'已送达');
  assert.equal(dismissal.pending,false);
  assert.equal(dismissal.budget.used,2);
  assert.equal(calls.length,2);
});
