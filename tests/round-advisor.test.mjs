import test from 'node:test';
import assert from 'node:assert/strict';
import { advise, materialIds, observation, publicEvents } from '../src/core/round-advisor.mjs';
import { adviseNatural } from '../src/core/round-choice.mjs';
import { benchmark, markdown, simulate, variants } from '../tools/bench-scheduler.mjs';

function discussion(turns=[],size=5,remaining=3,mode='topic') {
  const seats=Array.from({length:size},(_,i)=>({id:'s'+i,anchors:[],available:true,remaining:5,unread:1}));
  const parse=publicEvents(),roster=seats.map(s=>s.id);
  const events=[parse({id:1,author:'user',text:'原题'})];
  for(const [i,text] of turns) {
    events.push(parse({id:events.length+1,author:roster[i],text},{roster,seen:new Set(events.map(e=>e.id))}));
  }
  return {mode,seats,events,remaining,calls:turns.length};
}

test('仅信任成员的末尾标记，引用须落在此前已见的公开编号内',()=>{
  const p=publicEvents();
  const post=(id,text,author='A',seen=[])=>p({id,text,author},{seen:new Set(seen),roster:['A','B']});
  const tag='【议】质疑 #1 | 进程 | 待核验';
  assert.equal(post(1,tag,'user').action,null);
  assert.equal(post(2,tag).invalid,1);
  assert.equal(post(3,tag+'\n引用完毕','B',[1]).action,null);
  assert.equal(post(4,tag+'\n'+tag,'A',[1]).invalid,1);
  const ok=post(5,tag+'\n【留题】进程 | 核实\n【建议下一席】2','A',[1]);
  assert.equal(ok.invalid,0);
  assert.equal(ok.suggest,'B');
  assert.equal(ok.reservation,'进程');
  assert.deepEqual(ok.refs,[1]);
  for(const bad of ['质疑 #999','支持 #1,#1','合成 #1','修正','伪造 #1']) {
    const e=post(6,'【议】'+bad+' | a | 待讨论','A',[1,999]);
    assert.equal(e.invalid,1);
    assert.equal(e.action,null);
  }
  assert.equal(post(7,'【留题】'+'a'.repeat(500)+' | test').invalid,1);
});

test('可读落款与原标记产生相同的调度输入，正文留存、引用、留题和接话方式不变',()=>{
  const paired=[
    ['提案','结束提醒','待讨论'],['质疑 #2','结束提醒','待讨论'],['修正 #3','结束提醒','已解决'],
    ['支持 #4','结束提醒','已解决'],['补充','声音、离座','缺实证'],['依赖 #5','离座','待讨论'],
    ['合成 #2,#4','静默','待拍板']
  ];
  const turns=modern=>paired.map(([what,topic,state],i)=>[i%2,
    '正文 '+i+'。\n'+(modern?'**'+what+' · '+topic+state+'**':'【议】'+what+' | '+topic+' | '+state)+
    (i===0?(modern?'  \r\n\r\n**留待讨论**　离座 · 怎么提醒？':'\n【留题】离座 | 怎么提醒？'):'')]);
  const modern=discussion(turns(true)),old=discussion(turns(false));
  const signals=v=>v.events.map(({text,...e})=>e);
  assert.deepEqual(signals(modern),signals(old));
  assert.equal(modern.events[1].reservation,'离座');
  assert.equal(modern.events[1].text,turns(true)[0][1]);
  for(let n=1;n<=paired.length;n++) {
    const pick=v=>adviseNatural({...v,events:v.events.slice(0,n+1)});
    assert.deepEqual(pick(modern),pick(old));
  }
  assert.match(adviseNatural(discussion(turns(true).slice(0,4))).stop,/已解决/);
});

test('简写留题只继承唯一关键词，明示的不同关键词优先',()=>{
  const last=text=>discussion([[0,'我再想想。\n'+text]]).events.at(-1);
  const short='**留待讨论**　用户离开座位时如何提醒？';
  assert.equal(last('**补充 · 结束提醒待讨论**\n'+short).reservation,'结束提醒');
  assert.equal(last('**补充 · 结束提醒、声音待讨论**\n'+short).reservation,null);
  assert.equal(last(short).reservation,null);
  assert.equal(last('**补充 · 提醒待讨论**\n**留待讨论** 离座 · 如何检测？').reservation,'离座');
});

test('空口声称解决、转述、代码示例、用户落款和未收到的引用不能替成员表态',()=>{
  const line='**支持 #1 · 提醒已解决**';
  const read=publicEvents(),seen=new Set([1]);
  assert.equal(read({id:1,author:'user',text:line}).action,null);
  const event=(text,readSet=seen)=>read({id:2,author:'A',text},{seen:readSet});
  for(const text of ['问题已解决','支持 #1 · 提醒已解决','> '+line,'    '+line,'正文\n'+line+'\n补充说明',
    '~~~md\n'+line,'```\n'+line+'\n```','**我支持 · 提醒已解决**','**支持 #1 · 提醒已解决** 仅举例']) {
    assert.equal(event(text).action,null,text);
  }
  assert.equal(event(line,new Set()).invalid,1);
  assert.equal(event(line+'\n【议】支持 #1 | 提醒 | 已解决').invalid,1);
  assert.equal(event('**支持 #1 · 提醒已解决**').hasBody,false);
  assert.equal(event('**质疑 #3 · 提醒待讨论**').invalid,1);
  assert.equal(event('**合成 #1 · 提醒待拍板**').invalid,1);
});

test('停止、预算、可用性和用户选择优先于建议，不自行改派',()=>{
  const v=discussion([[0,'【建议下一席】2']]);
  assert.equal(advise(v).seat,'s1');
  assert.equal(advise({...v,requested:'s3'}).seat,'s3');
  assert.ok(advise({...v,stopped:true,requested:'s3'}).stop);
  assert.ok(advise({...v,remaining:0,requested:'s3'}).stop);
  v.seats[1].remaining=0;
  assert.ok(advise({...v,requested:'s1'}).stop);
  for(const s of v.seats) s.available=false;
  assert.ok(advise(v).stop);
});

test('同一争议只换版本仍会引入外部席位，最后一次不盲提',()=>{
  const v=discussion([[0,'【议】提案 | 锁 | 待讨论'],[1,'【议】质疑 #2 | 锁 | 待核验'],
    [0,'【议】修正 #2 | 锁 | 已解决'],[1,'【议】质疑 #4 | 锁 | 待核验']]);
  v.seats[3].anchors=['锁'];
  assert.equal(advise(v).seat,'s3');
  assert.equal(advise(v).task,'challenge');
  v.seats[3].anchors=[];
  assert.equal(advise(v).task,'explore');
  assert.equal(advise({...v,remaining:1}).task,'challenge');
  assert.deepEqual(materialIds(v,advise(v),new Set([1,2,3,4,5])),[1]);
});

test('合成只列出尚未读到的提案与原题，已见材料不重复',()=>{
  const v=discussion([0,1,2].map(i=>[i,'新的灵感\n【议】提案 | 支线 | 待讨论']),4,3,'brainstorm');
  const d=advise(v);
  assert.equal(d.task,'synthesize');
  assert.deepEqual(materialIds(v,d,new Set([1,2,4])),[1,2,4]);
  assert.deepEqual(materialIds(v,d,new Set()),[]);
});

test('已经参与的标签匹配者不霸占第三方复核机会，单字和空标记不算重复',()=>{
  const v=discussion([[0,'【议】质疑 #1 | 锁 | 待讨论'],[1,'已给出反例'],[2,'【议】质疑 #1 | 锁 | 待核验']],4);
  v.seats[1].anchors=['锁'];
  assert.equal(advise(v).seat,'s3');
  assert.ok(advise(discussion([[0,'甲'],[1,'乙'],[0,'丙']],2)).seat);
  assert.ok(advise(discussion([[0,'【建议下一席】2'],[1,'【建议下一席】1']],2)).seat);
});

test('连续支持只触发一次检查，不推断真假或把同意当成授权',()=>{
  const a=[0,'【议】提案 | 时间 | 待讨论'],agree=i=>[i,'【议】支持 #2 | - | 待讨论'];
  const v=discussion([a,agree(1),agree(2)]);
  assert.equal(advise(v).task,'audit');
  assert.notEqual(advise(discussion([a,agree(1),agree(2),agree(3)])).task,'audit');
  assert.notEqual(advise({...v,mode:'chat'}).task,'audit');
});

test('两席连续八步依赖同一前提时，短句和相同措辞不阻断推导',()=>{
  const rows=[[0,'基础\n【议】提案 | 推导 | 待讨论']];
  for(let i=1;i<=8;i++) {
    rows.push([i%2,'再推进一步\n【议】依赖 #'+(i+1)+' | 推导 | 待核验']);
    const d=advise(discussion(rows,2));
    assert.equal(d.seat,'s'+((i+1)%2));
    assert.equal(d.task,'develop');
    assert.deepEqual(adviseNatural(discussion(rows,2)),d);
  }
});

test('三席六步独立前缀对照：质疑先由作者回答，修正后第三席不用等到末次',()=>{
  const rows=[
    [0,'甲方案。\n【议】提案 | 路线 | 待讨论'],
    [1,'换乘有困难。\n【议】质疑 #2 | 路线 | 待讨论'],
    [0,'改为直达。\n【议】修正 #3 | 路线 | 待讨论'],
    [1,'直达要提前。\n【议】依赖 #4 | 班次 | 待讨论'],
    [0,'可以先订票。']
  ];
  // Compare choices at identical prefixes only, without assuming what an
  // earlier third speaker would have said.
  const at=n=>discussion(rows.slice(0,n),3,6-n);
  assert.deepEqual([1,2,3,4,5].map(n=>adviseNatural(at(n),{balanced:false}).seat),['s1','s0','s1','s0','s2']);
  assert.deepEqual([1,2,3,4,5].map(n=>adviseNatural(at(n)).seat),['s1','s0','s2','s2','s2']);
  assert.equal(adviseNatural(at(2)).task,'resolve');
  assert.equal(adviseNatural(at(3)).task,'respond');
  assert.equal(adviseNatural({...at(3),requested:'s1'}).seat,'s1');
  for(const mode of ['topic','brainstorm','chat']) {
    const view={...at(5),mode};
    const choice=adviseNatural(view);
    assert.equal(choice.task,mode==='chat'?'respond':'review');
    assert.notEqual(observation(view,new Map([['s2',new Set([1,2,3,4,5,6])]]),null,choice).task,'暂停');
  }
});

test('依赖可接力一次，接近上限先留出未发言席及回应机会，未读为空、无余量和缺席不占名额',()=>{
  const rows=[[0,'提出换乘。\n【议】提案 | 路线 | 待讨论'],[1,'估算。\n【议】依赖 #2 | 路线 | 待讨论']];
  const wide=discussion(rows,5,5);
  assert.equal(adviseNatural(wide).seat,'s0');
  assert.equal(adviseNatural(wide).task,'develop');
  const tight={...wide,remaining:4};
  assert.equal(adviseNatural(tight).seat,'s2');
  for(const change of [{remaining:0},{available:false},{unread:0}]) {
    const seats=tight.seats.map(s=>s.id==='s2'?{...s,...change}:s);
    assert.equal(adviseNatural({...tight,seats}).seat,'s0');
    assert.equal(adviseNatural({...tight,seats,remaining:3}).seat,'s3');
  }
  rows.push([0,'继续估算。\n【议】依赖 #3 | 路线 | 待讨论']);
  assert.equal(adviseNatural(discussion(rows,5,10)).seat,'s2');
  rows.push([2,'需重新核对。\n【议】质疑 #3 | 路线 | 待讨论']);
  assert.equal(adviseNatural(discussion(rows,5,2)).seat,'s1');
});

test('两席连续确认同一焦点已解决可提前停，支持或错误标记无法冒充',()=>{
  const first=[0,'直接走。\n【议】提案 | 线路 | 已解决'];
  const second=[1,'这个可行。\n【议】支持 | 线路 | 已解决'];
  const both=discussion([first,second],4,10);
  assert.match(adviseNatural(both).stop,/已解决/);
  assert.ok(adviseNatural(both,{balanced:false}).seat);
  assert.match(adviseNatural(discussion([first,[1,'可行。\n【议】支持 #2 | - | 已解决']])).stop,/已解决/);
  const open=[
    [first],[first,[0,second[1]]],[first,[1,'没有标记。']],
    [first,[1,'【议】支持 | 线路 | 已解决']],
    [first,[1,'需核实。\n【议】质疑 #2 | 线路 | 已解决']],
    [first,[1,'可以。\n【议】支持 #999 | 线路 | 已解决']],
    [first,[1,second[1]+'\n【留题】缺少方向']],
    [first,[1,'时间确定。\n【议】补充 | 时间 | 已解决']],
    [[0,'车票已买。'],[1,'时间已定。'],[2,'确认。\n【议】支持 #2 | 线路 | 已解决'],[3,'收到。\n【议】支持 #3 | 线路 | 已解决']],
    [first,[1,'可以。\n【议】支持 #2 | 线路 | 待讨论']]
  ];
  for(const rows of open) assert.ok(adviseNatural(discussion(rows)).seat,JSON.stringify(rows));
  const interrupted=discussion([first,second]);
  interrupted.events.splice(2,0,{...interrupted.events[0],id:3});
  interrupted.events.at(-1).id=4;
  assert.ok(adviseNatural(interrupted).seat);
});

test('证据不全的质疑只阻止误停，不产生引用、锚点或点名优先权',()=>{
  const parse=publicEvents();
  parse({id:1,author:'user',text:'题目'});
  for(const [id,incomplete,ref] of [[2,false,1],[3,true,1],[4,true,999]]) {
    const e=parse({id,author:'A',text:'有问题。\n【议】质疑 #'+ref+' | 南线 | 待解'},
      {seen:new Set(),incomplete});
    assert.equal(e.invalid,1);
    assert.deepEqual([e.action,e.refs,e.anchors],[null,[],[]]);
    assert.equal(!!e.uncertainChallenge,id===3);
  }
});

test('共同引用用户原题不足以合并不同分题，同一焦点仍可收口',()=>{
  const first=[0,'路线已定。\n【议】支持 #1 | 路线 | 已解决'];
  const next=target=>adviseNatural(discussion([first,[1,'确认了。\n【议】支持 #1 | '+target+' | 已解决']]));
  assert.ok(next('颜色').seat);
  assert.match(next('路线').stop,/已解决/);
});

test('回应仍在待解时，其他分题的共识不能清除质疑',()=>{
  for(const status of ['待解','待核验','待拍板','缺实证','待讨论']) {
    const rows=[[0,'走南线。\n【议】提案 | 路线 | 待讨论'],[1,'南线关闭。\n【议】质疑 #2 | 路线 | 待讨论'],
      [2,'还得问场地。\n【议】补充 #3 | 路线 | '+status],
      [0,'定蓝色。\n【议】支持 | 颜色 | 已解决'],[1,'颜色确认。\n【议】支持 | 颜色 | 已解决']];
    assert.ok(adviseNatural(discussion(rows)).seat,status);
  }
});

test('未回应质疑阻止提前判定解决，异席明确回应后可停',()=>{
  const rows=[[0,'走南线。\n【议】提案 | 线路 | 待讨论'],[1,'南线关闭。\n【议】质疑 #2 | 线路 | 待讨论'],
    [0,'改走北线。\n【议】修正 #2 | 线路 | 已解决'],[2,'同意。\n【议】支持 #4 | 线路 | 已解决']];
  assert.ok(adviseNatural(discussion(rows)).seat);
  rows[2]=[0,'改走北线。\n【议】修正 #3 | 线路 | 已解决'];
  assert.match(adviseNatural(discussion(rows)).stop,/已解决/);
});

test('确认续聊只重新选择下一席，正常早停仍有效且不越过用户、名单、余量与未读',()=>{
  for(const status of ['已解决','待拍板','缺实证']) {
    const v=discussion([0,1].map(i=>[i,'观点'+i+'\n【议】补充 | 同一项 | '+status]),2);
    const before=structuredClone(v);
    const again=view=>adviseNatural(view,{resume:true});
    assert.ok(adviseNatural(v).stop);
    assert.equal(again(v).seat,'s0');
    assert.ok(adviseNatural(v).stop);
    assert.ok(again({...v,stopped:true}).stop);
    assert.ok(again({...v,remaining:0}).stop);
    assert.ok(again({...v,requested:'s2'}).stop);
    assert.deepEqual(v,before);
    for(const change of [{remaining:0},{available:false},{unread:0}])
      assert.ok(again({...v,seats:v.seats.map(s=>({...s,...change}))}).stop);
  }
  const loop=discussion([0,1,0,1].map(i=>[i,'重复。\n【议】质疑 #1 | 同一项 | 待讨论']),2);
  const repeat=discussion([[0,'好'],[1,'好'],[0,'好']],2);
  for(const v of [loop,repeat]) {
    assert.ok(adviseNatural(v).stop);
    assert.ok(adviseNatural(v,{resume:true}).seat);
  }
});

test('留题只对近期命中生效，覆盖后旧条件失效',()=>{
  const first=[0,'A\n【留题】锁 | 继续核对'];
  const hit=[2,'B\n【议】补充 | 锁 | 待讨论'];
  const v=discussion([first,[1,'C\n【建议下一席】3'],hit],3);
  v.events.at(-1).suggest='s1';
  assert.equal(advise(v).seat,'s0');
  assert.equal(advise(v,{reservations:false}).seat,'s1');
  const replaced=discussion([first,[1,'C'],[0,'【留题】新条件 | 另议'],hit],3);
  assert.equal(advise(replaced).seat,'s1');
  const expired=discussion([first,[1,'C'],[2,'D'],[1,'E'],[2,'F'],hit],3);
  expired.events.at(-1).suggest='s1';
  assert.equal(advise(expired).seat,'s1');
});

test('双席反复、缺事实、用户取舍分别给出明确停因，新指令覆盖原建议',()=>{
  for(const status of ['待拍板','缺实证']) {
    const v=discussion([0,1].map(i=>[i,'【议】补充 | - | '+status]),2);
    assert.match(advise(v).stop,/用户|事实/);
    v.events.push({...v.events[0],id:4});
    assert.equal(advise(v).task,'respond');
  }
  const loop=discussion([0,1,0,1].map(i=>[i,'【议】质疑 #1 | 同一项 | 待讨论']),2);
  assert.match(advise(loop).stop,/重复交锋/);
});

test('重复冷却须等到新材料被各席看过，尚有缺席者不能推断收敛',()=>{
  const v=discussion([[0,'A'],[1,'没了'],[2,'没了'],[1,'没了']],3);
  assert.ok(advise(v).seat);
  v.events.push({...v.events.at(-1),author:'s0',id:6});
  assert.match(advise(v).stop,/重复/);
  v.seats[1].available=false;
  assert.ok(advise(v).seat);
});

test('裁判不泄露答案、到席时间或种子，拒绝越权，配对随机策略共用相同前缀',()=>{
  const check=(view,random)=>{
    assert.deepEqual(Object.keys(view).sort(),['calls','events','mode','remaining','seats']);
    for(const s of view.seats) assert.deepEqual(Object.keys(s).sort(),['anchors','available','id','remaining','unread']);
    return variants.random.decide(view,random);
  };
  assert.throws(()=>simulate(0,4,()=>({seat:'ghost',task:'respond'})),/越权/);
  const picks=new Set();
  for(let seed=1;seed<=99;seed+=2) {
    const run=n=>simulate(6,n,check,{trace:true}).steps;
    const a=run(seed), b=run(seed+1);
    assert.deepEqual(a.map(e=>e.seat),b.map(e=>e.seat));
    picks.add(simulate(5,seed,'random',{trace:true}).steps[0].seat);
  }
  assert.equal(picks.size,5);
});

test('对照可复现，配对统计按相同前缀计分，每个策略均受个人与总次数上限约束',()=>{
  const report=benchmark(3,1501);
  assert.equal(markdown(report),markdown(benchmark(3,1501)));
  for(const r of Object.values(report.overall)) {
    assert.equal(r.runs,30);
    assert.ok(r.found<=r.total && r.found<=r.calls);
  }
  for(const [name,p] of Object.entries(report.pairs)) {
    assert.ok(p.calls<=report.overall[name].calls && p.calls<=report.overall.advisor.calls);
    assert.ok(p.advisor<=p.calls && p.base<=p.calls);
  }
});
