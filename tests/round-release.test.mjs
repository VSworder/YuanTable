// The standard suite exercises disk restart. An upgrade rehearsal may also
// supply explicitly verified, extracted builds under artifacts/tmp. No copy of
// a user's database, installed hooks, model client or external path is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {setImmediate as tick} from 'node:timers/promises';

const root=path.resolve(import.meta.dirname,'../artifacts');
function build(option) {
  const flag=process.argv.find(a=>a.startsWith(option+'='));
  if(!flag)return path.resolve(import.meta.dirname,'../src/core');
  const dir=fs.realpathSync.native(flag.slice(option.length+1));
  const rel=path.relative(fs.realpathSync.native(path.join(root,'tmp')),dir);
  assert(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  return dir;
}
const from=build('--from'),to=build('--to');
const load=(folder,entry)=>import(pathToFileURL(path.join(folder,entry+'.mjs')).href);
const {Rounds:Original}=await load(from,'rounds');
const {Rounds:Current}=await load(to,'rounds');
const {identity}=await load(from,'session-wire');

function setup(t) {
  const temp=path.join(root,'tests');
  fs.mkdirSync(temp,{recursive:true});
  const home=fs.mkdtempSync(path.join(temp,'联调 10-'));
  const seats=['codex','agy'].map((harness,i)=>{
    const cwd=path.join(home,'项目'+i);
    fs.mkdirSync(cwd);
    return {id:randomUUID(),source:harness,harness,cwd,title:'隔离'+i};
  });
  const keys=seats.map(identity),[a,b]=keys,calls=[],recovered=[];
  let store,round,peer,folder=path.join(home,'07');
  const wire={connected:true,blocked:()=>false,close(){},pin:()=>({local:1}),
    list:()=>({items:structuredClone(seats),errors:[]}),
    send(job,signal,progress,deliver) {
      return new Promise((resolve,reject)=>{
        signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
        calls.push({...job,async finish(answer) {
          try {deliver(answer);resolve();} catch(e){reject(e);throw e;}
          await tick();
        }});
      });
    },
    async recover(job,signal,deliver) {
      recovered.push(job.messageId);
      deliver(job.work?.coord?.role==='organize'?'【沿用】':'原记录回报，仅人工核对');
    }};
  const cmd=(op,opts={})=>round.command({op:'round.'+op,peer,...opts});
  function open(Engine) {
    fs.mkdirSync(folder,{recursive:true});
    store=new DatabaseSync(path.join(folder,'copy.db'));
    round=new Engine(store,folder,()=>{},wire);
    cmd('list');
    if(peer)cmd('open');
    else peer=cmd('create',{title:'夜航 · 隔离验收',seats:keys}).peer;
  }
  function close(){round.close();store.close();}
  open(Original);
  t.after(()=>{close();fs.rmSync(home,{recursive:true,force:true,maxRetries:4});});
  async function restart(){
    const count=calls.length,checks=recovered.length;
    close();
    await tick();
    if(folder.endsWith('07')){
      const copy=path.join(home,'10');
      fs.cpSync(folder,copy,{recursive:true});
      folder=copy;
    }
    open(Current);
    await tick();
    assert.equal(calls.length,count);
    assert.equal(recovered.length,checks);
  }
  const status=()=>cmd('status');
  const inbox=()=>cmd('recent',{forInbox:true}).find(row=>row.peer===peer);
  const view=()=>cmd('coop.view');
  const act=(op,opt={})=>cmd('coop.'+op,{stamp:view().stamp,confirmed:true,...opt});
  const spec={goal:'专注结束提醒',scope:'仅讨论，不操作',total:10,minutes:0,leader:a,
    members:keys.map(key=>({key,cap:7,bias:'正常'})),
    steps:keys.map((to,i)=>({no:i+1,to,goal:i?'验证提示':'设计提示',scope:'文字',acceptance:'有明确标准',
      locked:true,gate:!i,after:i?[1]:[],edit:'',repo:'',review:false}))};
  function approve(){
    const token=act('preview',{spec}).token;
    act('approve',{token});
  }
  function run(){
    const token=act('runPreview',{organize:false,parallel:true}).token;
    act('start',{token});
  }
  const gate=()=>act('accept',{no:1,input:view().rows[0].input});
  const start=(no=1)=>{
    const {id,revision}=view();
    const work={kind:'task',to:keys[no-1],stepNo:no,projectId:id,version:revision};
    const preview=cmd('preview',{work});
    cmd('send',{token:preview.token,acceptWork:true});
  };
  return {cmd,view,inbox,status,act,approve,run,gate,start,restart,spec,calls,recovered,keys,a,b};
}
const packet=job=>job.work.coord.id+' v'+job.work.coord.version;
async function finish(job,summary='静默提示') {
  await job.finish('定向回报不能出桌\n【交付】'+packet(job)+' | '+summary+' | 符合 | 无');
}

test('10 从两席闲聊、带引用的议题到旧版计划，升级副本后验收、返修、回议题不泄露定向材料',async t=>{
  const f=setup(t),{a,b,cmd,view,calls}=f;
  cmd('mode',{mode:'chat'});
  const chat=cmd('preview',{text:'夜里怎样提醒？',order:[a,b]});
  cmd('send',{token:chat.token});
  await calls[0].finish('只用微光');
  await calls[1].finish('保留提醒直到确认');
  assert.equal(calls.length,2);
  cmd('mode',{mode:'topic'});
  const discussion=cmd('preview',{text:'如何验收？',order:[a],history:'current',quotes:[2,3],close:false});
  cmd('send',{token:discussion.token});
  assert.deepEqual(calls[2].included,[2,3,4]);
  await calls[2].finish('结束后一秒内显示');
  cmd('decide',{text:'采用静默微光',sources:[2,5]});
  const decisions=cmd('work').decisions;
  assert.deepEqual(decisions[0].sources,[2,5]);
  cmd('mode',{mode:'execute'});
  f.act('save',{spec:f.spec});
  const preview=f.act('preview',{spec:f.spec});
  const history=f.status().posts;
  await f.restart();
  assert.equal(f.status().mode,'execute');
  assert.deepEqual(f.status().posts.map(p=>p.text),history.map(p=>p.text));
  assert.deepEqual(cmd('work').decisions,decisions);
  assert.deepEqual(view().spec,f.spec);
  assert.throws(()=>f.act('approve',{token:preview.token}));
  assert.equal(calls.length,3);
  f.approve();
  f.run();
  await finish(calls[3]);
  assert.equal(calls.length,4);
  assert.equal(f.inbox().coordinating,true);
  assert.equal(f.inbox().issues.filter(i=>i.kind==='cooperation').length,1);
  await f.restart();
  assert.equal(view().info.live,false);
  assert.equal(view().info.used,1);
  assert.equal(f.inbox().coordinating,undefined);
  assert.equal(f.inbox().issues.filter(i=>i.kind==='cooperation').length,1);
  f.gate();
  assert.equal(calls.length,4);
  f.run();
  assert.equal(calls[4].work.coord.role,'check');
  assert.match(calls[4].prompt,/静默提示/);
  assert.doesNotMatch(calls[4].prompt,/定向回报不能出桌/);
  await calls[4].finish('【核验】'+packet(calls[4])+' | 返修 | 加上时间');
  assert.equal(calls[5].work.coord.version,2);
  assert.match(calls[5].prompt,/加上时间/);
  await finish(calls[5],'一秒内显示微光');
  assert.equal(calls.length,6);
  assert.equal(view().info.waiting,1);
  f.gate();
  await calls[6].finish('【核验】'+packet(calls[6])+' | 通过 | 有时限');
  assert.match(calls[7].prompt,/一秒内显示微光/);
  assert.doesNotMatch(calls[7].prompt,/定向回报不能出桌/);
  await finish(calls[7],'验证通过');
  const card=view().outcome;
  assert.equal(card.parts[0].version,2);
  assert.equal(view().info.used,5);
  assert.equal(f.inbox().issues.filter(i=>i.kind==='outcome').length,1);
  await f.restart();
  assert.equal(view().outcome.stamp,card.stamp);
  f.act('outcome',{card:card.stamp,version:card.version,action:'pass'});
  assert.equal(f.inbox().issues.filter(i=>i.kind==='outcome').length,0);
  f.act('end');
  cmd('mode',{mode:'topic'});
  const follow=cmd('preview',{text:'接着讨论',order:[b],close:false});
  cmd('send',{token:follow.token});
  assert.match(calls.at(-1).prompt,/采用静默微光/);
  assert.doesNotMatch(calls.at(-1).prompt,/验证通过|定向回报不能出桌|【核验】|【交付】|加上时间/);
  await calls.at(-1).finish('仅引用公开决定');
  await f.restart();
  assert.equal(f.status().mode,'topic');
  assert.deepEqual(cmd('work').decisions,decisions);
  assert.equal(f.status().outcomes.at(-1).state,'passed');
  assert.equal(calls.length,9);
});

test('10 旧版批准与人工节点保留，原回报不会被新版协调和核验转发',async t=>{
  const f=setup(t);
  f.cmd('mode',{mode:'execute'});
  f.approve();
  f.start();
  await f.calls[0].finish('绝不能共享此段旧资料\n【交付】R-001 v1 | 无授权旧摘要 | 无 | 无');
  const {rows,info}=f.view();
  assert.equal(info.waiting,1);
  await f.restart();
  assert.equal(f.view().info.used,1);
  assert.equal(f.view().rows[0].input,rows[0].input);
  assert.throws(()=>f.start(2));
  f.gate();
  f.run();
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].work.coord.role,'produce');
  assert.doesNotMatch(f.calls[1].prompt,/旧资料|无授权旧摘要/);
  assert.match(f.calls[1].prompt,/未获准共享/);
  await finish(f.calls[1]);
  assert.equal(f.view().info.result,'due');
  assert.equal(f.view().info.used,2);
});

test('10 升级后在负责人统筹中退出，人工核对旧安排不能恢复协调授权或重新派发',async t=>{
  const f=setup(t);
  f.cmd('mode',{mode:'execute'});
  f.approve();
  await f.restart();
  const ask=f.act('runPreview',{organize:true,parallel:false});
  f.act('start',{token:ask.token});
  const [job]=f.calls;
  assert.equal(job.work.coord.role,'organize');
  assert.equal(f.view().info.live,true);
  assert.equal(f.view().info.used,1);
  await f.restart();
  assert.equal(f.view().info.live,false);
  assert.equal(f.view().info.organized,false);
  assert.equal(f.inbox().issues.filter(i=>i.kind==='execution').length,1);
  f.cmd('recover',{messageId:job.messageId});
  await tick();
  assert.equal(f.view().info.organized,false);
  assert.equal(f.view().info.used,1);
  assert.match(f.view().history.map(x=>x.text).join(' '),/未采用安排/);
  assert.throws(()=>f.act('start',{token:ask.token}));
  await f.restart();
  assert.equal(f.calls.length,1);
  assert.deepEqual(f.recovered,[job.messageId]);
  assert.equal(f.view().info.live,false);
  assert.equal(f.view().info.used,1);
});

test('10 在途执行迁移后保持单次待核对，只能人工查收原回报，不重发、不多扣预算',async t=>{
  const f=setup(t);
  f.cmd('mode',{mode:'execute'});
  f.approve();
  f.start();
  const job=f.calls[0];
  assert.ok(f.status().executions[0].active);
  await f.restart();
  const open=f.inbox().issues;
  assert.equal(open.filter(i=>i.kind==='execution').length,1);
  assert.equal(f.status().approvals.length,0);
  assert.equal(f.view().info.used,1);
  assert.throws(()=>f.run());
  assert.throws(()=>f.cmd('recover',{messageId:randomUUID()}));
  assert.equal(f.recovered.length,0);
  f.cmd('recover',{messageId:job.messageId});
  await tick();
  assert.deepEqual(f.recovered,[job.messageId]);
  assert.equal(f.calls.length,1);
  assert.equal(f.view().info.used,1);
  assert.equal(f.view().info.waiting,1);
  assert.match(f.view().rows[0].report,/仅人工核对/);
  assert(!f.inbox().issues.some(i=>i.kind==='execution'));
  await f.restart();
  assert.equal(f.recovered.length,1);
  assert.equal(f.calls.length,1);
});
