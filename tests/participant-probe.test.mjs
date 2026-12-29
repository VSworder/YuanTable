import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {arm,bind,bundles,observe,respond} from '../tools/participant-probe.mjs';
import {snapshot,readTurn} from '../src/core/relay/agy-desktop.mjs';

function lab(t,engine) {
  const dir=path.resolve('artifacts/tests');
  fs.mkdirSync(dir,{recursive:true});
  const root=fs.mkdtempSync(path.join(dir,'native-room-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const pkg=bundles(root);
  const id=randomUUID(),cwd=root;
  bind(root,engine,id,cwd);
  const runtime=path.join(root,'runtime',engine);
  const input=msg=>engine==='codex'?{hook_event_name:'UserPromptSubmit',session_id:id,cwd,turn_id:randomUUID(),prompt:msg}:
    {hookEventName:'PreInvocation',conversationId:id,rootConversationId:id,workspacePaths:[cwd],cwd,invocationNum:0,lastUserInput:msg};
  const call=p=>respond(runtime,engine,p);
  return {root,id,cwd,pkg,call,input,runtime};
}

test('only the Codex private control tolerates a single final line ending',t=>{
  const {root,call,input}=lab(t,'codex');
  const phrase='桌外握手';
  arm(root,'codex','outside',phrase);
  for(const extra of [' ',' \n','\n\n','\r','\n另起一句']) {
    assert.equal(call(input(phrase+extra)),undefined);
    assert.deepEqual(observe(root,'codex'),{});
  }
  assert.equal(call(input(phrase+'\n')),undefined);
  assert.deepEqual(observe(root,'codex'),{outside:{action:'none'}});
  arm(root,'codex','first','桌内题');
  assert.equal(call(input('桌内题\n')),undefined);
  assert.equal(observe(root,'codex').first,undefined);
  assert(call(input('桌内题')));
  const other=lab(t,'agy');
  arm(other.root,'agy','outside',phrase);
  other.call(other.input(phrase+'\n'));
  assert.deepEqual(observe(other.root,'agy'),{});
});

test('a CRLF in the registered desktop control works with a plain prompt',t=>{
  const {root,call,input}=lab(t,'codex');
  arm(root,'codex','outside','桌外握手\r\n');
  assert.equal(call(input('桌外握手')),undefined);
  assert.deepEqual(observe(root,'codex'),{outside:{action:'none'}});
});

for(const engine of ['codex','agy']) {
  test(engine+' scoped first, same question retry, follow-up, switch and private control',t=>{
    const {root,call,input,runtime}=lab(t,engine);
    const text='【圆桌 · 插件实测｜闲聊】\nnight-'+randomUUID();
    const key=arm(root,engine,'first',text);
    const p=input(text);
    for(const event of [input('prefix '+text),input(text+'!'),{...p,cwd:path.dirname(root)},
      {...p,session_id:'unbound',conversationId:'unbound',rootConversationId:'unbound'},
      {...p,agent_id:'child',rootConversationId:'parent'},{...p,turn_id:null,invocationNum:-1}])
      assert.equal(call(event),undefined);
    assert.deepEqual(observe(root,engine),{});
    const raw=JSON.stringify(call(input(text.replace('\n','\r\n'))));
    assert(raw.includes(key) && !raw.includes('night-'));
    assert.equal(call(p),undefined);
    assert.equal(call({...p,invocationNum:1}),undefined);
    arm(root,engine,'again','again');
    assert.equal(call(input('again')),undefined);
    const marker=arm(root,engine,'mode','switch');
    const delta=JSON.stringify(call(input('switch')));
    assert(delta.includes(marker) && !delta.includes(key) && !delta.includes('本次「插件实测」的夜航题'));
    arm(root,engine,'outside','outside');
    assert.equal(call(input('outside')),undefined);
    assert.deepEqual(Object.values(observe(root,engine)).map(s=>s.action),['load','reuse','delta','none']);
    for(const f of fs.readdirSync(runtime)) assert(!fs.readFileSync(path.join(runtime,f),'utf8').includes(text.split('\n')[1]));
    const old=Date.now;
    t.mock.method(Date,'now',()=>old()+7200000);
    arm(root,engine,'rejoin','expired');
    assert.equal(call(input('expired')),undefined);
  });
  test(engine+' recovery records the evidence available, no private injection',t=>{
    const {root,call,input}=lab(t,engine);
    arm(root,engine,'first','start');call(input('start'));
    const compact={...input(''),hook_event_name:'PostCompact',trigger:'manual'};
    assert.equal(call({...compact,cwd:path.dirname(root)}),undefined);
    assert.equal(observe(root,engine).compact,undefined);
    assert.equal(call(compact),undefined);
    assert.equal(call(input('private')),undefined);
    const key=arm(root,engine,'rejoin','resume');
    assert(JSON.stringify(call(input('resume'))).includes(key));
    assert.equal(observe(root,engine).rejoin.action,engine==='codex'?'restore':'explicit-rejoin');
  });
}

test('Antigravity native shell command, SDK envelope and current receipt boundary',t=>{
  const {root,pkg,input,id}=lab(t,'agy');
  const text='【圆桌 · 插件实测｜闲聊】夜航';
  const key=arm(root,'agy','first',text);
  const [group]=Object.values(JSON.parse(fs.readFileSync(path.join(pkg.agy,'hooks.json'))));
  const cmd=group.PreInvocation[0].command;
  const out=spawnSync(cmd,{cwd:pkg.agy,shell:true,input:JSON.stringify(input(text)),encoding:'utf8',timeout:5000,windowsHide:true});
  assert.equal(out.status,0,out.stderr);
  const note=JSON.parse(out.stdout).injectSteps[0].systemMessage.systemMessage;
  assert(note.includes(key));
  const cfg={desktopBrainDir:root};
  const file=path.join(root,id,'.system_generated','logs','transcript.jsonl');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const row=(step_index,type,source,content)=>JSON.stringify({step_index,type,source,status:'DONE',content})+'\n';
  fs.writeFileSync(file,row(1,'PLANNER_RESPONSE','MODEL','seed'));
  const pin=snapshot(cfg,id);
  const sent=row(2,'USER_INPUT','USER_EXPLICIT','<USER_REQUEST>\n'+text+'\n</USER_REQUEST>');
  const system=row(3,'SYSTEM_MESSAGE','SYSTEM_SDK','The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n'+note+'\n</SYSTEM_MESSAGE>');
  fs.appendFileSync(file,sent+system+row(4,'PLANNER_RESPONSE','MODEL','answer'));
  assert.throws(()=>readTurn(pin,text),/其他输入或未知事件/);
});
