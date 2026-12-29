import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Rounds} from '../src/core/rounds.mjs';
import {identity,desktopQuota,digest} from '../src/core/session-wire.mjs';
import {snapshot} from '../src/core/relay/agy-desktop.mjs';
import {chargeMeeting} from '../src/core/round-cooperation.mjs';
import {planRows} from '../src/core/round-division.mjs';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(t,separate=false) {
  const root=path.resolve('artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'coop-'));
  const db=new DatabaseSync(':memory:');
  const items=['codex','agy','agy'].map((harness,i)=>({harness,source:harness,title:'模拟'+i,id:randomUUID(),cwd:dir}));
  if(separate) for(const [i,item] of items.entries()){
    item.cwd=path.join(dir,String(i));
    fs.mkdirSync(item.cwd);
  }
  const keys=items.map(identity), [a,b,c]=keys, calls=[];
  const wire={connected:true,blocked:()=>false,list:()=>({items,errors:[]}),close(){},pin:()=>({v:1}),
    send:(job,signal,activity,deliver)=>new Promise((resolve,reject)=>calls.push({...job,fail:reject,
      finish(text='已回报',issue){try{deliver(text,issue);resolve();}catch(e){reject(e);}}})),
    recover:async(job,signal,deliver)=>deliver('核对完成')};
  let r,peer;
  const cmd=(op,args={})=>r.command({op:'round.'+op,peer,...args});
  const restart=()=>{
    r?.close();r=new Rounds(db,dir,()=>{},wire);
    cmd('list');
    if(peer)cmd('open');
    else {peer=cmd('create',{title:'协作',seats:keys}).peer;cmd('mode',{mode:'execute'});}
  };
  restart();
  t.after(()=>{r.close();db.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});});
  const view=()=>cmd('coop.view');
  const act=(op,args={})=>cmd('coop.'+op,{stamp:view().stamp,confirmed:true,...args});
  const step=(no,to,after=[],gate=false)=>({no,to,after,goal:'任务'+no,scope:'只读',acceptance:'回报',locked:true,gate,edit:'',repo:'',review:false});
  const spec={goal:'夜航',leader:a,scope:'仅讨论样例',total:8,minutes:0,
    members:keys.map(key=>({key,cap:4,bias:'正常'})),steps:[step(1,a,[],true),step(2,b,[1]),step(3,c)]};
  const approve=(s=spec)=>act('approve',{token:act('preview',{spec:s}).token});
  const order=no=>{
    const {id,revision,spec}=view(),s=spec.steps.find(x=>x.no===no);
    return {kind:'task',projectId:id,version:revision,stepNo:no,to:s?.to};
  };
  const preview=(no,p={})=>cmd('preview',{work:{...order(no),...p}});
  const send=preview=>cmd('send',{token:preview.token,acceptWork:true});
  const start=n=>send(preview(n));
  const authorize=(organize=false,parallel=true)=>act('runPreview',{organize,parallel});
  const run=(organize=false,parallel=true)=>act('start',{token:authorize(organize,parallel).token});
  return {a,b,c,keys,cmd,act,view,approve,step,spec,order,preview,send,start,calls,restart,wire,authorize,run,db,items,get r(){return r;}};
}

test('批准只冻结计划，禁止裸派发、循环、换人、改权限、过期预览与成员冒充批准',t=>{
  const f=fixture(t),{act,spec,view,cmd}=f;
  assert.throws(()=>act('preview',{spec:{...spec,steps:[f.step(1,f.a,[2]),f.step(2,f.b,[1])]}}),/循环/);
  assert.throws(()=>act('preview',{spec:{...spec,steps:[f.step(1,f.a,[9])]}}),/不存在/);
  const {token}=act('preview',{spec});
  assert.throws(()=>act('approve',{token,confirmed:false}),/确认/);
  act('save',{spec});
  assert.throws(()=>act('approve',{token}),/已变/);
  assert.throws(()=>f.preview(1),/批准/);
  f.approve();
  assert.equal(view().stage,'active');
  assert.throws(()=>f.preview(1,{to:f.b}),/指定成员/);
  assert.throws(()=>cmd('preview',{work:{kind:'task',to:f.a,goal:'x',scope:'y',acceptance:'z'}}),/协作计划/);
  assert.throws(()=>cmd('preview',{work:f.order(1),editMode:'strict'}),/批准/);
  const x=f.preview(1,{scope:'任意改',goal:'越权',sources:[13]});
  assert.doesNotMatch(x.targets[0].materials[0].正文,/任意改|越权/);
  act('revise');
  assert.throws(()=>f.send(x),/重新核对/);
  assert.equal(f.calls.length,0);
});

test('计划负责人和任务执行人分别显示，反重力断连预览不派发、不扣次，重连后仍须确认',async t=>{
  const f=fixture(t),names=f.r.table.names;
  const {detail,token}=f.act('preview',{spec:f.spec});
  assert.ok(detail.includes('计划负责人　'+names[f.a]));
  assert.ok(detail.includes('任务 2　任务执行人 '+names[f.b]));
  f.act('approve',{token});
  const first=f.preview(1);
  assert.ok(first.targets[0].materials[0].正文.startsWith('协作计划 · 任务 1　任务执行人 '+names[f.a]+'　计划负责人 '+names[f.a]+'\n'));
  f.send(first);
  f.calls[0].finish();await tick();
  f.act('accept',{no:1,input:f.view().rows[0].input});
  f.wire.connected=false;
  assert.throws(()=>f.preview(2),/反重力 Sidecar 尚未连接/);
  assert.equal(f.view().info.used,1);
  assert.equal(f.view().rows[1].ready,true);
  assert.equal(f.calls.length,1);
  f.wire.connected=true;
  const second=f.preview(2),title='协作计划 · 任务 2　任务执行人 '+names[f.b]+'　计划负责人 '+names[f.a];
  assert.equal(second.targets[0].key,f.b);
  assert.equal(second.targets[0].materials[0].正文.split('\n')[0],title);
  assert.equal(f.view().info.used,1);
  assert.equal(f.calls.length,1);
  f.send(second);
  assert.ok(f.calls[1].prompt.includes(title));
  f.calls[1].finish();await tick();
  assert.equal(f.view().info.used,2);
  assert.equal(f.r.table.posts[2].text.split('\n')[0],title);
});

test('独立项并行，未验收的前置任务阻断依赖，用户可追加节点，重开不派发，返修使下游失效',async t=>{
  const f=fixture(t);
  f.approve();
  f.start(1);
  f.start(3);
  assert.equal(f.calls.length,2);
  f.act('gate',{no:3});
  assert.throws(()=>f.preview(2),/等任务/);
  f.calls[0].finish('未经用户授权的通过');await tick();
  assert.equal(f.view().rows[0].gate,true);
  assert.throws(()=>f.preview(2),/等任务/);
  f.calls[1].finish();await tick();
  f.restart();
  assert.equal(f.view().info.waiting,2);
  assert.throws(()=>f.act('accept',{no:1,input:999}),/已变/);
  f.act('accept',{no:1,input:f.view().rows[0].input});
  f.start(2);f.calls[2].finish();await tick();
  assert.equal(f.view().rows[1].complete,true);
  f.act('retry',{no:1,input:f.view().rows[0].input});
  assert.equal(f.view().rows[0].ready,true);
  assert.equal(f.view().rows[1].complete,false);
  assert.equal(f.view().info.used,3);
  f.act('end');
  assert.equal(f.view().stage,'none');
  assert.equal(f.view().history.length>2,true);
});

test('空计划和混合分工均可征求建议，导入只补空缺、保留人工节点，协商也计次',async t=>{
  const f=fixture(t);
  for(const existing of [[],[f.spec.steps[0]]]){
    const d=f.act('save',{spec:{...f.spec,steps:existing}});
    const work={kind:'plan',to:f.a,projectId:d.id,version:d.revision};
    f.send(f.cmd('preview',{work}));
    const job=f.calls.at(-1);
    assert.ok(job.prompt.includes('共同边界'));
    job.finish('【分工】1 | 建议设计 | 文本 | 看效果\n【分工】2 | 核对 | 只读 | 结果\n【依赖】2 | 1\n【负责人】2');
    await tick();
    const result=f.act('merge',{spec:d.spec,number:f.view().proposals.at(-1).number});
    assert.equal(result.suggested,f.b);
    assert.deepEqual(result.spec.steps[1].after,[1]);
    if(existing.length)assert.deepEqual(result.spec.steps[0],existing[0]);
    assert.equal(f.view().stage,'draft');
    f.approve(result.spec);
    assert.equal(f.view().info.used,1);
    f.act('end');
    assert.deepEqual(f.cmd('status').plans,[]);
  }
});

test('对话框的分工建议随计划结束收起，原话保留，重开后只显示新建议',async t=>{
  const f=fixture(t),{a,b,c,cmd,view,act,send,spec,calls}=f;
  const suggest=async (work,goal)=>{
    send(cmd('preview',{work:{kind:'plan',...work}}));
    calls.at(-1).finish('【分工】1 | '+goal+' | 仅文字 | 有结果');
    await tick();
  };
  const proposal={to:a,seats:[a,b,c],goal:'临时离席'};
  await suggest(proposal,'初稿');
  await suggest({prior:1,to:b},'复核稿');
  const plans=()=>cmd('status').plans.map(row=>row.number);
  assert.deepEqual(plans(),[3]);
  const draft={...spec,steps:[]};
  const imported=act('merge',{spec:draft,number:3}).spec;
  assert.equal(imported.steps[0].goal,'复核稿');
  f.approve(imported);
  f.start(1);calls.at(-1).finish('已交付');await tick();
  const history=structuredClone(f.r.table.posts);
  act('end');
  assert.equal(f.r.table.coopHistory.at(-1).closedThrough,history.length);
  assert.deepEqual(plans(),[]);
  assert.deepEqual(view().proposals,[]);
  assert.deepEqual(f.r.table.posts,history);
  f.restart();
  assert.deepEqual(plans(),[]);
  assert.throws(()=>cmd('preview',{work:{kind:'plan',to:c,prior:3}}),/分工/);
  assert.throws(()=>act('merge',{spec:draft,number:3}),/导入/);
  assert.equal(calls.length,3);
  const ended=f.r.table.coopHistory.at(-1).events.at(-1).at;
  const clock=t.mock.method(Date,'now',()=>ended-60_000);
  await suggest({...proposal,goal:'休息建议'},'新建议');
  clock.mock.restore();
  assert.deepEqual(plans(),[7]);
  assert.equal(act('merge',{spec:draft,number:7}).spec.steps[0].goal,'新建议');
  f.restart();
  assert.deepEqual(plans(),[7]);
});

test('旧归档按结束时间过滤快捷提案，保留归档后的新建议和当前计划的提案',async t=>{
  const f=fixture(t);
  const work={kind:'plan',to:f.a,seats:[f.a,f.b],goal:'提议'};
  for(const name of ['先前','后来']){
    f.send(f.cmd('preview',{work}));
    f.calls.at(-1).finish('【分工】1 | '+name+' | 只读 | 核对');
    await tick();
  }
  const table=structuredClone(f.r.table);
  const at=table.posts[1].time;
  table.coopHistory=[{id:'old',events:[{at}]}];
  table.posts[2].time=at+1;
  table.posts[3].time=at+2;
  assert.deepEqual(planRows(table).map(r=>r.number),[3]);
  table.posts[2].work.coopId='old';
  assert.deepEqual(planRows(table),[]);
  table.coop={id:'active'};
  table.posts[2].work.coopId='active';
  table.posts[2].time=at-1;
  assert.deepEqual(planRows(table).map(r=>r.number),[3]);
});

test('并发任务与短会共享次数，最后一次不能重复消耗，额度耗尽仍收在途回执',async t=>{
  const f=fixture(t);
  f.approve({...f.spec,total:2,steps:[f.spec.steps[0],f.spec.steps[2]]});
  f.start(1);
  const next=f.preview(3),host={desk:f.r.current,id:f.view().id,peer:f.r.table.peer};
  chargeMeeting(host,f.b,randomUUID());
  assert.throws(()=>f.send(next),/次数/);
  assert.throws(()=>chargeMeeting(host,f.c,randomUUID()),/次数/);
  assert.equal(f.calls.length,1);
  f.calls[0].finish();await tick();
  assert.equal(f.view().info.used,2);
  assert.equal(f.view().rows[0].gate,true);
});

test('服务商明确耗尽才暂停，速率受限不当作余额，回执不明不重试',async t=>{
  const f=fixture(t);
  f.approve();
  f.start(3);
  f.calls[0].fail(Object.assign(Error('rate limit'),{code:'rate_limit'}));await tick();
  assert.equal(f.view().info.stop,'');
  f.start(1);
  f.calls[1].fail(Object.assign(Error('exhausted'),{code:'insufficient_quota'}));await tick();
  assert.match(f.view().info.stop,/服务商/);
  assert.throws(()=>f.preview(2),/额度/);
  f.restart();
  assert.match(f.view().info.stop,/服务商/);
  assert.equal(f.calls.length,2);
});

test('重批不能清零次数，过期和上限重验，禁用席位不可分享',t=>{
  const f=fixture(t);
  const s=structuredClone(f.spec);
  s.members[1].cap=0;
  assert.throws(()=>f.approve(s),/参与成员/);
  s.members[1].cap=1;s.minutes=1;
  f.approve(s);
  const prev=f.preview(1);
  f.r.table.coop.deadline=Date.now()-1;
  assert.throws(()=>f.send(prev),/时限/);
  assert.equal(f.calls.length,0);
});

test('反重力额度耗尽须有本轮匹配的系统错误，不能从发言、限速或其他输入推断',t=>{
  const f=fixture(t),item=f.r.table.seats[1],cfg={desktopBrainDir:item.cwd};
  const file=path.join(item.cwd,item.id,'.system_generated','logs','transcript.jsonl');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const encode=(step_index,type,source,attrs)=>JSON.stringify({step_index,type,source,status:'DONE',...attrs})+'\n';
  const before=encode(5,'PLANNER_RESPONSE','MODEL',{content:'之前的回报'});
  fs.writeFileSync(file,before);
  const {size,step,ino,birthtimeMs,anchor}=snapshot(cfg,item.id);
  const prompt='测试',pin={size,step,ino,birthtimeMs,anchor:digest(anchor)};
  const check=(source,code,content=prompt)=>{
    fs.writeFileSync(file,before+encode(6,'USER_INPUT','USER_EXPLICIT',{content:'<USER_REQUEST>\n'+content+'\n</USER_REQUEST>'})+
        encode(7,'ERROR_MESSAGE',source,{error_code:code,error:'quota_exhausted'}));
    return desktopQuota(cfg,{item,pin,prompt});
  };
  assert.equal(check('SYSTEM','quota_exhausted'),true);
  assert.equal(check('MODEL','quota_exhausted'),false);
  assert.equal(check('SYSTEM','quota_exhausted','另一条'),false);
  assert.equal(check('SYSTEM','RATE_LIMIT_EXCEEDED'),false);
  assert.equal(check('SYSTEM',429),false);
});

test('进入反重力通道后才过期，发布授权前拦下并返还本项占用',async t=>{
  const f=fixture(t);
  f.approve();
  let requested=0;
  f.wire.send=async(_job,_signal,_progress,_deliver,_reviews,ready)=>{
    f.r.table.coop.deadline=Date.now()-1;
    ready();
    requested++;
  };
  f.start(3);await tick();
  assert.equal(requested,0);
  assert.equal(f.view().info.used,0);
  assert.equal(f.cmd('status').pending,false);
  assert.match(f.view().info.stop,/时限/);
  assert.equal(f.cmd('status').posts.at(-1).withdrawn,true);
});

test('核实的回报有命令启动异常时人工验收，改版只作废受影响的成果，已用次数不清零',async t=>{
  const f=fixture(t);
  f.approve();
  f.start(3);
  f.calls[0].finish('一切正常','sandboxStartFailed');await tick();
  const item=f.view().rows[2];
  assert.equal(item.gate,true);
  assert.match(item.notice,/未启动/);
  f.act('accept',{no:3,input:item.input});
  f.start(1);
  f.calls[1].finish();await tick();
  f.act('accept',{no:1,input:f.view().rows[0].input});
  f.act('revise');
  const spec=f.view().spec;
  spec.steps[0].scope='只核对标题';
  spec.total=3;
  assert.throws(()=>f.approve(spec),/总次数/);
  spec.total=5;
  f.approve(spec);
  assert.deepEqual(f.view().rows.map(r=>r.complete),[false,false,true]);
  assert.equal(f.view().info.used,2);
  f.cmd('mode',{mode:'chat'});
  f.cmd('reorder',{seats:[f.c,f.a,f.b]});
  f.cmd('mode',{mode:'execute'});
  assert.equal(f.preview(1).targets[0].key,f.a);
});

test('单席上限与时限独立核实，协作计划不接受同席短会越权和无效依赖',async t=>{
  const f=fixture(t);
  const spec=structuredClone(f.spec);
  spec.members[2].cap=1;
  f.approve(spec);
  f.start(3);
  f.calls[0].finish();await tick();
  f.act('retry',{no:3,input:f.view().rows[2].input});
  assert.throws(()=>f.preview(3),/该席调用次数/);
  assert.throws(()=>f.cmd('preview',{work:{kind:'task',wakeId:'other/request',to:f.a}}),/依赖任务/);
  assert.equal(f.view().rows[0].ready,true);
  assert.equal(f.calls.length,1);
});

const stampOf=j=>j.work.coord.id+' v'+j.work.coord.version;
async function submit(j,summary='界面草图',body='不应转发的回报正文'){
  assert.equal(j.work.coord.role,'produce');
  j.finish(body+'\n【交付】'+stampOf(j)+' | '+summary+' | 已对照需求 | 无');
  await tick();
}
async function inspect(j,decision='通过',note='符合要求'){
  assert.equal(j.work.coord.role,'check');
  j.finish('【核验】'+stampOf(j)+' | '+decision+' | '+note);
  await tick();
}
const gate=(f,no)=>f.act('accept',{no,input:f.view().rows.find(s=>s.no===no).input});
const final=(f,action,args={})=>{
  const card=f.view().outcome;
  return f.act('outcome',{card:card.stamp,version:card.version,action,...args});
};

test('08 另行授权，不能伪造自动派发、沿用旧核对或擅自换工作区',async t=>{
  const f=fixture(t);
  f.approve();
  assert.throws(()=>f.run(true,'yes'),/明确选择/);
  let {detail,token}=f.authorize();
  assert.match(detail,/不会自动加次/);
  assert.match(detail,/原生权限/);
  assert.throws(()=>f.preview(1,{coord:{role:'produce'}}),/协调/);
  assert.throws(()=>f.act('start',{confirmed:false,token}),/变化/);
  f.wire.pin=()=>({v:2});
  assert.throws(()=>f.act('start',{token}),/变化/);
  assert.equal(f.calls.length,0);
  token=f.authorize().token;
  f.act('start',{token});
  assert.equal(f.calls.length,1);
  assert.throws(()=>f.preview(3),/接管/);
  assert.throws(()=>f.act('revise'),/接管/);
  assert.throws(()=>f.run(),/处理/);
  assert.equal(f.view().info.used,1);
  f.act('takeover');
  await submit(f.calls[0]);
  assert.equal(f.calls.length,1);
  assert.equal(f.view().info.live,false);
  assert.throws(()=>f.act('start',{token}),/变化/);
});

test('08 两家并行，人工节点隔断传递，需求方先核验，用户搁置、返修、重验和最终通过相互独立',async t=>{
  const f=fixture(t,true),{calls,view}=f;
  f.approve();
  f.run();
  assert.equal(calls.length,2,view().info.reason);
  assert.deepEqual(calls.map(j=>j.work.stepNo),[1,3]);
  await submit(calls[1],'独立成果');
  await submit(calls[0]);
  assert.equal(calls.length,2);
  assert.equal(view().info.waiting,1);
  assert.equal(view().info.live,true);
  const inbox=()=>f.cmd('recent',{forInbox:true})[0];
  assert.equal(inbox().coordinating,true);
  assert.ok(f.r.busy && f.r.active(f.r.table.peer) && !f.cmd('status').active);
  const [item]=inbox().issues.filter(i=>i.kind==='cooperation');
  assert.equal(item.number,view().rows[0].input);
  assert.ok(item.ticket);
  assert.doesNotMatch(JSON.stringify(inbox()),/界面草图|不应转发/);
  gate(f,1);
  assert(!inbox().issues.some(i=>i.ticket===item.ticket));
  assert.equal(calls[2].work.to,f.b);
  assert.match(calls[2].prompt,/仅文字协调/);
  assert.match(calls[2].prompt,/界面草图/);
  assert.doesNotMatch(calls[2].prompt,/独立成果|不应转发/);
  await inspect(calls[2]);
  assert.equal(calls[3].work.stepNo,2);
  assert.match(calls[3].prompt,/界面草图/);
  assert.doesNotMatch(calls[3].prompt,/独立成果|不应转发/);
  await submit(calls[3],'集成通过');
  assert.equal(view().info.result,'due');
  assert.equal(view().info.live,false);
  const old=view().outcome;
  const [result]=inbox().issues.filter(i=>i.kind==='outcome');
  assert.ok(result.ticket && result.ticket!==old.stamp);
  assert.equal(inbox().coordinating,undefined);
  assert.equal(old.version,1);
  assert.equal(old.parts.length,3);
  assert.deepEqual(old.parts[0].reviewedBy,[f.r.table.names[f.b]]);
  assert.equal(f.cmd('status').outcomes[0].stamp,old.stamp);
  final(f,'shelve');
  assert.ok(!inbox().issues.some(i=>i.kind==='outcome'));
  assert.equal(view().info.result,'shelved');
  f.restart();
  assert.equal(calls.length,4);
  final(f,'repair',{no:1,feedback:'换一套配色'});
  assert.equal(view().info.done,1);
  assert.equal(view().info.used,4);
  f.run();
  assert.match(calls[4].prompt,/换一套配色/);
  assert.equal(calls[4].work.coord.version,2);
  await submit(calls[4],'紫色版');
  assert.equal(calls.length,5);
  gate(f,1);
  assert.equal(calls[5].work.coord.version,2);
  await inspect(calls[5]);
  assert.doesNotMatch(calls[6].prompt,/界面草图/);
  await submit(calls[6],'已合成紫色版');
  assert.equal(view().outcome.version,2);
  assert.throws(()=>f.act('outcome',{card:old.stamp,version:1,action:'pass'}),/版本/);
  final(f,'pass');
  assert.equal(view().info.result,'passed');
  assert.equal(view().info.used,7);
  f.act('end');
  assert.deepEqual(f.cmd('status').outcomes.map(c=>c.state),['repair','passed']);
});

test('08 返修回到原执行人且重新验收，重复返修交用户，未转发非交付正文',async t=>{
  const f=fixture(t),{calls,view}=f;
  f.approve({...f.spec,steps:f.spec.steps.slice(0,2)});
  f.run();
  await submit(calls[0]);gate(f,1);
  await inspect(calls[1],'返修','补离座场景');
  assert.equal(calls[2].work.to,f.a);
  assert.equal(calls[2].work.coord.version,2);
  assert.match(calls[2].prompt,/补离座场景/);
  await submit(calls[2],'增加离座提醒');
  assert.equal(calls.length,3);
  gate(f,1);
  assert.doesNotMatch(calls[3].prompt,/界面草图/);
  await inspect(calls[3],'返修','补耳机情况');
  assert.equal(calls.length,4);
  assert.equal(view().info.live,false);
  assert.match(view().info.reason,/再次要求返修/);
  assert.equal(view().rows[1].complete,false);
});

test('08 首次负责人可改派普通未锁项、加前置和文字协助，不能扩大权限',async t=>{
  const f=fixture(t),{calls,view}=f;
  const s={...f.step(1,f.b,[],true),locked:false};
  f.approve({...f.spec,steps:[s,f.step(2,f.a)],members:f.spec.members.map(m=>({...m,cap:8}))});
  f.run(true);
  assert.equal(calls.length,1);
  assert.match(calls[0].prompt,/【改派】/);
  calls[0].finish('【改派】1 | 3\n【拆分】1 | 2 | 先评审配色\n【先后】2 | 1');
  await tick();
  assert.equal(view().spec.steps.length,3,view().info.reason);
  assert.equal(view().spec.steps[0].to,f.c);
  assert.equal(view().spec.steps[0].gate,true);
  assert.equal(calls[1].work.stepNo,2);
  await submit(calls[1]);
  assert.equal(calls[2].work.stepNo,3);
  assert.match(calls[2].prompt,/仅文字协调/);
  assert.match(calls[2].prompt,/先评审配色/);
  assert.doesNotMatch(calls[2].prompt,/界面草图/);
  await submit(calls[2],'配色建议');
  await inspect(calls[3]);
  assert.equal(calls[4].work.stepNo,1);
  assert.doesNotMatch(calls[4].prompt,/界面草图/);
  await submit(calls[4]);
  assert.equal(view().info.waiting,1);
  gate(f,1);
  assert.equal(view().outcome.state,'due');
});

test('08 改派和拆分后在人工节点重启，恢复只沿用分工，不带回派发授权',async t=>{
  const f=fixture(t),{calls,view}=f;
  f.approve({...f.spec,total:6,steps:[{...f.step(1,f.b,[],true),locked:false},f.step(2,f.a,[1])]});
  f.run(true);
  calls[0].finish('【改派】1 | 3\n【拆分】1 | 2 | 核对断连风险');
  await tick();
  assert.equal(calls[1].work.to,f.b);
  assert.equal(calls[1].work.coord.support,true);
  await submit(calls[1],'辅助风险意见');
  assert.equal(calls[2].work.to,f.c);
  await inspect(calls[2]);
  assert.equal(calls[3].work.to,f.c);
  assert.match(calls[3].prompt,/辅助风险意见/);
  await submit(calls[3],'主项成果');
  assert.equal(view().info.waiting,1);
  f.restart();
  assert.equal(view().info.live,false);
  assert.equal(view().info.waiting,1);
  assert.equal(view().spec.steps[0].to,f.c);
  assert.equal(view().info.used,4);
  assert.throws(()=>f.preview(2));
  gate(f,1);
  assert.equal(calls.length,4);
  assert.throws(()=>f.authorize(true));
  f.run();
  assert.equal(calls[4].work.to,f.a);
  assert.match(calls[4].prompt,/主项成果/);
  assert.doesNotMatch(calls[4].prompt,/辅助风险意见|不应转发/);
  await inspect(calls[4]);
  assert.equal(calls[5].work.stepNo,2);
  assert.doesNotMatch(calls[5].prompt,/辅助风险意见|不应转发/);
  await submit(calls[5]);
  assert.equal(view().info.used,6);
  assert.equal(view().outcome.state,'due');
});

test('08 违规改派、越界拆单、乱序及循环安排整批拒绝，不部分应用',async t=>{
  for(const text of ['【改派】1 | 2','【增补】1 | 2 | 换人','【先后】2 | 1','【先后】3 | 1\n【改派】2 | 5','【沿用】\n【改派】3 | 2']){
    const f=fixture(t);
    f.approve();
    f.run(true);
    f.calls[0].finish(text);await tick();
    assert.equal(f.calls.length,1);
    assert.equal(f.view().info.live,false);
    assert.equal(f.view().info.used,1);
    assert.deepEqual(f.view().spec,f.spec);
    assert.ok(f.view().info.reason);
  }
});

test('08 回报错版、额外字段及多行协议按原话留本地。阻塞不妨碍另一条独立分支',async t=>{
  for(const text of ['【交付】R-001 v9 | 假 | 是 | 无','【交付】R-001 v1 | 错 | 是 | 无 | 其他',
    '【阻塞】有分歧\n【交付】R-001 v1 | 好 | 是 | 无','【交付】R-001 v1 | --task abc | 是 | 无']){
    const f=fixture(t);
    f.approve();
    f.run();
    f.calls[0].finish(text);await tick();
    assert.equal(f.calls.length,2);
    assert.equal(f.calls[1].work.stepNo,3);
    await submit(f.calls[1]);
    assert.equal(f.view().info.blocked,1);
    assert.equal(f.view().rows[0].report,text);
    assert.equal(f.view().info.live,false);
    assert.throws(()=>f.preview(2),/等任务/);
  }
});

test('10 两份已交付的前置项分别估算核验次数，接管一份只减一次，提示单席余量',async t=>{
  const f=fixture(t,true);
  const spec={...f.spec,total:4,members:f.keys.map(key=>({key,cap:2,bias:'正常'})),
    steps:[f.step(1,f.a,[],true),f.step(2,f.b,[],true),f.step(3,f.c,[1,2])]};
  const preview=f.act('preview',{spec});
  assert.match(preview.detail,/另行确认自主协调/);
  f.act('approve',{token:preview.token});
  f.run();
  await submit(f.calls[0]);
  await submit(f.calls[1]);
  f.act('takeover');
  gate(f,1);gate(f,2);
  const both=f.authorize().detail;
  assert.match(both,/估算约 3 次/);
  assert.match(both,/预算可能不足/);
  assert.match(both,/单席余量不足.*预计 3 次.*余 2 次/);
  f.act('manualCheck',{no:3,source:1,input:f.view().rows[0].input});
  const remaining=f.authorize().detail;
  assert.match(remaining,/估算约 2 次/);
  assert.doesNotMatch(remaining,/单席余量不足|预算可能不足/);
  assert.equal(f.view().info.used,2);
  assert.equal(f.calls.length,2);
});

test('08 预算不足时不换人不超支，耗尽后可验收已在途结果',async t=>{
  const f=fixture(t);
  f.approve({...f.spec,total:2,steps:[f.step(1,f.a),f.step(2,f.b,[1])]});
  f.run();
  await submit(f.calls[0]);
  await inspect(f.calls[1]);
  assert.equal(f.calls.length,2);
  assert.equal(f.view().info.live,false);
  assert.match(f.view().info.stop,/总次数/);
  assert.ok(f.cmd('recent',{forInbox:true})[0].issues.some(i=>i.kind==='limit'));
  const g=fixture(t,true);
  g.approve();
  g.run();
  g.calls[0].fail(Object.assign(Error('quota exhausted'),{code:'quota_exhausted'}));await tick();
  await submit(g.calls[1]);
  assert.equal(g.view().info.live,false);
  assert.equal(g.view().info.done,1);
  assert.equal(g.calls.length,2);
});

test('08 新活动、审批设置变动、重启、用户全部暂停都不能沿用未发授权',async t=>{
  for(const action of ['private','restart','pause','hooks']){
    const f=fixture(t);
    f.approve();f.run();
    if(action==='pause'){
      f.cmd('dispatchPause',{confirmed:true,paused:true});
      f.cmd('dispatchPause',{confirmed:true,paused:false});
    }
    if(action==='private')f.wire.pin=s=>identity(s)===f.c?{v:3}:{v:1};
    if(action==='hooks')f.wire.access={hook:()=>({revision:'不同配置',installed:false})};
    if(action==='restart'){
      f.restart();
      assert.equal(f.view().info.live,false);
      assert.match(f.view().info.reason,/退出/);
      assert.equal(f.cmd('status').executions.length,1);
      f.cmd('recover');await tick();
    }else await submit(f.calls[0]);
    assert.equal(f.calls.length,1,action);
    assert.equal(f.view().info.live,false,action);
  }
});

test('08 多个需求方中任意一方要求返修，已核验的另一分支停用旧版本且须重新检查',async t=>{
  const f=fixture(t,true),{calls,view}=f;
  f.approve({...f.spec,total:14,members:f.spec.members.map(m=>({...m,cap:10})),
    steps:[f.step(1,f.a),f.step(2,f.b,[1]),f.step(3,f.c,[1])]});
  f.run();
  await submit(calls[0],'旧版');
  await inspect(calls[1]);
  await submit(calls[2],'旧版产物');
  assert.equal(calls[3].work.to,f.c);
  await inspect(calls[3],'返修','改为新版');
  assert.equal(view().info.done,0);
  await submit(calls[4],'新版');
  assert.equal(calls[5].work.to,f.b);
  assert.match(calls[5].prompt,/新版/);
  assert.doesNotMatch(calls[5].prompt,/旧版/);
  await inspect(calls[5]);
  await submit(calls[6]);
  await inspect(calls[7]);
  await submit(calls[8]);
  assert.equal(view().outcome.state,'due');
  assert.deepEqual(view().outcome.parts.map(x=>x.version),[2,2,1]);
  assert.doesNotMatch(JSON.stringify(view().outcome),/旧版/);
});

test('08 同桌临时接管的需求方只能接受核对过的前置项；错版反馈不参与再次协调',async t=>{
  const f=fixture(t),{calls,view}=f;
  f.approve({...f.spec,steps:[f.step(1,f.a),f.step(2,f.b,[1])]});
  f.run();
  await submit(calls[0]);
  calls[1].finish('【核验】R-001 v2 | 通过 | 错版');await tick();
  assert.equal(view().info.live,false);
  assert.throws(()=>f.act('manualCheck',{no:2,input:2,source:1}),/变化|已变/);
  f.act('manualCheck',{no:2,input:view().rows[0].input,source:1});
  assert.equal(view().rows[1].ready,true);
  f.run();
  assert.equal(calls[2].work.stepNo,2);
  await submit(calls[2]);
  assert.equal(view().outcome.state,'due');
  final(f,'repair',{no:1,feedback:'换个版本'});
  f.run();
  await submit(calls[3]);
  assert.equal(calls[4].work.coord.role,'check');
});

test('08 等用户节点时可切桌，其他桌不能认领原授权，手动暂停不再转交',async t=>{
  const f=fixture(t),{calls,view,cmd}=f;
  f.approve({...f.spec,steps:f.spec.steps.slice(0,2)});
  f.run();
  await submit(calls[0]);
  const peer=f.r.table.peer,stamp=view().stamp;
  cmd('list');
  const other=cmd('create',{title:'另一桌',seats:f.keys}).peer;
  assert.throws(()=>cmd('coop.accept',{peer:other,stamp,confirmed:true,no:1,input:1}),/执行桌|变化/);
  cmd('open',{peer});
  assert.equal(view().info.live,true);
  f.act('takeover');
  gate(f,1);
  assert.equal(calls.length,1);
  f.run();
  assert.equal(calls[1].peer,peer);
});

test('08 共享原会话只跟随已核实的前序回执，排队期间不计次',async t=>{
  const f=fixture(t),{calls,view,cmd}=f;
  let counter=1;
  f.wire.pin=()=>({v:counter});
  f.wire.seal=()=>({v:++counter});
  const main=f.r.table.peer;
  f.approve({...f.spec,steps:[f.step(1,f.a)]});
  cmd('list');
  const other=cmd('create',{title:'另一桌',seats:f.keys}).peer;
  cmd('mode',{peer:other,mode:'execute'});
  const item=cmd('preview',{peer:other,work:{kind:'task',goal:'单独材料',scope:'只读',acceptance:'文字',to:f.a}});
  cmd('send',{peer:other,token:item.token,acceptWork:true});
  cmd('open',{peer:main});
  f.run();
  assert.equal(calls.length,1);
  assert.equal(view().info.used,0);
  calls[0].finish('另一桌的私有回报');await tick();
  assert.equal(calls.length,2,view().info.reason);
  assert.equal(calls[1].peer,main);
  assert.doesNotMatch(calls[1].prompt,/单独材料|私有回报/);
  await submit(calls[1]);
  assert.equal(view().info.used,1);
  assert.equal(view().outcome.state,'due');
});
