import test from 'node:test';
import assert from 'node:assert/strict';
import { advise, publicEvents } from '../src/core/round-advisor.mjs';
import { adviseV1, publicWatches } from './scheduler-v1.mjs';
import { matrix, probe, referenceCheck, run } from '../tools/bench-scheduler-v1.mjs';

const watch='以后再看续航。\n【留题】夜航 | 核对照明';
const hit='今晚需要照明。\n【议】补充 | 夜航 | 待讨论';

function prior(posts=[{author:'B',text:watch}],roster='ABC') {
  return {
    tableId:'desk-1',roundIndex:1,seats:[...roster].map(id=>({id})),
    posts:posts.map((p,i)=>({id:i+1,public:true,...p}))
  };
}

// All seats start with identical metadata. Only previously shared events
// and the actual per-seat delivery history can distinguish two candidates.
function discussion(turns=[['C',hit]],roster='ABC') {
  const ids=[...roster],parse=publicEvents();
  const events=[parse({id:1,author:'user',text:'讨论渡口市集'})];
  for(const [author,text] of turns) {
    const seen=new Set(events.map(e=>e.id));
    events.push(parse({id:events.length+1,author,text},{roster:ids,seen}));
  }
  const seats=ids.map(id=>({
    id,anchors:[],available:true,remaining:6-events.filter(e=>e.author===id).length,
    unread:events.length-(events.findLast(e=>e.author===id)?.id??0)
  }));
  return {tableId:'desk-1',roundIndex:2,mode:'topic',calls:turns.length,remaining:4,events,seats};
}

test('同桌相邻轮的公开留题只打破平局，跨桌、跨轮和关闭延续均回到原序',()=>{
  const v={...discussion(),previous:publicWatches(prior())};
  assert.equal(advise(v).seat,'A');
  assert.equal(adviseV1(v).seat,'B');
  assert.equal(adviseV1(v,{carry:false}).seat,'A');
  for(const change of [{tableId:'desk-2'},{roundIndex:1},{roundIndex:3},{previous:undefined}])
    assert.equal(adviseV1({...v,...change}).seat,'A');
});

test('换序按成员身份延续，不转给占据原席号的新成员',()=>{
  const previous=publicWatches(prior());
  const moved={...discussion([['C',hit]],'ACB'),previous};
  assert.equal(advise(moved).seat,'A');
  assert.equal(adviseV1(moved).seat,'B');
  assert.equal(adviseV1({...discussion([['C',hit]],'AXC'),previous}).seat,'A');
});

test('用户、非成员、非公开、定向和撤回消息，以及无效尾行都不产生条件',()=>{
  const v=discussion();
  for(const p of [
    {author:'user'},{public:false},{public:undefined},{private:true},{withdrawn:true},
    {text:watch+'\n引用结束'},{text:watch+'\n【留题】夜航 | 重复'},
    {text:'【留题】夜航'},{text:'【留题】夜航 | '},{text:'【留题】夜 航 | 续航'}
  ]) {
    const previous=publicWatches(prior([{author:'B',text:watch,...p}]));
    assert.deepEqual(previous.watches,[]);
    assert.equal(adviseV1({...v,previous}).seat,'A',JSON.stringify(p));
  }
  // B was not a member when this post was written, but is a valid seat today.
  assert.equal(adviseV1({...v,previous:publicWatches(prior(undefined,'AC'))}).seat,'A');
});

test('快照只保留稳定身份和最新公开词，乱序旧帖与私密新帖都不覆盖',()=>{
  const input=prior([
    {id:5,author:'B',text:watch+'\n【建议下一席】1'},
    {id:3,author:'B',text:'【留题】渡口 | 老提示'},
    {id:7,author:'B',private:true,text:'【留题】靠岸 | 私密资料'}
  ]);
  const previous=publicWatches(input);
  assert.deepEqual(previous,{tableId:'desk-1',roundIndex:1,watches:[{id:'B',tag:'夜航'}]});
  assert.equal(adviseV1({...discussion(),previous}).seat,'B');
});

test('每席最新一条留题覆盖旧词，触发只看最后一条合法锚点且须完全相等',()=>{
  const previous=publicWatches(prior([{author:'B',text:watch},{author:'B',text:'【留题】靠岸 | 核对潮位'}]));
  const pick=turns=>adviseV1({...discussion(turns),previous}).seat;
  assert.equal(pick([['C',hit]]),'A');
  assert.equal(pick([['C','靠岸时检查潮位。']]),'A');
  assert.equal(pick([['C','【议】补充 | 靠岸时间 | 待讨论']]),'A');
  assert.equal(pick([['C','【议】质疑 #999 | 靠岸 | 待核验']]),'A');
  assert.equal(pick([['C','【议】补充 | 时间,靠岸 | 待讨论']]),'B');
  const v=discussion([['C','【议】补充 | 靠岸 | 待讨论'],['D',hit]],'ABCD');
  assert.equal(adviseV1({...v,previous}).seat,'A');
});

test('本轮接话后旧留题不再为该席加分，即使稍后再次命中',()=>{
  const v={...discussion([['A','先谈路线。'],['B','补充一下。'],['C',hit]]),previous:publicWatches(prior())};
  assert.equal(advise(v).seat,'A');
  assert.equal(adviseV1(v).seat,'A');
});

test('成员点名需引用目标作者，越界或引错席不生效，开关可独立复查',()=>{
  const from=ref=>discussion([['A','白天开市。'],['B','下午撤摊。'],
    ['C','确认安排。\n【议】补充 #'+ref+' | 时间 | 待讨论\n【建议下一席】2']]);
  const supported=from(3);
  assert.equal(adviseV1(supported).seat,'B');
  assert.equal(adviseV1(supported,{hints:'off'}).seat,'A');
  for(const n of [1,2,999]) {
    const v=from(n);
    assert.equal(advise(v).seat,'B');
    assert.equal(adviseV1(v,{hints:'all'}).seat,'B');
    assert.equal(adviseV1(v).seat,'A');
  }
});

test('点名可由上轮留题支持，两席都命中时可用点名区分',()=>{
  const previous=publicWatches(prior([{author:'A',text:watch},{author:'B',text:watch}]));
  const v={...discussion([['C',hit+'\n【建议下一席】2']]),previous};
  assert.equal(adviseV1(v).seat,'B');
  assert.equal(adviseV1(v,{hints:'off'}).seat,'A');
  assert.equal(adviseV1({...v,roundIndex:3}).seat,'A');
});

test('留题不覆盖用户指令、停止、总预算、单席余量、可用性和收件边界',()=>{
  const v={...discussion(),previous:publicWatches(prior())};
  assert.equal(adviseV1({...v,requested:'A'}).seat,'A');
  assert.ok(adviseV1({...v,requested:'B',stopped:true}).stop);
  assert.ok(adviseV1({...v,requested:'B',remaining:0}).stop);
  for(const change of [{remaining:0},{available:false},{unread:0}]) {
    const seats=v.seats.map(s=>s.id==='B'?{...s,...change}:s);
    assert.equal(adviseV1({...v,seats}).seat,'A');
    assert.ok(adviseV1({...v,seats,requested:'B'}).stop);
  }
  // An unread gap is a higher-priority V0 signal than a roster tie.
  const seats=v.seats.map(s=>s.id==='B'?{...s,unread:1}:s);
  assert.equal(adviseV1({...v,seats}).seat,'A');
});

test('连续依赖沿原推导链交替，留题命中的未发言者不截断推导',()=>{
  const previous=publicWatches(prior([{author:'C',text:'【留题】递推 | 检查边界'}]));
  const turns=[['A','换元。\n【议】提案 | 递推 | 待讨论']];
  for(let i=1;i<=6;i++) {
    turns.push([i%2?'B':'A','继续。\n【议】依赖 #'+(i+1)+' | 递推 | 待核验']);
    const v={...discussion(turns),previous};
    const d=adviseV1(v);
    assert.equal(d.task,'develop');
    assert.equal(d.seat,i%2?'A':'B');
    assert.equal(d.seat,advise(v).seat);
  }
});

test('创建快照和重复观察不修改原始帖子、当前事件、席位或已有快照',()=>{
  const input=prior(), raw=structuredClone(input);
  const v={...discussion([['C',hit+'\n【建议下一席】1']]),previous:publicWatches(input)};
  const before=structuredClone(v);
  const first=adviseV1(v);
  assert.equal(first.seat,'B');
  assert.deepEqual(adviseV1(v),first);
  assert.deepEqual(v,before);
  assert.deepEqual(input,raw);
});

test('已决定停止、待拍板、明确下一席和单席上限优先于候补建议',()=>{
  const previous=publicWatches(prior([{author:'C',text:watch}],'ABCDE'));
  const hint=['A',hit+'\n【建议下一席】4'];
  const miss=['C','没查到。\n【议】补充 | 夜航 | 缺实证'];
  const make=turns=>({...discussion(turns,'ABCDE'),previous});
  const v=make([hint,miss]);
  const second=view=>adviseV1(view,{second:true});
  assert.equal(adviseV1(v).seat,'B');
  assert.equal(second(v).seat,'D');
  assert.equal(second({...v,requested:'E'}).seat,'E');
  assert.ok(second({...v,stopped:true}).stop);
  assert.ok(second({...v,remaining:0}).stop);
  const ballot='【议】补充 | 夜航 | 待拍板';
  assert.ok(second(make([['A',ballot],['C',ballot]])).stop);
  for(const change of [{remaining:0},{unread:0},{available:false}]) {
    const seats=v.seats.map(s=>s.id==='D'?{...s,...change}:s);
    assert.equal(second({...v,seats}).seat,'B');
  }
});

test('候补只跟随留题席紧接着在原词上声明缺证，不猜另一条线索或隐式沉默',()=>{
  const previous=publicWatches(prior([{author:'C',text:watch}],'ABCDE'));
  const before=['A','【议】补充 | 夜航,潮汐 | 待讨论\n【建议下一席】4'];
  for(const reply of ['没有资料','【议】补充 | 夜航 | 待讨论','【议】补充 | 潮汐 | 缺实证']) {
    const v={...discussion([before,['C',reply]],'ABCDE'),previous};
    assert.equal(adviseV1(v,{second:true}).seat,'B');
  }
  const v={...discussion([before,['C','先谈船票'],['E','【议】补充 | 夜航 | 缺实证']],'ABCDE'),previous};
  assert.equal(adviseV1(v,{second:true}).seat,'B');
});

test('缺失公开线索时，各种人数和模式均服从原顺序；本轮无静态专长标签',()=>{
  for(const mode of ['topic','brainstorm','chat']) {
    for(const roster of ['AB','ABC','ABCD','ABCDE','ABCDEFGH']) {
      const v={...discussion([['A',hit]],roster),mode};
      assert.deepEqual(adviseV1(v),advise(v));
      const id=roster.at(-1);
      v.previous=publicWatches(prior([{author:id,text:watch}],roster));
      assert.equal(adviseV1(v).seat,id);
      v.seats[1].anchors.push('无关信息');
      assert.equal(adviseV1(v).seat,id);
    }
  }
});

test('同一输入隐藏三种持有人，三种模式与全座次各自守恒，不能从不可见资料获益',()=>{
  for(const mode of ['topic','brainstorm','chat']) {
    const rows=matrix([mode]);
    for(const r of rows) {
      assert.equal(r.n,6);
      assert.equal(r.oneC+r.oneD+r.oneE,r.n);
      assert.equal(r.twoC+r.twoD+r.twoE,2*r.n);
      assert.equal(r.plainC+r.plainD+r.plainE,2*r.n);
      if(r.profile==='none') assert.deepEqual([r.oneC,r.oneD,r.oneE],[2,2,2]);
    }
    const conflict=rows.filter(r=>r.profile==='conflict');
    const counts=k=>{const r=conflict.find(x=>x.policy===k);return [r.oneC,r.oneD,r.oneE,r.twoC,r.twoD,r.twoE]};
    assert.deepEqual(counts('v0'),[0,6,0,3,6,3]);
    assert.deepEqual(counts('v1'),[6,0,0,6,3,3]);
    assert.deepEqual(counts('second'),[6,0,0,6,6,0]);
    assert.deepEqual(counts('watchOnly'),[0,6,0,6,6,0]);
  }
});

test('留题过时会挤掉真专家，双信号都错时要留下失败样本',()=>{
  assert.deepEqual(probe('v0','topic','EDC','watch',1),['E']);
  assert.deepEqual(probe('v1','topic','EDC','watch',1),['C']);
  assert.deepEqual(probe('second','topic','EDC','conflict',2),['C','D']);
  assert.deepEqual(probe('second','topic','EDC','conflict',2,false),['C','E']);
  assert.deepEqual(probe('watchOnly','topic','EDC','conflict',2),['D','C']);
});

test('可靠引用能核实指向，不能证明被推荐者手上有答案',()=>{
  const rows=referenceCheck();
  for(const r of rows) assert.equal(r.ifC+r.ifD,2);
  const v1=rows.filter(r=>r.policy==='v1');
  assert.deepEqual(v1.map(r=>[r.type,r.ifC,r.ifD]),[
    ['unlinked',1,1],['unseen',1,1],['linked',0,2],
  ]);
});

test('单轮回归可复现，参数有边界，所有基线面对同一批目标',()=>{
  const study=run(4,70825);
  assert.deepEqual(study.regression,run(4,70825).regression);
  for(const r of Object.values(study.regression)) {
    assert.equal(r.total,study.regression.v0.total);
    assert.ok(r.calls<=4*10*8);
    assert.ok(r.wins+r.losses<=40);
  }
  for(const args of [[0,1],[1,0],[1.5,1],[10,2**32]]) assert.throws(()=>run(...args),RangeError);
});
