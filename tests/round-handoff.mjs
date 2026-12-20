// Run with node tests/round-handoff.mjs. Only the two native engines are simulated.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate as tick} from 'node:timers/promises';
import {Rounds} from '../src/core/rounds.mjs';
import {identity} from '../src/core/session-wire.mjs';

const root=path.resolve(import.meta.dirname,'../artifacts/tests');
fs.mkdirSync(root,{recursive:true});
const dir=fs.mkdtempSync(path.join(root,'round-handoff-'));
const cli=path.resolve(import.meta.dirname,'../tools/yt.mjs');
const yt=(...args)=>JSON.parse(execFileSync(process.execPath,[cli,...args,'--dir',dir],
  {encoding:'utf8',cwd:dir,windowsHide:true,env:{...process.env,TEMP:dir,TMP:dir}}));
const digest=data=>createHash('sha256').update(data).digest('hex');
const calls=[],checks=[];
let db,round,peer;

// Each engine keeps its own receipt log across desk restarts. A simulated
// disconnect happens after the native answer exists but before Table sees it.
function engine(harness,route,title) {
  const cwd=path.join(dir,title);
  fs.mkdirSync(cwd);
  const item={id:randomUUID(),harness,source:'fixture',title,cwd};
  const key=identity(item),receipts=new Map(),answers=[];
  return {
    item,key,answers,
    pin:()=>({writer:route==='queue',revision:receipts.size}),
    async send(job,signal,progress,deliver) {
      calls.push(structuredClone(job));
      assert.equal(job.route,route);
      assert.equal(identity(job.item),key);
      assert(!receipts.has(job.messageId));
      const {answer,disconnect}=answers.shift();
      const text=typeof answer==='function'?answer(job):answer;
      if(route==='queue') progress('已排队',{queueId:randomUUID()});
      receipts.set(job.messageId,{prompt:job.prompt,text});
      if(disconnect) return new Promise((_,reject)=>{
        signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
      });
      deliver(text);
    },
    async recover(job,signal,deliver) {
      checks.push(job.messageId);
      const receipt=receipts.get(job.messageId);
      assert.equal(receipt.prompt,job.prompt);
      deliver(receipt.text);
    }
  };
}

const cmd=(op,args={})=>round.command({op:'round.'+op,peer,...args});
const state=()=>cmd('status');
const current=()=>cmd('work').requests[0];
const preview=work=>cmd('preview',{work});
const confirm=token=>cmd('send',{token,acceptQueue:true,acceptWork:true});
const snapshot=()=>JSON.parse(JSON.stringify(state().posts));
async function settled() {
  await tick();
  assert.equal(state().active,false,state().phase);
  assert.equal(state().pending,false,state().phase);
}
async function send(review,...steps) {
  const count=calls.length;
  assert.equal(review.calls,steps.length);
  assert.deepEqual(review.order.slice(0,review.calls),steps.map(([actor])=>actor.key));
  for(const [actor,answer] of steps) actor.answers.push({answer});
  confirm(review.token);
  await settled();
  assert.equal(calls.length,count+steps.length,state().phase);
  assert.deepEqual(calls.slice(count).map(j=>identity(j.item)),steps.map(([actor])=>actor.key));
  for(const [actor] of steps) assert.equal(actor.answers.length,0);
}
function close() {
  round?.close();
  db?.close();
  round=db=null;
}

try {
  const dev=engine('codex','queue','程序'),art=engine('agy','sidecar','设计');
  const a=dev.key,b=art.key;
  const wires=new Map([[a,dev],[b,art]]);
  const restart=async()=>{
    close();
    await tick();
    db=new DatabaseSync(path.join(dir,'desk.sqlite'));
    round=new Rounds(db,dir,()=>{},{
      connected:true,list:()=>({items:[dev.item,art.item],errors:[]}),close(){},
      blocked:()=>false,checkQueue(){},pin:item=>wires.get(identity(item)).pin(),
      send:(job,...rest)=>wires.get(identity(job.item)).send(job,...rest),
      recover:(job,...rest)=>wires.get(identity(job.item)).recover(job,...rest)
    });
    cmd('list');
    if(peer) cmd('open');
    else peer=cmd('create',{title:'下载按钮',seats:[a,b]}).peer;
  };
  await restart();
  cmd('mode',{mode:'chat'});
  await send(cmd('preview',{text:'下载按钮用什么图标？',strategy:'dynamic',limit:2}),
    [dev,'向下的箭头怎么样？\n【建议下一席】2']);
  const chat=state().budget;
  assert.equal(chat.paused.suggested,b);
  assert.equal(chat.used,1);
  assert.equal(calls.length,1);
  await send(cmd('preview',{continueId:chat.id,strategy:'fixed',order:[b],text:'也要兼容小尺寸。'}),
    [art,'加一条托盘线，小尺寸也能看懂。']);
  assert.deepEqual(calls[1].included,[1,2,3]);
  assert.equal(state().budget.used,2);

  cmd('mode',{mode:'topic'});
  await send(cmd('preview',{strategy:'fixed',history:'focused',quotes:[2,4],text:'确定图标规格。'}),
    [dev,'请设计席交付 24 像素的 SVG。'],[art,'建议保留托盘线。'],
    [dev,'【共识】24 像素，保留托盘线。\n【待办】请设计席提供 SVG。']);
  assert.deepEqual(calls.slice(2).map(j=>j.kind),['proposal','response','closing']);
  assert.match(calls[2].prompt,/切至议题讨论/);
  assert.match(calls[2].prompt,/引用 #2、#4/);
  assert.deepEqual(cmd('work').decisions,[]);
  const decision={sources:[6,7],text:'采用 24 像素箭头加托盘线。'};
  cmd('decide',decision);
  const prior=snapshot(),budget=state().budget;
  assert.equal(budget.used,3);
  assert.deepEqual(cmd('work').decisions,[{number:9,...decision}]);

  cmd('mode',{mode:'execute'});
  const task={kind:'task',to:b,goal:'检查内部画布规格',scope:'只读取画布尺寸',acceptance:'报告宽高'};
  const canvas=path.join(art.item.cwd,'画布.txt');
  fs.writeFileSync(canvas,'24 × 24');
  assert.throws(()=>cmd('send',{token:preview(task).token}),/确认/);
  assert.equal(calls.length,5);
  await send(preview(task),[art,()=>'内部画布为 '+fs.readFileSync(canvas,'utf8')]);
  assert.equal(cmd('work').reports[0].reply,'内部画布为 24 × 24');
  cmd('request.create',{from:a,to:b,source:6,goal:'绘制内部下载图标',scope:'只在设计工作区新建 SVG',
    acceptance:'24 像素箭头和托盘线，说明验证结果',limit:4});
  const requestId=current().id;
  assert.equal(requestId,'R-001');
  const request=kind=>preview({kind,requestId});
  const inbox=path.join(dev.item.cwd,'收件');
  fs.mkdirSync(inbox);
  const proofs=[];
  for(const version of [1,2]) {
    const src='绘制稿 '+version+'.svg',dest='收件/图标 '+version+'.svg';
    const data='<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24">'+
      '<path d="M12 3V16M6 10L12 16L18 10M3 21H21" fill="none" stroke="black" stroke-width="'+version+'"/></svg>';
    const make=()=>{
      fs.writeFileSync(path.join(art.item.cwd,src),data,{flag:'wx'});
      return '内部绘制报告\nsubmit R-001 v'+version+' '+src+' | 画布与笔画已核对';
    };
    const dispatch=request('dispatch');
    assert.deepEqual(dispatch.targets.map(t=>t.key),[b]);
    if(version===1) {
      art.answers.push({answer:make,disconnect:true});
      confirm(dispatch.token);
      assert(state().active && state().pending);
      const ticket=calls.at(-1).messageId;
      await restart();
      assert.equal(cmd('inspect').id,ticket);
      assert.equal(cmd('recent')[0].status,'待核对');
      assert.throws(()=>request('dispatch'),/核对/);
      assert.equal(current().used,1);
      cmd('recover');
      await settled();
      assert.throws(()=>cmd('recover'),/没有待核对/);
      assert.deepEqual(checks,[ticket]);
      assert.equal(calls.length,7);
    } else {
      await send(dispatch,[art,make]);
      assert.match(calls.at(-1).prompt,/笔画加粗至 2/);
    }
    assert(calls.at(-1).prompt.includes('submit R-001 v'+version));
    assert.equal(current().status,'submitted');
    const proof={requestId,version,sha256:digest(data)};
    proofs.push(proof);
    const v=current().versions.at(-1);
    assert.equal(v.sha256,proof.sha256);
    assert.equal(v.previous,version===1?undefined:1);
    assert.equal(v.deliveredPath,undefined);
    assert.throws(()=>request('return'),/确认复制/);
    const copy={...proof,path:dest,confirmed:true};
    assert.throws(()=>cmd('request.share',{...copy,confirmed:false}),/确认/);
    assert(!fs.existsSync(path.join(dev.item.cwd,dest)));
    if(version===2) assert.throws(()=>cmd('request.share',{...copy,path:'收件/图标 1.svg'}),/存在/);
    cmd('request.share',copy);
    assert.equal(fs.readFileSync(path.join(dev.item.cwd,dest),'utf8'),data);
    assert.equal(current().used,version*2-1);
    assert.throws(()=>cmd('request.accept',proof),/尚未送达/);
    const review=request('return');
    assert.deepEqual(review.targets.map(t=>t.key),[a]);
    await send(review,[dev,version===1?'内部评审意见，笔画太细。':'内部评审通过。']);
    const {prompt}=calls.at(-1);
    assert(prompt.includes(dest) && prompt.includes(proof.sha256));
    assert.doesNotMatch(prompt,/绘制稿|内部绘制报告/);
    assert.equal(current().status,'delivered');
    assert.equal(current().used,2*version);
    if(version===1) {
      cmd('request.revise',{requestId,version,feedback:'笔画加粗至 2'});
      await restart();
      assert.equal(current().status,'open');
      assert.equal(current().used,2);
    }
  }
  assert.throws(()=>cmd('request.accept',proofs[0]),/版本/);
  cmd('request.accept',proofs[1]);
  assert.equal(current().status,'accepted');
  assert.equal(current().used,current().limit);
  assert.deepEqual(state().budget,budget);
  for(const proof of proofs) {
    assert.equal(digest(fs.readFileSync(path.join(inbox,'图标 '+proof.version+'.svg'))),proof.sha256);
  }

  cmd('mode',{mode:'topic'});
  const privateInfo=/内部|R-001|绘制稿|收件\/|会外专问|独立答复/;
  const report=state().posts.find(p=>p.private && p.kind==='report');
  assert.throws(()=>cmd('decide',{text:'另记',sources:[report.number]}),/公开/);
  assert.throws(()=>cmd('preview',{text:'引用',quote:report.number}),/公开/);
  await send(cmd('preview',{text:'还有什么要验证？',order:[b,a],history:'all'}),
    [art,'在暗色背景上验证。'],[dev,'同意，补充高对比度检查。']);
  assert.deepEqual(calls.at(-2).included,[8,9,20]);
  assert.deepEqual(calls.at(-1).included,[9,20,21]);
  assert(calls.slice(-2).every(c=>c.prompt.includes(decision.text)));
  const {helpId}=yt('ask','--to','未确认目标','--text','会外专问，如何验收？');
  assert.equal(cmd('help.list').items[0].helpId,helpId);
  const help={kind:'help',helpId,to:a};
  const ask=preview(help);
  assert.equal(yt('status',helpId).status,'pending');
  assert.equal(calls.length,12);
  await send(ask,[dev,'独立答复，请在两种背景上检查。']);
  assert.match(calls.at(-1).prompt,/会外专问/);
  assert.doesNotMatch(calls.at(-1).prompt,/未确认目标|R-001|内部/);
  const external=yt('status',helpId);
  assert.equal(external.status,'answered');
  assert.doesNotMatch(JSON.stringify(external),privateInfo);
  const saved=snapshot();
  await restart();
  assert.throws(()=>preview(help),/已处理/);
  assert.deepEqual(snapshot(),saved);
  assert.deepEqual(snapshot().slice(0,prior.length),prior);
  assert.equal(cmd('work').reports.length,6);
  assert.equal(cmd('work').reports.at(-1).reply,'独立答复，请在两种背景上检查。');
  assert.equal(current().versions.length,2);
  assert.equal(current().status,'accepted');
  assert.deepEqual(current().versions.map(v=>v.sha256),proofs.map(p=>p.sha256));
  const next=cmd('preview',{text:'继续评审',history:'all',order:[b]});
  assert.deepEqual(next.targets[0].materials.map(m=>m.number),[22,25]);
  assert.doesNotMatch(JSON.stringify([cmd('minutes'),cmd('recent'),next]),privateInfo);
  for(const job of calls.filter(j=>!j.work)) assert.doesNotMatch(job.prompt,privateInfo);
  for(const job of calls.filter(j=>j.work)) assert.deepEqual(job.included,[job.inputNumber]);
  assert.equal(calls.length,13);
  assert.equal(new Set(calls.map(j=>j.messageId)).size,13);
  assert.equal(checks.length,1);
  console.log('通过 · 闲聊、议题、决定、执行、跨工作区交付两版、回到议题、会外求助。'+
    '两席共 13 次模拟调用，交付占 4 次，中断核对 1 次，未重投。');
} finally {
  close();
  fs.rmSync(dir,{recursive:true,maxRetries:4});
}
