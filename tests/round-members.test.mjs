import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { setImmediate as step } from 'node:timers/promises';
import { Rounds } from '../src/core/rounds.mjs';
import { identity } from '../src/core/session-wire.mjs';
import { contextFor, sharedInput, minutes } from '../src/core/round-context.mjs';
import { attachSources } from '../src/core/round-division.mjs';

function fixture(t) {
  const root=path.resolve('artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'member-'));
  const db=new DatabaseSync(':memory:');
  const sessions=['codex','agy','codex','agy','codex'].map((harness,i)=>({
    id:randomUUID(),cwd:dir,source:harness,harness,title:'同名会话',file:path.join(dir,i+'.jsonl')
  }));
  const keys=sessions.map(identity);
  let round;
  const wire={
    connected:true,blocked:()=>false,pin:()=>({version:1}),close(){},
    send:()=>assert.fail('成员管理不得投递'),list:()=>({items:sessions,errors:[]})
  };
  const cmd=(op,args={})=>round.command({op:'round.'+op,peer:round.table?.peer,...args});
  const reboot=()=>{
    const peer=round?.table?.peer;
    round?.close();
    round=new Rounds(db,dir,()=>{},wire);
    cmd('list');
    if(peer) cmd('open',{peer});
  };
  const create=(seats=keys.slice(0,2),aliases={})=>cmd('create',{title:'演练桌',seats,aliases});
  const preview=(action,key,other={})=>cmd('members.preview',{action,key,...other});
  const apply=({token})=>cmd('members.apply',{token,confirmed:true});
  const change=(...args)=>apply(preview(...args));
  const inspect=peer=>JSON.parse(db.prepare('SELECT data FROM session_tables WHERE peer=?').get(peer).data);
  const save=fn=>{fn(round.table);round.save();};
  const unread=key=>contextFor(round.table,key,sharedInput(round.table,{})).materials;
  reboot();
  t.after(()=>{
    round.close();
    db.close();
    if(path.dirname(dir)===root) fs.rmSync(dir,{recursive:true,maxRetries:4});
  });
  return {cmd,keys,create,db,wire,sessions,reboot,inspect,preview,apply,save,unread,change,get table(){return round.table;}};
}

test('换绑撤销本桌短会关系，原席回来也不会恢复旧授权',async t=>{
  const f=fixture(t),[owner,guest,other]=f.keys;
  f.create([owner,guest],{[guest]:'临时同事'});
  const get=()=>f.cmd('consult.get',{owner});
  await f.cmd('consult.set',{owner,version:get().version,confirmed:true,policy:{seats:[guest],limit:1,personal:false}});
  assert.deepEqual(get().policy.seats,[guest]);
  f.change('replace',guest,{target:other,history:'none'});
  assert.equal(get().policy,undefined);
  f.change('replace',other,{target:guest,history:'none'});
  f.reboot();
  assert.equal(get().policy,undefined);
});

test('建桌前登记身份牌。同名标题按完整身份选择，临时称呼重启保留，复制后独立',t=>{
  const {cmd,keys:[a,b,c],create,change,reboot,preview}=fixture(t);
  const first=preview('register',a,{name:'设计',role:'界面',avatar:'紫'});
  assert.equal(cmd('members.list').cards.length,0);
  assert.throws(()=>cmd('members.apply',{token:first.token}),/预览已失效/);
  change('register',a,{name:'设计',role:'界面',avatar:'紫'});
  assert.equal(cmd('list').items.find(x=>x.key===a).label,'设计');
  assert.throws(()=>preview('register',a,{name:'重复'}),/已有/);
  assert.throws(()=>preview('register',c,{name:'设计'}),/相同昵称/);
  assert.throws(()=>create([a,b],{[b]:'用户'}),/保留/);
  assert.throws(()=>create([a,b],{[b]:'设计'}),/同名/);
  const firstDesk=create([a,b],{[b]:'讨论伙伴'});
  assert.deepEqual(firstDesk.selected.map(x=>x.label),['设计','讨论伙伴']);
  reboot();
  assert.equal(cmd('members.list').seats[b].id,undefined);
  const copied=cmd('copy',{title:'副本'});
  assert.deepEqual(copied.posts,[]);
  assert.equal(copied.selected[1].label,'讨论伙伴');
  change('alias',b,{alias:'测试员'});
  assert.equal(cmd('status').selected[1].label,'测试员');
  assert.equal(cmd('open',{peer:firstDesk.peer}).selected[1].label,'讨论伙伴');
});

test('临时成员转正不移动收件位置，姓名修改不改历史发言、纪要和引用的作者',t=>{
  const f=fixture(t),[a,b]=f.keys;
  f.create([a,b],{[a]:'临时甲'});
  f.save(table=>{
    table.posts=[{author:'user',text:'提问'},{author:a,text:'旧答复',kind:'proposal'}];
    table.read[a]=1;
    table.received={[a]:[2]};
    table.seenModes[a]='chat';
  });
  const old=f.cmd('preview',{text:'不要发出'});
  const {cards:[card]}=f.change('register',a,{name:'设计师'});
  assert.throws(()=>f.cmd('send',{token:old.token}),/重新核对/);
  assert.equal(f.table.members[a].id,card.id);
  assert.equal(f.table.read[a],1);
  assert.deepEqual(f.table.received[a],[2]);
  assert.equal(f.table.seenModes[a],'chat');
  f.change('profile',a,{name:'美术',role:'产品视觉',avatar:'画'});
  assert.equal(f.cmd('status').selected[0].label,'美术');
  f.change('alias',a,{alias:'界面'});
  f.reboot();
  assert.equal(f.cmd('status').selected[0].label,'界面');
  assert.equal(f.cmd('status').posts[1].speaker,'临时甲');
  assert.equal(minutes(f.table)[0].entries[0].speaker,'临时甲');
  assert.match(attachSources(f.table,[2]),/临时甲/);
  assert.equal(f.unread(b)[1].来源,'临时甲');
  f.change('alias',a,{alias:''});
  assert.equal(f.cmd('status').selected[0].label,'美术');
});

test('全局换绑全部确认后一次生效。临时桌独立，其他关联桌不自动补收，原席与继任者账目分开',t=>{
  const f=fixture(t),[a,b,c,d]=f.keys;
  const temp=f.create([a,c],{[a]:'未转正'}).peer;
  const base=f.create([a,b]).peer;
  const {cards:[card]}=f.change('register',a,{name:'负责设计'});
  f.save(table=>{
    table.posts=[{author:'user',text:'只在第一桌'}];
    table.read[a]=1;
  });
  const second=f.create([a,c],{[a]:'第二桌设计'}).peer;
  f.save(table=>{
    table.posts=[{author:'user',text:'讨论材料'},{author:a,text:'个人提案',kind:'proposal'},
      {author:'user',text:'决定',kind:'decision'},{author:c,text:'收尾',kind:'closing'},
      {author:'user',text:'私密指令',private:true,to:a}];
    table.read[a]=4;
  });
  assert.throws(()=>f.preview('replace',a,{target:b,global:true}),/已在席/);
  assert.throws(()=>f.preview('replace',a,{target:d}),/正式成员/);
  const review=f.preview('replace',a,{target:d,global:true,history:'minutes'});
  assert.deepEqual(review.effects.map(i=>i.peer).sort(),[base,second].sort());
  assert.deepEqual(review.effects.find(i=>i.peer===second).selected,[3,4]);
  assert.equal(f.inspect(base).seats[0].id,f.sessions[0].id);
  const changed=f.apply(review);
  assert.equal(changed.cards[0].id,card.id);
  assert.equal(changed.cards[0].prior[0].key,a);
  assert.equal(changed.cards[0].key,d);
  assert.equal(f.inspect(temp).names[a],'未转正');
  assert.equal(f.inspect(second).names[d],'第二桌设计');
  assert.equal(f.table.read[a],4);
  assert.equal(f.table.read[d],0);
  assert.equal(f.table.posts[1].author,a);
  assert.equal(f.cmd('status').posts[1].speaker,'第二桌设计（原席）');
  assert.deepEqual(f.unread(d).map(m=>m.number),[3,4]);
  f.cmd('open',{peer:base});
  assert.deepEqual(f.unread(d),[]);
  assert.equal(f.cmd('status').selected[0].label,'负责设计');
  f.cmd('open',{peer:temp});
  f.change('replace',a,{target:b,history:'none'});
  assert.equal(f.table.names[b],'未转正');
  assert.equal(f.cmd('members.list').cards[0].key,d);
});

test('换绑后删牌仅解除关联，原席历史、接任者收件位置、不同桌称呼和其他身份牌都保留',t=>{
  const f=fixture(t),[a,b,c,d]=f.keys;
  const temp=f.create([d,c],{[d]:'临时席'}).peer;
  const {cards:[other]}=f.change('register',b,{name:'大副'});
  const base=f.create([a,b],{[a]:'老船长'}).peer;
  f.save(table=>{
    table.posts=[{author:'user',text:'旧议题'},{author:a,text:'旧日志',kind:'proposal'}];
    table.read[a]=2;
  });
  const {cards}=f.change('register',a,{name:'船长'});
  const cardId=cards.find(card=>card.key===a).id;
  const copy=f.cmd('copy',{title:'副本'}).peer;
  f.change('alias',a,{alias:'舰长'});
  f.change('replace',a,{target:d,global:true});
  f.cmd('open',{peer:base});
  f.save(table=>{
    table.posts.push({author:d,text:'新日志',kind:'proposal'},{author:'user',text:'私密指令',private:true,to:d});
    table.read[d]=1;
    table.received={[d]:[3]};
    table.seenModes[d]='topic';
  });
  const before=[base,copy,temp].map(f.inspect);
  const review=f.preview('delete',d,{cardId});
  assert.deepEqual(review.effects.map(x=>x.peer).sort(),[base,copy].sort());
  assert.equal(f.inspect(base).members[d].id,cardId);
  assert.deepEqual(f.apply(review).cards,[other]);
  assert.deepEqual(f.cmd('members.list').seats[d],{alias:'船长'});
  f.reboot();
  // Full snapshots include both seats, timestamps, prior authors, receipts and read cursors.
  before[0].members[d]={alias:'船长'};
  before[1].members[d]={alias:'舰长'};
  assert.deepEqual([base,copy,temp].map(f.inspect),before);
  assert.equal(f.cmd('status').posts[1].speaker,'老船长（原席）');
  assert.equal(f.cmd('members.list').former[a].key,a);
  f.cmd('list');
  const newCard=f.change('register',d,{name:'新船长'}).cards.find(card=>card.key===d);
  assert.notEqual(newCard.id,cardId);
  assert.throws(()=>f.preview('delete',d,{cardId}),/身份牌已变化/);
  assert.equal(f.cmd('members.list').cards.find(card=>card.key===d).id,newCard.id);
  assert.equal(f.inspect(base).members[d].id,undefined);
  assert.equal(f.inspect(copy).members[d].id,undefined);
});

test('未入桌且原会话缺席也能删牌，须本人确认且不会改写原生转录',t=>{
  const f=fixture(t),[a]=f.keys;
  const file=f.sessions[0].file;
  fs.writeFileSync(file,'原生会话记录');
  const {cards}=f.change('register',a,{name:'独立联系人'});
  const cardId=cards[0].id;
  f.sessions.shift();
  f.reboot();
  assert.throws(()=>f.preview('delete',a),/身份牌已变化/);
  const review=f.preview('delete',a,{cardId});
  assert.deepEqual(review.effects,[]);
  assert.throws(()=>f.cmd('members.apply',{token:review.token}),/预览已失效/);
  assert.deepEqual(f.cmd('members.list').cards,cards);
  const confirmed=f.preview('delete',a,{cardId});
  assert.deepEqual(f.apply(confirmed).cards,[]);
  assert.throws(()=>f.apply(confirmed),/预览已失效/);
  assert.equal(fs.readFileSync(file,'utf8'),'原生会话记录');
});

test('缺席原会话可从只读桌解除身份牌，恢复后仍按原会话入席',t=>{
  const f=fixture(t),[a]=f.keys;
  const {cards:[card]}=f.change('register',a,{name:'船长'});
  const {peer}=f.create();
  const before=f.inspect(peer);
  const missing=f.sessions.shift();
  f.reboot();
  assert.equal(f.cmd('status').readOnly,true);
  f.change('delete',a,{cardId:card.id});
  assert.equal(f.cmd('status').readOnly,true);
  before.members[a]={alias:'船长'};
  assert.deepEqual(f.inspect(peer),before);
  f.sessions.unshift(missing);
  f.reboot();
  assert.equal(f.cmd('status').readOnly,false);
  assert.equal(f.cmd('status').selected[0].key,a);
});

test('删牌预览失效或跨桌保存中断时，身份牌和每张桌的关联一并保留',t=>{
  const f=fixture(t),[a]=f.keys;
  const first=f.create().peer;
  const {cards}=f.change('register',a,{name:'船长'});
  const second=f.cmd('copy',{title:'副本'}).peer;
  const cardId=cards[0].id;
  const stale=f.preview('delete',a,{cardId});
  f.save(table=>table.title='已更名');
  assert.throws(()=>f.apply(stale),/已改变/);
  const before=[first,second].map(f.inspect);
  f.db.exec("CREATE TRIGGER fail_delete BEFORE UPDATE ON session_tables WHEN json_extract(old.data,'$.title')='已更名' BEGIN SELECT RAISE(ABORT,'中断'); END;");
  assert.throws(()=>f.change('delete',a,{cardId}),/中断/);
  f.reboot();
  assert.deepEqual(f.cmd('members.list').cards,cards);
  assert.deepEqual([first,second].map(f.inspect),before);
  assert.equal(f.table.members[a].id,cards[0].id);
});

test('成员增减、候选缺席恢复、指定补收和临时席关联已有名片',t=>{
  const f=fixture(t),[a,b,c,d]=f.keys;
  const first=f.create([a,b]).peer;
  f.save(table=>table.posts=[{author:a,text:'公开'},{author:b,text:'私密',private:true},{author:b,text:'撤回',withdrawn:true}]);
  assert.throws(()=>f.preview('remove',a),/至少/);
  assert.throws(()=>f.preview('join',a),/已在席/);
  for(const n of [2,3,4]) assert.throws(()=>f.preview('join',c,{history:'selected',numbers:[n]}),/原话编号/);
  f.change('join',c,{history:'selected',numbers:[1],alias:'乙'});
  assert.deepEqual(f.unread(c).map(m=>m.number),[1]);
  f.create([b,d]);
  f.change('register',c,{name:'测试'});
  f.cmd('open',{peer:first});
  assert.equal(f.table.members[c].id,undefined);
  f.change('attach',c,{alias:'乙'});
  assert.equal(f.table.names[c],'乙');
  f.sessions.shift();
  f.reboot();
  assert.equal(f.cmd('status').readOnly,true);
  f.change('remove',a);
  assert.equal(f.cmd('status').readOnly,false);
  assert.deepEqual(f.cmd('status').selected.map(s=>s.key),[b,c]);
  assert.equal(f.cmd('members.list').former[a].key,a);
});

test('待答卡、未结清任务、会话变动和过期快照拒绝接管，多桌失败原子回退',t=>{
  const f=fixture(t),[a,b,c,d]=f.keys;
  const base=f.create().peer;
  f.change('register',a,{name:'甲'});
  f.create([a,b,c]);
  const swap={target:d,global:true};
  f.save(table=>table.card={kind:'ask'});
  assert.throws(()=>f.preview('replace',a,swap),/待答卡片/);
  f.save(table=>{delete table.card;table.requests=[{from:a,to:b,status:'open'}];});
  assert.throws(()=>f.preview('replace',a,swap),/未结束/);
  f.save(table=>table.requests=[]);
  f.save(table=>{
    table.boardBindings={1:{to:a}};
    table.dependencies=[{from:1,to:2,state:'submitted'}];
  });
  assert.throws(()=>f.preview('replace',a,swap),/协作依赖/);
  f.save(table=>table.dependencies=[]);
  f.wire.blocked=s=>s.id===f.sessions[0].id;
  assert.throws(()=>f.preview('replace',a,swap),/待核对/);
  f.wire.blocked=()=>false;
  const before=f.preview('replace',a,swap);
  f.save(table=>table.title='改名');
  assert.throws(()=>f.apply(before),/已改变/);
  const retry=f.preview('replace',a,swap);
  f.db.exec("CREATE TRIGGER fail_second BEFORE UPDATE ON session_tables WHEN json_extract(old.data,'$.title')='改名' BEGIN SELECT RAISE(ABORT,'中断'); END;");
  assert.throws(()=>f.apply(retry),/中断/);
  assert.equal(f.inspect(base).members[a].id,f.cmd('members.list').cards[0].id);
  assert.equal(f.cmd('members.list').cards[0].key,a);
  assert.equal(f.table.members[d],undefined);
  const stale=f.preview('replace',a,swap);
  f.sessions.splice(3,1);
  assert.throws(()=>f.apply(stale),/会话目录/);
});

test('明确圈定候选后仅匹配本地公开原话，隐藏工具、推理和元数据，多命中不返回正文或写入数据库',t=>{
  const f=fixture(t),[a,b,c]=f.keys;
  const phrase='测试里的原话';
  const write=(i,...rows)=>fs.writeFileSync(f.sessions[i].file,rows.map(r=>JSON.stringify(r)).join('\n'));
  write(0,{type:'event_msg',payload:{type:'user_message',message:phrase}},
    {type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',content:[{text:'来自队列'}]},
      thread_id:f.sessions[0].id}},
    {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'内部推理'}]}},
    {type:'event_msg',payload:{type:'agent_reasoning',text:'内部推理'}});
  write(1,{status:'DONE',type:'USER_INPUT',source:'USER_EXPLICIT',content:phrase+'<ADDITIONAL_METADATA>内部推理'},
    {status:'DONE',type:'PLANNER_RESPONSE',source:'MODEL',content:'内部推理',tool_call:{name:'x'}});
  const find=(text,keys=[a,b,c])=>f.cmd('members.find',{text,keys});
  const result=find(phrase);
  assert.deepEqual(result.map(x=>x.result),['matched','matched','unavailable']);
  assert.deepEqual(find('内部推理',[a,b]).map(x=>x.result),['missed','missed']);
  assert.equal(find('来自队列',[a])[0].result,'matched');
  assert.ok(!JSON.stringify(result).includes(phrase));
  assert.throws(()=>find(phrase,[a,a]),/本机候选/);
  assert.throws(()=>find(phrase,[randomUUID()]),/本机候选/);
  for(const table of ['session_tables','round_contacts'])
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM '+table).get().n,0);
});

test('双模拟执行器在途拒绝改名单，换绑后只给接任者新消息，既有席只重述一次名单',async t=>{
  const f=fixture(t),[a,b,c]=f.keys,calls=[];
  f.wire.send=(job,signal,activity,deliver)=>new Promise((ok,fail)=>{
    calls.push({...job,finish(text){try{deliver(text);ok();}catch(err){fail(err);}}});
  });
  const send=text=>f.cmd('send',{token:f.cmd('preview',{text}).token});
  const finish=async reply=>{calls.at(-1).finish(reply);await step();};
  f.create([a,b],{[a]:'设计'});
  send('旧议题');
  assert.throws(()=>f.preview('replace',a,{target:c}),/讨论尚未停下/);
  await finish('旧提案');
  await finish('旧意见');
  await finish('旧结论');
  f.change('replace',a,{target:c});
  f.reboot();
  send('新议题');
  assert.equal(identity(calls.at(-1).item),c);
  assert.doesNotMatch(calls.at(-1).prompt,/旧议题|旧提案|旧意见|旧结论/);
  assert.match(calls.at(-1).prompt,/你已接入圆桌，席位为「设计」/);
  await finish('新提案');
  assert.equal(identity(calls.at(-1).item),b);
  assert.match(calls.at(-1).prompt,/本桌成员或称呼有变/);
  await finish('新意见');
  await finish('新结论');
  assert.equal(f.table.rosterChanged[b],undefined);
  assert.equal(f.table.posts[1].author,a);
  assert.equal(f.table.posts[5].author,c);
});
