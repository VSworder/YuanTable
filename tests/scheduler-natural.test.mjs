import test from 'node:test';
import assert from 'node:assert/strict';
import { publicEvents } from '../src/core/round-advisor.mjs';
import { adviseV1 } from './scheduler-v1.mjs';
import { adviseNatural } from './scheduler-natural.mjs';
import { metadata, matrix, run } from '../tools/bench-scheduler-natural.mjs';

const tag='渡口夜航';
function post(id,author,action,refs=[],anchor=tag) {
  return {id,author,public:true,hasBody:true,action,refs,anchors:[anchor],status:'待讨论',invalid:0};
}

function fixture(source={},use={}) {
  const roster=['A','B','C','D'],parse=publicEvents();
  const previous={tableId:'desk',roundIndex:1,seats:roster.map(id=>({id})),watches:[],
    events:[post(1,'A','提案',[],'地形'),post(2,'C','补充',[],'照明'),
      {...post(3,'B','提案'),...source},{...post(4,'D','依赖',[3]),...use}],
    receipts:new Map([[3,new Set([1,2])],[4,new Set([1,2,3])]])};
  const events=[parse({id:8,author:'user',text:'继续规划活动。'}),
    parse({id:9,author:'D',text:'补充限制。\n【议】补充 | '+tag+' | 待讨论'},{roster,seen:new Set([8])})];
  const seats=roster.map(id=>({id,available:true,remaining:2,unread:id==='D'?0:2,anchors:[]}));
  return {tableId:'desk',roundIndex:2,mode:'topic',calls:1,remaining:4,events,seats,previous};
}

function unchanged(v) {
  const expected=adviseV1(v),actual=adviseNatural(v);
  assert.equal(actual.seat,expected.seat);
  assert.equal(actual.task,expected.task);
  assert.equal(actual.stop,expected.stop);
}

test('有回执的同词异席依赖或合成，才给原贡献者一次优先接话机会',()=>{
  for(const action of ['提案','补充','依赖','修正','合成']) {
    const refs=action==='合成'?[1,2]:['依赖','修正'].includes(action)?[1]:[];
    for(const use of [{action:'依赖',refs:[3]},{action:'合成',refs:[1,3]}]) {
      const v=fixture({action,refs},use);
      assert.equal(adviseV1(v).seat,'A');
      assert.equal(adviseNatural(v).seat,'B');
    }
  }
});

test('隔桌、隔轮、无回执、错条回执和换词均不推断关联',()=>{
  const v=fixture();
  for(const change of [{tableId:'other'},{roundIndex:1},{roundIndex:3},{previous:undefined}])
    unchanged({...v,...change});
  for(const receipts of [undefined,new Map(),new Map([[3,new Set([3])]]),new Map([[4,new Set([1,2])]])])
    unchanged({...v,previous:{...v.previous,receipts}});
  unchanged(fixture({anchors:['夜航']}));
  unchanged(fixture({},{anchors:['渡口夜航时间']}));
  unchanged(fixture({anchors:['渡口']},{anchors:['渡口']}));
});

test('来源与引用两端均须公开、未撤回且是有效成员，不能自引或靠附和得分',()=>{
  for(const bad of [{public:false},{withdrawn:true},{private:true},{author:'user'},{author:'X'},
    {invalid:1},{hasBody:false},{status:'缺实证'},{action:'支持'}]) {
    unchanged(fixture(bad));
    unchanged(fixture({},bad));
  }
  unchanged(fixture({},{author:'B'}));
  unchanged(fixture({},{action:'补充'}));
  unchanged(fixture({},{refs:[2]}));
});

test('同一来源在被引用后又受他席质疑或证伪，不以被反驳次数奖励作者',()=>{
  for(const action of ['质疑','证伪']) {
    const v=fixture();
    v.previous.events.push(post(5,'A',action,[3]));
    v.previous.receipts.set(5,new Set([3,4]));
    unchanged(v);
  }
});

test('不越过显式留题、用户点名、停止、余量与可用性',()=>{
  const v=fixture();
  for(const change of [{requested:'A'},{remaining:0},{stopped:true}]) unchanged({...v,...change});
  for(const change of [{remaining:0},{available:false},{unread:0}])
    unchanged({...v,seats:v.seats.map(s=>s.id==='B'?{...s,...change}:s)});
  v.previous.watches=[{id:'C',tag}];
  assert.equal(adviseNatural(v).seat,'C');
  assert.equal(adviseNatural({...v,requested:'A'}).seat,'A');
});

test('本轮已经发言的来源不能继续凭上一轮贡献占位',()=>{
  const v=fixture();
  const parse=publicEvents();
  v.events=[parse({id:5,author:'user',text:'继续'}),parse({id:6,author:'A',text:'风向'}),
    parse({id:7,author:'B',text:'船期'}),parse({id:8,author:'C',text:'人手'}),
    parse({id:9,author:'D',text:'补充限制。\n【议】补充 | '+tag+' | 待讨论'})];
  v.calls=4;
  unchanged(v);
});

test('上轮证据随稳定会话身份重排，同名或替换后的新席位不沿用旧关联',()=>{
  const v=fixture();
  const keys=new Map([['A','same / first'],['B','same / second'],['C','same / third'],['D','same / last']]);
  for(const s of [...v.seats,...v.previous.seats]) s.id=keys.get(s.id);
  for(const p of [...v.events,...v.previous.events]) if(keys.has(p.author)) p.author=keys.get(p.author);
  v.seats.reverse();
  assert.equal(adviseV1(v).seat,keys.get('C'));
  assert.equal(adviseNatural(v).seat,keys.get('B'));
  v.seats.find(s=>s.id===keys.get('B')).id='same / replacement';
  unchanged(v);
});

test('不访问旧正文、不把触发词写进理由，重复计算不修改原输入或收件集合',()=>{
  const v=fixture(),before=structuredClone(v);
  for(const p of v.previous.events)
    Object.defineProperty(p,'text',{get(){throw Error('禁止读取旧正文');}});
  const d=adviseNatural(v);
  assert.equal(d.seat,'B');
  assert.ok(!d.reason.includes(tag));
  assert.deepEqual(adviseNatural(v),d);
  assert.deepEqual(v,before);
});

test('无标记的发言需两位异席分别收到，再用同一关键词依赖同一条',()=>{
  const v=fixture({action:null,anchors:[]});
  unchanged(v);
  const extra=post(5,'C','依赖',[3]);
  v.previous.events.push(extra);
  unchanged(v);
  v.previous.receipts.set(5,new Set([3]));
  assert.equal(adviseNatural(v).seat,'B');
  assert.equal(adviseNatural(v,{untagged:false}).seat,'A');
  for(const bad of [{author:'D'},{author:'B'},{action:'支持'},{refs:[3,1]},
    {anchors:['渡口']},{anchors:[tag,'渡口']},{private:true},{withdrawn:true}]) {
    v.previous.events[4]={...extra,...bad};
    unchanged(v);
  }
  v.previous.events[4]=extra;
  v.previous.events.push(post(6,'A','质疑',[3]));
  v.previous.receipts.set(6,new Set([3]));
  unchanged(v);
});

test('改变引用标题的对照分支只识别原发言唯一的关键词',()=>{
  const v=fixture({},{anchors:['综合方案']});
  unchanged(v);
  assert.equal(adviseNatural(v,{sourceTag:true}).seat,'B');
  for(const other of [fixture({anchors:['综合方案']}),fixture({anchors:[]}),
    fixture({anchors:['综合方案',tag]},{anchors:['综合方案']})]) {
    assert.deepEqual(adviseNatural(other,{sourceTag:true}),adviseV1(other));
  }
  for(const bad of [{private:true},{withdrawn:true},{public:false},{hasBody:false},{invalid:1},{anchors:[]}]) {
    const other=fixture();
    Object.assign(other.events.at(-1),bad);
    assert.deepEqual(adviseNatural(other,{sourceTag:true}),adviseV1(other));
  }
});

test('合成回放不解析私有、撤回或用户发言，不传出正文，收件记录不随之后补收而改变',()=>{
  const skip=flags=>({id:2,author:'A',...flags,get text(){throw Error('越界读取');}});
  const prev=metadata(['A','B'],[skip({private:true}),skip({withdrawn:true}),skip({public:false}),
    skip({author:'user'}),skip({author:'X'}),
    {id:3,author:'A',text:'仅合成样本正文。\n【议】提案 | 船期 | 待讨论'},
    {id:4,author:'B',text:'没收到。\n【议】依赖 #3 | 船期 | 待讨论'},
    {id:5,author:'B',text:'现在收到。\n【议】依赖 #3 | 船期 | 待讨论',materials:[3]}]);
  assert.equal(prev.events.length,3);
  assert.ok(prev.events.every(p=>!('text' in p) && !('novelty' in p)));
  assert.equal(prev.receipts.get(4).has(3),false);
  assert.equal(prev.events[1].invalid,1);
  assert.equal(prev.receipts.get(5).has(3),true);
  assert.deepEqual(prev.events[2].refs,[3]);
});

test('换座对照同时暴露旧贡献有用和资料转移后选错的结果',()=>{
  const rows=matrix();
  assert.equal(rows.length,8);
  for(const r of rows) {
    assert.equal(r.n,18);
    assert.equal(r.naturalC+r.naturalD+r.naturalE,r.n);
    assert.equal(r.sourceC+r.sourceD+r.sourceE,r.n);
    if(r.profile==='competingWatch') {
      assert.equal(r.naturalD,18);
      continue;
    }
    assert.equal(r.baseC,6);
    const hit=['reused','twoWitnesses'].includes(r.profile);
    assert.equal(r.naturalC,hit?18:6);
    assert.equal(r.sourceC,hit || r.profile==='mixedTags'?18:6);
    assert.equal(r.taggedC,r.profile==='reused'?18:6);
  }
  assert.deepEqual(run(2,1234),run(2,1234));
});
