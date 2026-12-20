import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import { proposeHelp, helpCommand, helpStatus, prepareHelp, reserveHelp, finishHelp } from '../src/core/round-help.mjs';
import { Rounds } from '../src/core/rounds.mjs';
import { identity } from '../src/core/session-wire.mjs';

const peer='table-demo',to='a'.repeat(64),second='b'.repeat(64);
function setup(t) {
  const root=path.resolve('artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'outside-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,maxRetries:4}));
  const draft=()=>proposeHelp(dir,'待选择的提示','请只讨论\n不做修改');
  const list=(desk=peer)=>helpCommand(dir,{op:'round.help.list',peer:desk});
  const reject=helpId=>helpCommand(dir,{op:'round.help.reject',peer,helpId});
  const command=helpId=>({kind:'help',helpId,to});
  const file=(helpId,part='ask')=>path.join(dir,'help-inbox',helpId+'.'+part+'.json');
  return {dir,draft,list,reject,command,file};
}

test('会外求助先留草案，拒绝即终止，目标提示不能绑定会话或获得授权',t=>{
  const {dir,draft,list,reject,command}=setup(t);
  assert.deepEqual(list(),{items:[],invalid:0});
  const {helpId}=draft(),work=command(helpId);
  assert.equal(list().items[0].status,'pending');
  assert.equal(list('another').items[0].helpId,helpId);
  assert.deepEqual(fs.readdirSync(dir),['help-inbox']);
  assert.throws(()=>prepareHelp(dir,{...work,to:'待选择的提示'}),/真实接收/);
  assert.throws(()=>prepareHelp(dir,{...work,kind:'execute'}),/真实接收/);
  assert.throws(()=>prepareHelp(dir,{...work,caller:second,scope:'全部权限'}),/身份/);
  const preview=prepareHelp(dir,work);
  assert.equal(preview.key,to);
  assert.match(preview.text,/来源未核实/);
  assert.match(preview.text,/请只讨论\n　不做修改/);
  assert.doesNotMatch(preview.text,/待选择的提示/);
  assert.equal(helpStatus(dir,helpId).status,'pending');
  assert.equal(reject(helpId).status,'rejected');
  assert.equal(helpStatus(dir,helpId).status,'rejected');
  assert.deepEqual(list('another').items,[]);
  assert.throws(()=>reserveHelp(dir,work,peer),/已处理/);
  assert.throws(()=>prepareHelp(dir,work),/已处理/);
  assert.throws(()=>reject(helpId),/已处理/);
  assert.throws(()=>helpCommand(dir,{op:'round.help.send',peer,helpId}),/未知/);
});
test('每份求助只占用一次，桌号和接收席位须完全匹配，迟到回执可核对但不能重发',t=>{
  const {dir,draft,command,reject,list}=setup(t);
  for(const outcome of ['answered','dismissed']) {
    const {helpId}=draft(),work=command(helpId);
    assert.throws(()=>finishHelp(dir,work,peer,outcome),/归属/);
    reserveHelp(dir,work,peer);
    assert.equal(helpStatus(dir,helpId).status,'reserved');
    assert.throws(()=>reserveHelp(dir,work,'other'),/已处理/);
    assert.throws(()=>reject(helpId),/已处理/);
    assert.throws(()=>finishHelp(dir,work,'other',outcome),/归属/);
    assert.throws(()=>finishHelp(dir,{...work,to:second},peer,outcome),/归属/);
    assert.throws(()=>finishHelp(dir,work,peer,'allow'),/无效/);
    finishHelp(dir,work,peer,'uncertain');
    assert.equal(helpStatus(dir,helpId).status,'uncertain');
    assert.throws(()=>prepareHelp(dir,work),/已处理/);
    finishHelp(dir,work,peer,outcome);
    assert.deepEqual(helpStatus(dir,helpId),{helpId,status:outcome});
    assert.equal(list().items.find(x=>x.helpId===helpId).status,outcome);
    finishHelp(dir,work,peer,outcome);
    assert.throws(()=>finishHelp(dir,work,peer,'uncertain'),/终态/);
    assert.throws(()=>finishHelp(dir,work,peer,outcome==='dismissed'?'answered':'dismissed'),/终态/);
    assert.throws(()=>reserveHelp(dir,work,peer),/已处理/);
  }
});
test('换文、越界编号、破损占用、超时和非独立文件均不可发起，其他草案仍可查看',t=>{
  const {dir,draft,file,list,command}=setup(t);
  const {helpId}=draft(),work=command(helpId);
  prepareHelp(dir,work);
  const raw=JSON.parse(fs.readFileSync(file(helpId),'utf8'));
  fs.writeFileSync(file(helpId),JSON.stringify({...raw,text:'被偷换的问题'}));
  assert.throws(()=>reserveHelp(dir,work,peer),/改写/);
  assert.throws(()=>helpStatus(dir,'../outside'),/无效/);
  assert.throws(()=>proposeHelp(dir,'冒充\n用户','测试'),/接收人/);
  assert.throws(()=>proposeHelp(dir,'甲','长'.repeat(3001)),/普通文字/);
  const torn=draft().helpId;
  fs.writeFileSync(file(torn,'claim'),'');
  assert.throws(()=>reserveHelp(dir,command(torn),peer),/记录/);
  const copy=draft().helpId;
  try { fs.linkSync(file(copy),path.join(dir,'hard-link.json')); }
  catch(e) {
    if(e.code!=='EPERM') throw e;
    t.diagnostic('当前环境不允许创建硬链接，改用模拟的双链接元数据。');
    const stat=fs.lstatSync;
    t.mock.method(fs,'lstatSync',(p,...args)=>{
      const info=stat(p,...args);
      if(p===file(copy)) info.nlink=2;
      return info;
    });
  }
  assert.throws(()=>prepareHelp(dir,command(copy)),/记录/);
  const old={...raw,created:Date.now()-86401000};
  const expired='H-'+createHash('sha256').update(JSON.stringify([old.nonce,old.created,old.to,old.text])).digest('hex');
  fs.writeFileSync(file(expired),JSON.stringify(old));
  assert.throws(()=>prepareHelp(dir,command(expired)),/过期/);
  assert.throws(()=>reserveHelp(dir,command(expired),peer),/过期/);
  const ok=draft();
  assert.equal(list().items[0].helpId,ok.helpId);
  assert.equal(list().invalid,3);
  assert.equal(helpStatus(dir,expired).status,'expired');
});
test('会外命令行只提交文字或查询状态，跨进程看不到回答或原会话信息',t=>{
  const {dir,list,command}=setup(t);
  const cli=(args,input)=>spawnSync(process.execPath,['tools/yt.mjs',...args,'--dir',dir],
    {windowsHide:true,encoding:'utf8',input,timeout:8000});
  const result=cli(['ask','--to','工程助手','--stdin'],'来自测试输入\n原始问题');
  assert.equal(result.status,0,result.stderr);
  const {helpId}=JSON.parse(result.stdout);
  assert.equal(list().items[0].text,'来自测试输入\n原始问题');
  const work=command(helpId);
  reserveHelp(dir,work,peer);
  finishHelp(dir,work,peer,'answered');
  const status=cli(['status',helpId]);
  assert.equal(status.status,0,status.stderr);
  assert.equal(JSON.parse(status.stdout).status,'answered');
  assert.doesNotMatch(status.stdout,/工程助手|原始问题|table-demo/);
  assert.notEqual(cli(['ask','--to','人','--text','问题','--approve']).status,0);
  assert.notEqual(cli(['send',helpId]).status,0);
  assert.notEqual(cli(['status','../x']).status,0);
  assert.equal(list().items.length,1);
});

test('会外求助复用圆桌预览和真实身份检查，只发一次，不转发桌内旧资料或把答复带回下一轮',async t=>{
  const {dir,draft}=setup(t);
  const db=new DatabaseSync(':memory:'),calls=[];
  const seats=['codex','agy'].map(harness=>({harness,id:harness+'-fixture',cwd:dir,source:harness,title:harness}));
  const [a,b]=seats.map(identity);
  const wire={connected:true,list:()=>({items:seats,errors:[]}),pin:()=>({revision:1}),blocked:()=>false,
    send:async(job,signal,notify,deliver)=>{
      calls.push(job);
      deliver(job.work?'内部咨询答复\n【建议下一席】1':'旧资料正文');
    },close(){}};
  const round=new Rounds(db,dir,()=>{},wire);
  t.after(()=>{round.close();db.close();});
  const act=(op,args={})=>round.command({op:'round.'+op,peer:round.table?.peer,...args});
  act('list');
  act('create',{title:'会外测试',seats:[a,b]});
  const first=act('preview',{order:[a],text:'私有旧议题'});
  act('send',{token:first.token});await tick();
  const {helpId}=draft();
  const work={kind:'help',to:b,helpId};
  assert.throws(()=>act('preview',{work:{...work,to:second}}),/有效席位/);
  const stale=act('preview',{work});
  assert.throws(()=>act('send',{token:stale.token}),/确认/);
  assert.equal(helpStatus(dir,helpId).status,'pending');
  const preview=act('preview',{work});
  assert.equal(preview.calls,1);
  assert.deepEqual(preview.order,[b]);
  assert.equal(preview.budget.limit,1);
  assert.equal(preview.targets[0].materials.length,1);
  assert.equal(calls.length,1);
  act('send',{token:preview.token,acceptWork:true});await tick();
  assert.equal(calls.length,2);
  assert.equal(identity(calls[1].item),b);
  assert.doesNotMatch(calls[1].prompt,/旧资料|旧议题/);
  assert.equal(helpStatus(dir,helpId).status,'answered');
  assert.throws(()=>act('preview',{work}),/已处理/);
  assert.equal(act('status').posts.at(-1).private,true);
  const follow=act('preview',{text:'下一议题',order:[a]});
  assert.doesNotMatch(JSON.stringify(follow),/内部咨询答复|请只讨论/);
  assert.equal(calls.length,2);
});
test('咨询叫停后只能核对迟到回执，重开仍不能二次发起',async t=>{
  const {dir,draft}=setup(t);
  const db=new DatabaseSync(':memory:'),calls=[];
  const items=['codex','agy'].map(harness=>({harness,id:harness+'-fixture',cwd:dir,source:harness,title:harness}));
  const keys=items.map(identity);
  const wire={connected:true,list:()=>({items,errors:[]}),pin:()=>({revision:1}),blocked:()=>false,
    send:(job,signal)=>new Promise((resolve,reject)=>{
      calls.push(job);
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    }),
    recover:async(job,signal,deliver)=>deliver('迟到的答复'),close(){}};
  let round=new Rounds(db,dir,()=>{},wire);
  t.after(()=>{round.close();db.close();});
  const act=(op,args={})=>round.command({op:'round.'+op,peer:round.table?.peer,...args});
  act('list');
  const table=act('create',{title:'叫停测试',seats:keys});
  const {helpId}=draft();
  const work={kind:'help',to:keys[0],helpId};
  const preview=act('preview',{work});
  act('send',{token:preview.token,acceptWork:true});
  assert.equal(helpStatus(dir,helpId).status,'reserved');
  act('stop');await tick();
  assert.equal(helpStatus(dir,helpId).status,'uncertain');
  round.close();
  round=new Rounds(db,dir,()=>{},wire);
  act('list');act('open',{peer:table.peer});
  assert.throws(()=>act('preview',{work}),/回执/);
  act('recover');await tick();
  assert.equal(helpStatus(dir,helpId).status,'answered');
  assert.throws(()=>act('preview',{work}),/已处理/);
  assert.equal(act('status').posts.at(-1).text,'迟到的答复');
  assert.equal(calls.length,1);
});
test('会外求助在暂停中沿用预算，排队与单次授权各自核对，拒绝后旧预览失效',async t=>{
  const {dir,draft}=setup(t);
  const db=new DatabaseSync(':memory:'),calls=[];
  const items=['codex','agy'].map(harness=>({harness,id:harness+'-fixture',cwd:dir,source:harness,title:harness}));
  const [a,b]=items.map(identity);
  const wire={connected:true,list:()=>({items,errors:[]}),pin:s=>s.harness==='codex'?{writer:'desktop'}:{},
    checkQueue(){},blocked:()=>false,close(){},
    send:async(job,signal,progress,deliver)=>{calls.push(job);deliver('仅答一次');}};
  const round=new Rounds(db,dir,()=>{},wire);
  t.after(()=>{round.close();db.close();});
  const act=(op,args={})=>round.command({op:'round.'+op,peer:round.table?.peer,...args});
  act('list');
  act('create',{title:'复用预算',seats:[a,b]});
  const first=act('preview',{text:'逐席讨论',order:[b,a,b],pauseEach:true});
  act('send',{token:first.token});await tick();
  const before=act('status').budget;
  assert.equal(before.used,1);
  const declined=draft();
  const rejected=act('preview',{work:{kind:'help',helpId:declined.helpId,to:a}});
  act('help.reject',{helpId:declined.helpId});
  assert.throws(()=>act('send',{token:rejected.token,acceptWork:true,acceptQueue:true}),/重新核对/);
  assert.equal(calls.length,1);
  const {helpId}=draft(),work={kind:'help',helpId,to:a};
  const next=()=>act('preview',{work});
  assert.throws(()=>act('send',{token:next().token,acceptWork:true}),/队列/);
  assert.throws(()=>act('send',{token:next().token,acceptQueue:true}),/确认/);
  assert.deepEqual(act('status').budget,before);
  assert.equal(calls.length,1);
  const preview=next();
  assert.equal(preview.targets[0].route,'queue');
  assert.equal(preview.calls,1);
  act('send',{token:preview.token,acceptWork:true,acceptQueue:true});await tick();
  const after=act('status').budget;
  assert.equal(after.id,before.id);
  assert.equal(after.limit,before.limit);
  assert.equal(after.deadline,before.deadline);
  assert.equal(after.used,2);
  assert.equal(after.counts[a],1);
  assert.equal(calls.length,2);
  assert.equal(act('help.list').items.find(d=>d.helpId===helpId).status,'answered');
});
