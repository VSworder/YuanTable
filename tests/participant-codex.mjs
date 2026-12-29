// Run manually. No account or upstream model is needed.
import fs from 'node:fs';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as pause} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {bundles,bind,arm,observe,name as labName,market as labMarket,testNote} from '../tools/participant-probe.mjs';
import * as participant from '../src/core/participant.mjs';
import {findCodex,codexIndex,pinCodex,queueCodex,codexReceipt} from '../src/core/codex-session.mjs';

const production=process.argv.includes('--production');
const name=production?participant.plugin:labName,market=production?participant.market:labMarket;
const exe=process.argv.slice(2).find(x=>x!=='--production')||findCodex();
assert(path.isAbsolute(exe));
const base=path.resolve('artifacts/tests');
fs.mkdirSync(base,{recursive:true});
const root=fs.mkdtempSync(path.join(base,'participant-'));
const cwd=path.join(root,'project');
const env={NO_PROXY:'127.0.0.1,localhost'};
for(const k of ['PATH','PATHEXT','SystemRoot','SystemDrive','ComSpec','WINDIR','ProgramFiles']) if(process.env[k]) env[k]=process.env[k];
for(const k of ['HOME','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','CODEX_HOME','XDG_CACHE_HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME']) {
  env[k]=path.join(root,k);
  fs.mkdirSync(env[k]);
}
fs.mkdirSync(cwd);
const opts={cwd,env,windowsHide:true,stdio:'pipe'};
const requests=[];
const server=createServer(async(req,res)=>{
  if(req.url!=='/v1/responses') return res.writeHead(404).end();
  let raw=''; for await (const b of req) raw+=b;
  const payload=JSON.parse(raw);
  requests.push(payload.input);
  const n=requests.length;
  res.writeHead(200,{'content-type':'text/event-stream'});
  let sequence_number=0;
  const send=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data,sequence_number:sequence_number++})+'\n\n');
  const response={id:'resp_'+n,object:'response',status:'in_progress',model:payload.model,output:[]};
  const item={id:'msg_'+n,type:'message',role:'assistant',status:'in_progress',content:[]};
  send('response.created',{response});
  send('response.output_item.added',{output_index:0,item});
  send('response.output_text.delta',{item_id:item.id,output_index:0,delta:'mock-'+n});
  item.status='completed'; item.content=[{type:'output_text',text:'mock-'+n}];
  send('response.output_item.done',{output_index:0,item});
  send('response.completed',{response:{...response,output:[item],status:'completed',usage:{input_tokens:31,output_tokens:8,total_tokens:39}}});
  res.end();
});
function run(bin,args) {
  const result=spawnSync(bin,args,{...opts,timeout:20000,encoding:'utf8'});
  assert.equal(result.status,0,String(result.error??result.stderr?.slice(-700)??result.stdout));
  return result.stdout;
}
let child,closed;
const changes=[];
async function start() {
  child=spawn(exe,['app-server'],opts);
  closed=once(child,'close');
  child.stdin.on('error',()=>{});
  let err='',seq=0;
  child.stderr.setEncoding('utf8').on('data',x=>{err=(err+x).slice(-600)});
  const calls=new Map();
  const send=v=>child.stdin.write(JSON.stringify(v)+'\n');
  createInterface({input:child.stdout}).on('line',line=>{
    const msg=JSON.parse(line);
    if(!msg.method) calls.get(msg.id)?.(msg);
    if(msg.method==='turn/completed'||msg.method==='thread/compacted')changes.push(msg.method);
  });
  async function rpc(method,params) {
    const id=++seq;
    const msg=await Promise.race([new Promise(ok=>{calls.set(id,ok);send({id,method,params});}),
      pause(12000,null,{ref:false}).then(()=>{throw Error(method+' timed out '+err);})]);
    calls.delete(id);
    if(msg.error) throw Error(JSON.stringify(msg.error));
    return msg.result;
  }
  await rpc('initialize',{clientInfo:{name:'yuantable_lab',title:'YuanTable lab',version:'0.1.0'},capabilities:{experimentalApi:true}});
  send({method:'initialized',params:{}});
  return rpc;
}
async function end() {
  if(!child)return;
  child.stdin.end();
  const t=setTimeout(()=>child.kill(),2500);
  await closed; clearTimeout(t); child=null;
}
try {
  const dir=path.join(root,'simulation-data','participant'),entry=path.join(root,'core','participant.mjs');
  if(production) {
    fs.mkdirSync(path.dirname(entry));
    fs.copyFileSync(path.join(import.meta.dirname,'../src/core/participant.mjs'),entry);
    fs.cpSync(path.join(import.meta.dirname,'../src/core/participant'),path.join(root,'core','participant'),{recursive:true});
    participant.setParticipant(dir,'codex',true);
  }
  const {marketplace,agy}=production?participant.bundles(root,process.execPath,entry):bundles(root);
  const agyReport=JSON.parse(run('agy.exe',['plugin','validate',agy,'--strict','--json']));
  assert.equal(agyReport.components.hooks,1);
  console.log('Native Antigravity plugin strict validation OK');
  server.listen(0,'127.0.0.1');await once(server,'listening');
  fs.writeFileSync(path.join(env.CODEX_HOME,'config.toml'),[
    'model_provider="loopback"','model="gpt-6.3-astra"','check_for_update_on_startup=false',
    '[analytics]','enabled=false','[model_providers.loopback]','name="LocalTest"',
    'base_url="http://127.0.0.1:'+server.address().port+'/v1"','wire_api="responses"',
    'stream_max_retries=0','request_max_retries=0',''].join('\n'));
  console.log(run(exe,['--version']).trim());
  run(exe,['plugin','marketplace','add',marketplace]);
  run(exe,['plugin','add',name+'@'+market]);
  let rpc=await start();
  const listing=await rpc('hooks/list',{cwds:[cwd]});
  const hooks=listing.data[0].hooks;
  assert.deepEqual(hooks.map(h=>h.eventName).sort(),['postCompact','userPromptSubmit']);
  await end();
  // Only these two exact fixture handlers, in the fresh disposable home.
  const expected=JSON.parse(fs.readFileSync(path.join(marketplace,'plugins',name,'hooks','hooks.json'))).hooks;
  for(const h of hooks) {
    assert.equal(h.pluginId,name+'@'+market);
    assert(h.sourcePath.startsWith(env.CODEX_HOME+path.sep));
    assert.equal(h.command,expected.UserPromptSubmit[0].hooks[0].command);
    assert.equal(h.trustStatus,'untrusted');
    const [definition,content]=h.currentHash.split('/');
    assert(definition && content);
    fs.appendFileSync(path.join(env.CODEX_HOME,'config.toml'),'\n[hooks.state.'+JSON.stringify(h.key)+']\ntrusted_hash='+JSON.stringify(definition)+'\ntrusted_content_hash='+JSON.stringify(content)+'\n');
  }
  rpc=await start();
  const enabled=(await rpc('hooks/list',{cwds:[cwd]})).data[0].hooks;
  assert.equal(enabled.length,2);
  for(const h of enabled) assert.equal(h.trustStatus,'trusted');
  const {thread:{id:threadId}}=await rpc('thread/start',{modelProvider:'loopback',model:'gpt-6.3-astra',cwd,
    sandbox:'read-only',approvalPolicy:'on-request'});
  if(!production) bind(root,'codex',threadId,cwd);
  async function localTurn(text,compact=false) {
    const n=changes.filter(x=>x==='turn/completed').length;
    if(compact) await rpc('thread/compact/start',{threadId});
    else await rpc('turn/start',{threadId,input:[{type:'text',text}]});
    const before=Date.now();
    while(changes.filter(x=>x==='turn/completed').length===n) {
      assert(Date.now()-before<18000,'Turn timeout. Local requests '+requests.length);
      await pause(100);
    }
    await pause(250);
  }
  await localTurn('fixture seed');
  // Publish the brand new fixture's schema to the read-only immutable index.
  const index=new DatabaseSync(path.join(env.CODEX_HOME,'state_5.sqlite'));
  try { index.exec('PRAGMA wal_checkpoint(PASSIVE)'); } finally { index.close(); }
  const item=codexIndex(env.CODEX_HOME,exe).find(s=>s.id===threadId);
  assert(item);
  let lastCount=0;
  async function runStep(stage,queued=true){
    const text=stage==='outside'?'ordinary test':('【圆桌 · 插件实测｜'+(stage==='mode'?'议题讨论':'闲聊')+'】夜航 '+stage);
    const marker=production?'仅在圆桌核实':arm(root,'codex',stage,text);
    const plan=production && queued && participant.participantPlan(dir,item,'desk',
      ['mode','rejoin'].includes(stage)?'议题':'闲聊','自动接话');
    const finish=plan && participant.armParticipant(dir,{item,prompt:text,participant:plan});
    const count=requests.length;
    if(queued) {
      const pin=pinCodex(item);
      const answer=await queueCodex(item,pin,text,AbortSignal.timeout(18000),{exe,env},()=>{});
      assert.equal(codexReceipt(item,pin,text,true,undefined,{sealing:true}),answer);
    } else await localTurn(text);
    assert.equal(requests.length,count+1);
    const input=requests.at(-1);
    if(production) {
      if(finish) finish(true);
      const notes=input.filter(m=>JSON.stringify(m).includes('【圆桌参会 · '));
      assert(notes.every(m=>m.role==='developer'));
      const expected={first:1,again:1,mode:2,outside:2,rejoin:1};
      assert.equal(notes.length,expected[stage]);
      assert.equal(notes.filter(m=>JSON.stringify(m).includes(marker)).length,1);
      if(queued) assert.equal(plan.change,{first:'load',again:'reuse',mode:'delta',rejoin:'load'}[stage]);
      console.log(stage,'verified',plan?.change??'private');
      return;
    }
    const lines=input.filter(m=>JSON.stringify(m).includes(marker));
    const rules=input.filter(m=>JSON.stringify(m).includes('本次「插件实测」的夜航题')).length;
    const state=observe(root,'codex')[stage]?.action;
    console.log(stage,queued?'queue':'direct','state',state,'proof roles',lines.map(m=>m.role),'rule occurrences',rules);
    assert.equal(state,{first:'load',again:'reuse',mode:'delta',outside:'none',rejoin:'restore'}[stage]);
    const expected=testNote(state,marker,stage);
    if(expected) {
      assert.deepEqual(lines.map(m=>m.role),['developer']);
      assert(JSON.stringify(lines).includes(expected));
    }
    else assert.equal(lines.length,0);
    if(['again','mode','outside'].includes(stage)) assert.equal(rules,lastCount);
    else assert.equal(rules,1);
    lastCount=rules;
  }
  await runStep('first');
  await runStep('again');
  await runStep('mode');
  await runStep('outside',false);
  await localTurn(null,true);
  if(!production) console.log('compact',observe(root,'codex').compact);
  await runStep('rejoin');
  if(!production) assert.deepEqual(Object.keys(observe(root,'codex')).sort(),['again','compact','first','mode','outside','rejoin']);
  run(exe,['plugin','remove',name+'@'+market]);
  run(exe,['plugin','marketplace','remove',market]);
  await end();
  rpc=await start();
  assert.equal((await rpc('hooks/list',{cwds:[cwd]})).data[0].hooks.length,0);
  console.log('Fixture plugin removed, no hooks left');
} finally {
  await end();
  server.close();server.closeAllConnections();
  assert(path.dirname(root)===base && path.basename(root).startsWith('participant-'));
  fs.rmSync(root,{recursive:true,force:true,maxRetries:5});
}
