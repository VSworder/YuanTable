// Opt-in end-to-end CLI check. Only the fake endpoint and disposable homes are used.
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { runClaude, findClaude } from '../src/core/chat-engine.mjs';
import { Core } from '../src/core/core.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const exe = findClaude();
assert(exe, 'claude.exe is required');
const requests = [];
const held=Promise.withResolvers(), disconnected=Promise.withResolvers();
const server = createServer(async (req, res) => {
  console.log('loopback',req.method,req.url.split('?')[0]);
  if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
    res.writeHead(404).end();
    return;
  }
  let data = '';
  for await (const buf of req) data += buf;
  const body = JSON.parse(data);
  requests.push(body);
  if (JSON.stringify(body.messages).includes('模拟等待取消')) {
    res.on('close',()=>disconnected.resolve());
    held.resolve();
    return;
  }
  const message = { id:'msg_loopback', type:'message', role:'assistant', model:body.model,
    content:[], stop_reason:null, stop_sequence:null, usage:{input_tokens:20,output_tokens:0} };
  const answer = '本机回执 ' + requests.length;
  if (!body.stream) {
    res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({
      ...message, content:[{type:'text',text:answer}], stop_reason:'end_turn' }));
    return;
  }
  res.writeHead(200, {'content-type':'text/event-stream'});
  function emit(type, values) {
    res.write('event: '+type+'\ndata: '+JSON.stringify({ type, ...values })+'\n\n');
  }
  emit('message_start',{message});
  emit('content_block_start',{index:0,content_block:{type:'text',text:''}});
  emit('content_block_delta',{index:0,delta:{type:'text_delta',text:answer}});
  emit('content_block_stop',{index:0});
  emit('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:4}});
  emit('message_stop',{});
  res.end();
});
const root = resolve('artifacts/tests');
mkdirSync(root, {recursive:true});
const cwd = mkdtempSync(join(root,'cc-'));
try {
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const env = { ANTHROPIC_BASE_URL:'http://127.0.0.1:' + server.address().port,
    ANTHROPIC_API_KEY:'test-only', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
    DISABLE_AUTOUPDATER:'1', NO_PROXY:'127.0.0.1', CLAUDE_CODE_MAX_RETRIES:'0' };
  for (const key of ['PATH','PATHEXT','SystemRoot','SystemDrive','ComSpec','WINDIR','ProgramFiles'])
    if (process.env[key]) env[key]=process.env[key];
  for (const key of ['TEMP','TMP','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','CLAUDE_CONFIG_DIR']) {
    env[key]=join(cwd,key);
    mkdirSync(env[key]);
  }
  const session = randomUUID();
  const input = { member:{name:'设计',tags:'交互',persona:'简洁',model:'claude-sonnet-4-6',effort:'medium'},
    session,cwd,room:'测试',people:[],history:[],message:{text:'第一条中文消息'} };
  async function send(params) {
    const result = await runClaude({...input,...params},AbortSignal.timeout(20000),exe,env);
    assert.equal(result.text, '本机回执 ' + requests.length);
    assert.equal(requests.at(-1).tools?.length ?? 0, 0);
    assert.equal(requests.at(-1).model, input.member.model);
    console.log('CC OK', requests.length, result.actual);
  }
  await send({});
  await send({ resume:true,message:{text:'继续讨论'} });
  assert.match(JSON.stringify(requests.at(-1).messages), /第一条中文消息/);
  await send({ source:session,session:randomUUID(),message:{text:'仅供临时邀请'} });
  assert.match(JSON.stringify(requests.at(-1).messages), /继续讨论/);
  await send({ resume:true,message:{text:'回到原会话'} });
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages),/仅供临时邀请/);
  assert.equal(requests.length,4);

  // Route two members through the production coordinator, including real CLI session files.
  const core=new Core(join(cwd,'coordinator'),()=>{},(params,signal)=>runClaude(params,signal,exe,env));
  try {
    const cmd=(op,params={})=>core.command({op:'chat.'+op,...params});
    const member={engine:'cc',model:input.member.model,effort:'medium'};
    const a=cmd('person',{...member,name:'甲',persona:'负责设计'});
    const b=cmd('person',{...member,name:'乙',persona:'负责代码'});
    const {room}=cmd('room',{name:'测试桌'});
    for(const p of [a,b]) cmd('invite',{room,member:p.member,approved:true});
    async function talk(room,text,count) {
      const body={room,text,requestId:randomUUID()};
      const approval=cmd('preview',body).token;
      cmd('send',{...body,approval});
      const deadline=Date.now()+30000;
      for (;;) {
        const view=cmd('snapshot',{room});
        if (view.topic.reason) {
          assert.equal(view.topic.replies,count,JSON.stringify(view.turns));
          return view;
        }
        assert.ok(Date.now()<deadline,'Timed out');
        await delay(50);
      }
    }
    await talk(a.room,'独立私聊',1);
    await talk(room,'@全体 项目群聊',2);
    const group=requests.slice(5,7).map(b=>JSON.stringify(b.messages));
    assert.equal(group.length,2);
    assert.ok(group.every(body=>body.includes('项目群聊') && !body.includes('独立私聊')));
    assert.equal(group.filter(body=>body.includes('负责设计')).length,1);
    assert.equal(group.filter(body=>body.includes('负责代码')).length,1);
    await talk(room,'@甲 继续聊',1);
    assert.match(JSON.stringify(requests.at(-1).messages),/项目群聊/);
    const guest=cmd('guest',{...member,room,name:'来宾',source:session,cwd,approved:true});
    const state=await talk(room,'@来宾 本桌临时邀请',1);
    assert.equal(state.members.find(p=>p.id===guest.member).state,'paused');
    const received=JSON.stringify(requests.at(-1).messages);
    assert.ok(received.includes('第一条中文消息') && received.includes('本桌临时邀请'));
    assert.doesNotMatch(received,/项目群聊|独立私聊/);
    assert.equal(requests.length,9);
    assert.ok(requests.every(r=>!r.tools?.length));
    const invalid={...input,session:randomUUID(),resume:true};
    await assert.rejects(runClaude(invalid,AbortSignal.timeout(15000),exe,env),/Claude Code/);
    assert.equal(requests.length,9,'Unknown session must not fall back to a fresh prompt');
    const stopBody={room:b.room,text:'模拟等待取消',requestId:randomUUID()};
    const approval=cmd('preview',stopBody).token;
    const run=cmd('send',{...stopBody,approval});
    async function withDeadline(promise) {
      let timer;
      try {
        await Promise.race([promise,new Promise((_,reject)=>{
          timer=setTimeout(()=>reject(new Error('Cancellation timeout')),15000);
        })]);
      } finally { clearTimeout(timer); }
    }
    await withDeadline(held.promise);
    cmd('stop',{room:b.room,topic:run.topic});
    await withDeadline(disconnected.promise);
    const stopped=cmd('snapshot',{room:b.room});
    assert.equal(stopped.members[0].state,'uncertain');
    assert.equal(stopped.posts.length,1);
    assert.equal(requests.length,10);
    console.log('Core + CC OK: private, parallel, resume, guest, invalid session, interrupt');
  } finally { core.close(); }
} finally {
  server.close();
  server.closeAllConnections();
  rmSync(cwd,{recursive:true,maxRetries:5,retryDelay:200});
}
