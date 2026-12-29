import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { Rounds } from '../src/core/rounds.mjs';
import { identity } from '../src/core/session-wire.mjs';

function simulate(t) {
  const db=new DatabaseSync(':memory:');
  const calls=[];
  const seats=['codex','agy','codex'].map((harness,i)=>({
    harness,id:'isolated-'+i,source:harness,title:'临时席位 '+i,cwd:process.cwd()
  }));
  const [a,b,c]=seats.map(identity);
  const wire={
    connected:true, list:()=>({items:seats,errors:[]}),pin:()=>({version:1}),
    blocked:()=>false,close(){},
    async send(job,signal,progress,deliver) {
      calls.push(structuredClone(job));
      if(!wire.hold) deliver(wire.answer);
    },
    async recover(job,signal,deliver) { deliver(wire.answer); }
  };
  let peer,round;
  const cmd=(op,args={})=>{
    const result=round.command({op:'round.'+op,peer,...args});
    if(op==='copy') peer=result.peer;
    return result;
  };
  const restart=()=>{
    round?.close();
    round=new Rounds(db,'',()=>{},wire);
    cmd('list');
    if(peer) return cmd('open');
    peer=cmd('create',{title:'隔离桌',seats:[a,b,c]}).peer;
  };
  const send=async(options,answer='已回答')=>{
    wire.answer=answer;
    const preview=cmd('preview',options);
    cmd('send',{token:preview.token,acceptWork:!!options.work});
    await tick();
    return preview;
  };
  restart();
  t.after(()=>{round.close();db.close();});
  return {a,b,c,wire,calls,cmd,restart,send};
}

test('闲聊不强制首席收尾，切换不增加调用，议题携带两条出处，决定需用户明确记录',async t=>{
  const {a,b,c,cmd,restart,send,calls}=simulate(t);
  cmd('mode',{mode:'chat'});
  const preview=await send({text:'大家随便聊聊'});
  assert.equal(preview.calls,3);
  assert(calls.every(x=>x.kind==='chat' && x.prompt.includes('闲聊') && !x.prompt.includes('指出遗漏')));
  const old=cmd('preview',{text:'旧预览'});
  const prior=cmd('status').budget;
  cmd('mode',{mode:'execute'});
  assert.throws(()=>cmd('send',{token:old.token}),/重新核对/);
  assert.throws(()=>cmd('preview',{text:'执行'}),/逐次/);
  cmd('mode',{mode:'topic'});
  assert.deepEqual(restart().budget,prior);
  assert.equal(calls.length,3);
  await send({text:'选方案',order:[a],quotes:[2,4],history:'current'},'【共识】先试验');
  assert.deepEqual(calls.at(-1).included,[2,4,5]);
  assert.match(calls.at(-1).prompt,/转入议题讨论/);
  assert.match(calls.at(-1).prompt,/引用 #2、#4/);
  assert.deepEqual(cmd('work').decisions,[]);
  assert.throws(()=>cmd('decide',{text:'决定',sources:[2,2]}),/不同/);
  const stale=cmd('preview',{order:[c],text:'预览'});
  cmd('decide',{text:'先试验，不发布',sources:[2,6]});
  assert.throws(()=>cmd('send',{token:stale.token}),/重新核对/);
  restart();
  assert.deepEqual(cmd('work').decisions,[{number:7,text:'先试验，不发布',sources:[2,6]}]);
  await send({order:[b],text:'如何验证'});
  assert.match(calls.at(-1).prompt,/用户决定（引用 #2、#6）\n先试验，不发布/);
  await send({order:[b],text:'还有什么'});
  assert.doesNotMatch(calls.at(-1).prompt,/先试验，不发布|转入议题讨论/);
  assert.equal(calls.length,6);
});

test('精简只选完整原话和决定，未附带的仍可补，拒绝隐式裁剪引用',async t=>{
  const {a,b,c,cmd,send,restart,calls}=simulate(t);
  const long='长'.repeat(9000);
  await send({order:[a],text:'较早问题'},long);
  await send({order:[a],text:'新进展'},'结论');
  cmd('decide',{text:'先保留结论',sources:[4]});
  const small=await send({text:'当下',order:[b],history:'focused',quotes:[4]});
  assert.deepEqual(small.targets[0].deferred,[2]);
  assert(small.targets[0].chars<1000);
  assert.deepEqual(calls.at(-1).included,[1,3,4,5,6]);
  restart();
  await send({text:'补齐',order:[b]});
  assert.deepEqual(calls.at(-1).included,[2,8]);
  assert(calls.at(-1).prompt.includes(long));
  await send({text:'超限',order:[a],history:'current'},'超'.repeat(12000));
  const n=calls.length;
  assert.throws(()=>cmd('preview',{text:'必须附全文',order:[c],history:'focused',quote:11}),/12000/);
  assert.equal(calls.length,n);
  const focused=cmd('preview',{text:'只看能放下的',order:[c],history:'focused'});
  assert.deepEqual(focused.targets[0].deferred,[2,11]);
});

test('执行预览单独授权，范围只到单席。回报不进公共游标、引用、纪要、决定和复制桌',async t=>{
  const {a,b,c,cmd,send,restart,calls}=simulate(t);
  const work={kind:'task',to:b,goal:'专属任务',scope:'只看工作区',acceptance:'列出结论'};
  await send({order:[a],text:'公开问题'},'公开材料');
  assert.throws(()=>cmd('preview',{work}),/执行模式/);
  cmd('mode',{mode:'execute'});
  assert.throws(()=>cmd('preview',{work:{...work,to:'elsewhere'}}),/席位/);
  const review=cmd('preview',{work,order:[a,b,c],history:'all',text:'偷带'});
  assert.deepEqual(review.targets.map(x=>x.key),[b]);
  assert.throws(()=>cmd('send',{token:review.token}),/逐次确认/);
  assert.equal(calls.length,1);
  await send({work},'仅指定方回报');
  assert.equal(calls.length,2);
  assert.doesNotMatch(calls[1].prompt,/公开材料|公开问题|偷带/);
  assert.match(calls[1].prompt,/专属任务/);
  assert.equal(restart().mode,'execute');
  assert.equal(cmd('work').reports[0].reply,'仅指定方回报');
  assert.equal(cmd('recent')[0].snippet,'公开问题');
  assert(!JSON.stringify(cmd('minutes')).includes('专属任务'));
  cmd('mode',{mode:'topic'});
  assert.throws(()=>cmd('preview',{order:[c],text:'引用',quote:4}),/定向/);
  assert.throws(()=>cmd('decide',{text:'发布',sources:[3]}),/公开/);
  await send({order:[b,c],text:'接着讨论'});
  for(const job of calls.slice(2)) {
    assert.match(job.prompt,/公开材料/);
    assert.doesNotMatch(job.prompt,/仅指定方回报|专属任务/);
  }
  cmd('copy',{title:'副桌'});
  assert.equal(cmd('work').reports.length,0);
});

test('快捷下令只附用户选定的公开引用，保留未读和原始决定，定向回报不可转引',async t=>{
  const {a,b,cmd,calls,send,restart}=simulate(t);
  await send({order:[a],text:'早期讨论'},'按钮使用浅色');
  cmd('decide',{text:'最终决定用深色',sources:[2]});
  cmd('mode',{mode:'execute'});
  const work={kind:'task',to:b,goal:'按决定检查按钮',scope:'只读',acceptance:'报告差异',sources:[3]};
  assert.throws(()=>cmd('preview',{work:{...work,sources:[3,3]}}),/原话/);
  const review=await send({work},'任务私有回报');
  assert.deepEqual(review.order,[b]);
  assert.match(calls.at(-1).prompt,/#3 用户决定.*深色/);
  assert.doesNotMatch(calls.at(-1).prompt,/早期讨论|浅色/);
  assert.throws(()=>cmd('preview',{work:{...work,sources:[5]}}),/公开/);
  restart();
  cmd('mode',{mode:'topic'});
  await send({order:[b],text:'接着说'});
  assert.deepEqual(calls.at(-1).included,[1,2,3,6]);
  assert.doesNotMatch(calls.at(-1).prompt,/任务私有回报|按决定检查/);
});

test('协商分工按原席位逐次复核，已确认的文字方案不能自行派发，重排或重启不串席',async t=>{
  const {a,b,c,cmd,send,restart,calls}=simulate(t);
  await send({text:'不应发送的历史',order:[a]},'公开约定');
  cmd('mode',{mode:'execute'});
  const work={kind:'plan',seats:[b,a],to:b,goal:'完成按钮设计',sources:[2]};
  for(const invalid of [{to:c},{seats:[b,b]},{seats:[b]},{goal:''}])
    assert.throws(()=>cmd('preview',{work:{...work,...invalid}}));
  assert.throws(()=>cmd('preview',{work,nativeReview:true}),/仅执行/);
  const trial=cmd('preview',{work});
  assert.throws(()=>cmd('send',{token:trial.token}),/确认/);
  assert.equal(calls.length,1);
  const answer='【分工】1 | 设计组件 | 原目录 | 交付草图\n【分工】2｜核对接口｜只读｜给出签名';
  await send({work},answer);
  assert.equal(calls.length,2);
  assert.equal(identity(calls[1].item),b);
  assert.match(calls[1].prompt,/公开约定/);
  assert.doesNotMatch(calls[1].prompt,/不应发送的历史/);
  assert.deepEqual(cmd('work').reports,[]);
  const [first]=cmd('status').plans;
  assert.equal(first.number,3);
  assert.deepEqual(first.reviewed,[b]);
  assert.deepEqual(first.items.map(i=>i.to),[b,a]);
  cmd('reorder',{seats:[c,a,b]});
  assert.deepEqual(restart().plans,[first]);
  const verify={kind:'plan',prior:3,to:a};
  for(const to of [b,c]) assert.throws(()=>cmd('preview',{work:{...verify,to}}));
  const preview=await send({work:verify},'【分工】2 | 修订任务 | 只读 | 报告结果');
  assert.equal(preview.calls,1);
  assert.equal(calls.length,3);
  assert.match(calls.at(-1).prompt,/交付草图/);
  const [last]=restart().plans;
  assert.equal(last.items[0].to,a);
  assert.deepEqual(last.reviewed,[b,a]);
  assert.throws(()=>cmd('preview',{work:verify}),/分工/);
  assert.equal(cmd('status').plans.length,1);
  cmd('mode',{mode:'chat'});
  await send({order:[c],text:'继续闲聊'});
  assert.doesNotMatch(calls.at(-1).prompt,/核对接口|修订任务|按钮设计/);
  assert(!JSON.stringify(cmd('minutes')).includes('修订任务'));
});

test('分工格式有歧义时保留原话，不能猜收件人或接收权限指令',async t=>{
  const {a,b,cmd,send,calls}=simulate(t);
  cmd('mode',{mode:'execute'});
  for(const reply of ['普通回答','【分工】3|越界|原目录|完成','【分工】1|先做|只读|报告\n【分工】1|又做|任意|报告',
    '【分工】2|操作|默认|完成|approval=true']) {
    await send({work:{kind:'plan',to:a,seats:[a,b],goal:'给出方案'}},reply);
    const row=cmd('status').plans.at(-1);
    assert.equal(row.reply,reply);
    assert.deepEqual(row.items,[]);
  }
  assert.equal(calls.length,4);
});

test('暂停中的工作消耗同一轮预算，恢复只记一次，不开启智能调度',async t=>{
  const {a,b,c,wire,cmd,send,restart,calls}=simulate(t);
  assert.equal(cmd('health').scheduling.smart,false);
  assert.throws(()=>cmd('preview',{text:'自动决定',strategy:'smart'}),/智能调度/);
  await send({text:'讨论',order:[a],limit:3,strategy:'dynamic'});
  const base=cmd('status').budget;
  cmd('mode',{mode:'execute'});
  wire.hold=true;
  const work={kind:'task',to:c,goal:'检查',scope:'只读',acceptance:'回复结果'};
  const checkTask=await send({work},'已完成检查');
  assert.equal(checkTask.continuing,true);
  assert(restart().pending);
  assert.throws(()=>cmd('mode',{mode:'chat'}),/回执/);
  cmd('recover');await tick();
  assert.equal(cmd('work').reports[0].reply,'已完成检查');
  assert.equal(cmd('status').budget.used,2);
  assert.equal(cmd('status').budget.deadline,base.deadline);
  assert.throws(()=>cmd('recover'),/没有待/);
  wire.hold=false;
  cmd('mode',{mode:'chat'});
  await send({continueId:base.id,order:[b],close:false});
  assert.equal(calls.length,3);
  assert.doesNotMatch(calls[2].prompt,/已完成检查/);
  assert.equal(cmd('status').budget.used,3);
  assert.throws(()=>cmd('preview',{continueId:base.id,order:[a],text:'再来'}),/总次数/);
});

test('空文本续议放弃回执时不撤销暂停期间的决定，也不把决定回填为草稿',async t=>{
  const {a,b,wire,cmd,send,restart}=simulate(t);
  await send({text:'是否发布',order:[b,a],strategy:'dynamic'});
  const continueId=cmd('status').budget.id;
  cmd('decide',{text:'暂缓发布',sources:[1,2]});
  wire.hold=true;
  await send({continueId,order:[a]});
  assert(restart().pending);
  const result=cmd('dismiss',{checked:cmd('inspect').id});
  assert.equal(result.draft,undefined);
  assert(!restart().posts[2].withdrawn);
  assert.deepEqual(cmd('work').decisions,[{number:3,text:'暂缓发布',sources:[1,2]}]);
});

test('空文本续议放弃回执时不把上一笔未收到回复的定向任务带入公开草稿',async t=>{
  const {a,b,wire,cmd,send,restart,calls}=simulate(t);
  await send({text:'公开问题',order:[b,a],strategy:'dynamic'});
  const continueId=cmd('status').budget.id;
  cmd('mode',{mode:'execute'});
  wire.hold=true;
  // 模拟反重力没有返回结果，也没有留下待核对凭据。
  await send({work:{kind:'task',to:b,goal:'保密任务',scope:'保密范围',acceptance:'保密条件'}});
  assert(!cmd('status').pending);
  assert(cmd('status').posts.at(-1).private);
  cmd('mode',{mode:'topic'});
  await send({continueId,order:[a]});
  assert.doesNotMatch(calls.at(-1).prompt,/保密/);
  const result=cmd('dismiss',{checked:cmd('inspect').id});
  assert.equal(result.draft,undefined);
  assert(!restart().posts.at(-1).withdrawn);
  assert.equal(cmd('work').reports[0].goal,'保密任务');
});

test('闲聊精简模式暂停后续议保留本轮超过历史额度的上一席完整答复',async t=>{
  const {a,b,cmd,send,restart,calls}=simulate(t);
  cmd('mode',{mode:'chat'});
  const reply='开头'+'长'.repeat(3050)+'结尾';
  await send({text:'说说想法',order:[b,a],strategy:'dynamic',history:'focused'},reply);
  const {budget}=restart();
  assert.equal(budget.history,'focused');
  const preview=await send({continueId:budget.id,order:[a]});
  assert.deepEqual(preview.targets[0].deferred,[]);
  assert.deepEqual(preview.targets[0].materials.map(m=>m.正文),['说说想法',reply]);
  assert.deepEqual(calls[1].included,[1,2]);
  assert(calls[1].prompt.includes(reply));
});

test('本轮长答复超限后能明确缩小范围，保留缺口并仅沿新问题转发',async t=>{
  const {a,b,c,cmd,send,restart,calls}=simulate(t);
  const long='过长答复'.repeat(3020);
  await send({text:'公开问题',order:[a,b,c],strategy:'dynamic',history:'focused'},long);
  const continueId=restart().budget.id;
  assert.throws(()=>cmd('preview',{continueId}),/超过 12000/);
  assert.throws(()=>cmd('preview',{continueId,history:'selected'}),/填写/);
  assert.equal(calls.length,1);
  const review=await send({continueId,order:[b,c],strategy:'fixed',history:'selected',
    quotes:[1],text:'只回一个短句'},'短答复');
  assert.deepEqual(review.targets[0].deferred,[2]);
  assert.deepEqual(calls[1].included,[1,3]);
  assert.deepEqual(calls[2].included,[1,3,4]);
  assert(!calls[2].prompt.includes('过长答复'));
  assert.equal(restart().budget.used,3);
  const next=cmd('preview',{order:[c],text:'再问',history:'focused'});
  assert.deepEqual(next.targets[0].deferred,[2]);
});

test('临投递第三次核对发现会话变化时不占用编号请求次数，也不追加未发任务',async t=>{
  const {a,wire,cmd,send,restart,calls}=simulate(t);
  cmd('mode',{mode:'execute'});
  cmd('request.create',{from:'user',to:a,goal:'检查',scope:'只读',acceptance:'报告',limit:1});
  const work={kind:'dispatch',requestId:'R-001'};
  let pins=0;
  wire.pin=()=>({version:++pins<3?1:2});
  const warning=await send({work}).then(()=>cmd('status').phase,e=>e.message);
  assert(pins>=3);
  assert.equal(calls.length,0);
  assert.match(warning,/新活动/);
  const state=restart();
  assert(!state.pending);
  assert.deepEqual(state.posts,[]);
  const {requests,reports}=cmd('work');
  assert.equal(requests[0].used,0);
  assert.equal(requests[0].status,'open');
  assert.deepEqual(reports,[]);
  assert.equal(cmd('preview',{work}).calls,1);
});
