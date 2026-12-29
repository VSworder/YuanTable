import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { Core } from '../src/core/core.mjs';

function isolated(t) {
  const root = resolve('artifacts/tests');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(root + '/tables-');
  const cleanups = [];
  t.after(async () => {
    for (const f of cleanups.reverse()) await f();
    rmSync(dir, { recursive: true, maxRetries: 5, retryDelay: 100 });
  });
  return { dir, cleanups };
}

function job(options = {}) {
  return { op:'submit', requestId: randomUUID(), meetingId:'A', sessionId:'01',
    text:'核对中文与换行\n第二行 🫧', durationMs:120, ...options };
}

async function until(fn, timeout = 4500) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = await fn();
    if (result) return result;
    if (Date.now() >= deadline) assert.fail('等待条件超时');
    await delay(15);
  }
}

function local(t) {
  const {dir,cleanups} = isolated(t);
  const events = [];
  const core = new Core(dir, e => events.push(e));
  cleanups.push(() => core.close());
  const cmd = data => core.command(data);
  const submit = args => cmd(job(args)).run;
  const inspect = r => cmd({op:'inspect',runId:r.runId});
  const state = (r,s) => until(() => inspect(r).run.state === s);
  return {dir,cmd,submit,inspect,state,events};
}

test('independent executions overlap, a shared session queues across meetings in FIFO order', async t => {
  const {submit,inspect,state,events} = local(t);
  const a = submit({durationMs:300});
  const b = submit({meetingId:'B', sessionId:'02', durationMs:300});
  const c = submit({meetingId:'B'});
  const d = submit();
  assert.equal(inspect(a).run.state, 'running');
  assert.equal(inspect(b).run.state, 'running');
  assert.match(c.reason, /甲桌.*第 1 位/);
  assert.match(d.reason, /第 2 位/);
  assert.equal(inspect(c).evidence, null);
  await state(d,'completed');
  const when = (r,type) => events.find(e=>e.runId===r.runId && e.type===type).cursor;
  assert.ok(when(b,'running') < when(a,'completed'));
  assert.ok(when(a,'completed') < when(c,'running'));
  assert.ok(when(c,'completed') < when(d,'running'));
  for (const r of [a,b,c,d]) assert.equal(inspect(r).evidence.attempts,1);
});

test('retries are idempotent, conflicts are rejected, text search handles short Chinese terms', async t => {
  const {cmd,inspect,state} = local(t);
  const input = job();
  const {run} = cmd(input);
  assert.equal(cmd(input).run.runId, run.runId);
  for (const change of [{text:'x'},{meetingId:'B'},{sessionId:'02'},{scenario:'failure'}]) {
    assert.throws(() => cmd({...input,...change}), { code:'CONFLICT' });
  }
  await state(run, 'completed');
  assert.equal(cmd(input).duplicate, true);
  assert.equal(inspect(run).evidence.attempts,1);
  assert.equal(inspect(run).run.received,1);
  for (const query of ['换行','核对中','第二行']) {
    assert.equal(cmd({op:'search',query}).length,2);
  }
  assert.equal(cmd({op:'search',query:'" OR *'}).length,0);
});

for (const scenario of ['gap','disconnect']) {
  test('source recovery and cursor replay: ' + scenario, async t => {
    const {cmd,submit,inspect,state,events} = local(t);
    const r = submit({scenario});
    const cursor = events[0].cursor;
    await state(r,'completed');
    const view = cmd({op:'snapshot'});
    const tail = cmd({op:'replay',after:cursor});
    assert.deepEqual(tail.map(e=>e.seq),events.slice(1).map(e=>e.seq));
    assert.equal(tail.at(-1).cursor,view.cursor);
    assert.equal(cmd({op:'replay',after:view.cursor}).length,0);
    assert.deepEqual(events.map(e=>e.seq),events.map((_,i)=>i+1));
    assert.ok(tail.some(e=>e.type==='gap'));
    for (const type of ['activity','text.delta','completed']) {
      assert.equal(tail.filter(e=>e.type===type).length,1);
    }
    assert.equal(inspect(r).evidence.delivered,scenario==='gap'?4:2);
    assert.equal(view.calls,1);
    assert.equal(inspect(r).run.received,1);
  });
}

test('a cancellation retains exclusivity until confirmation, late output cannot overwrite result', async t => {
  const {cmd,submit,inspect,state,events} = local(t);
  const r=submit({durationMs:2000});
  const next=submit({meetingId:'B',durationMs:300});
  const drop=submit();
  cmd({op:'cancel',runId:drop.runId});
  const cancel={op:'cancel',runId:r.runId};
  assert.equal(cmd(cancel).state,'cancel_requested');
  cmd(cancel);
  assert.equal(inspect(next).evidence,null);
  await state(next,'completed');
  assert.equal(inspect(drop).evidence,null);
  assert.equal(inspect(r).run.state,'cancelled');
  assert.ok(inspect(r).evidence.packets.at(-1).detail.includes('迟到'));
  assert.equal(events.filter(e=>e.runId===r.runId).at(-1).type,'cancelled');
  assert.equal(inspect(r).run.received,1);
});

test('a real failure releases the session, preserves error and does not retry',async t=>{
  const {submit,inspect,state}=local(t);
  const r=submit({scenario:'failure'});
  const next=submit();
  await state(next,'completed');
  assert.equal(inspect(r).run.state,'failed');
  assert.match(inspect(r).run.result,/失败/);
  assert.equal(inspect(r).evidence.attempts,1);
});

function decision(r, choice='approve', via='desktop') {
  return {op:'decide',runId:r.runId,meetingId:r.meetingId,approvalId:r.approval.id,via,choice};
}

test('approval is scoped, single-use and expires, a second table proceeds independently',async t=>{
  const {cmd,submit,state,inspect}=local(t);
  const r=submit({scenario:'approval'});
  const other=submit({meetingId:'B',sessionId:'02'});
  await state(other,'completed');
  assert.equal(inspect(r).evidence,null);
  for (const change of [{approvalId:'wrong'},{meetingId:'B'},{runId:other.runId}]) {
    assert.throws(()=>cmd({...decision(r),...change}),{code:'MISMATCH'});
  }
  assert.equal(cmd(decision(r,'approve','phone')).duplicate,false);
  const second=cmd(decision(r,'reject'));
  assert.equal(second.duplicate,true);
  assert.equal(second.run.approval.via,'phone');
  await state(r,'completed');
  assert.equal(inspect(r).evidence.attempts,1);
  const reject=submit({scenario:'approval'});
  cmd(decision(reject,'reject'));
  assert.equal(cmd(decision(reject)).run.state,'cancelled');
  assert.equal(inspect(reject).evidence,null);
  const expire=submit({scenario:'approval',ttlMs:100});
  await delay(140);
  assert.throws(()=>cmd(decision(expire)),{code:'EXPIRED'});
  assert.equal(inspect(expire).evidence,null);
});

test('a second core cannot acquire the same database',t=>{
  const {dir,submit}=local(t);
  assert.throws(()=>new Core(dir),/占用/);
  assert.equal(submit().state,'running');
});

test('manual verification recovers a missing receipt and releases the next task once',async t=>{
  const {cmd,submit,inspect,state}=local(t);
  const r=submit({scenario:'lost_receipt'});
  const other=submit({meetingId:'B'});
  await state(r,'uncertain');
  assert.equal(inspect(other).evidence,null);
  const verify={op:'verify',runId:r.runId};
  assert.equal(cmd(verify).state,'completed');
  assert.throws(()=>cmd(verify),{code:'STATE'});
  await state(other,'completed');
  assert.equal(inspect(r).run.received,1);
  assert.equal(cmd({op:'snapshot'}).calls,2);
});

test('replay is paged, idle meetings retain their outcome beyond the recent event window',t=>{
  const {cmd,submit}=local(t);
  const first=submit({scenario:'approval'});
  cmd(decision(first,'reject'));
  for (let i=0;i<52;i++) {
    const r=submit({scenario:'approval',meetingId:'B'});
    cmd(decision(r,'reject'));
  }
  const s=cmd({op:'snapshot'});
  assert.equal(s.calls,0);
  assert.equal(s.runs.find(r=>r.meetingId==='A').runId,first.runId);
  assert.equal(s.events.length,60);
  const page=cmd({op:'replay',after:0});
  const rest=cmd({op:'replay',after:page.at(-1).cursor});
  assert.equal(page.length,100);
  assert.deepEqual([...page,...rest].map(e=>e.cursor), Array.from({length:106},(_,i)=>i+1));
});

test('input validation rejects unrecognized payloads and overflow without executing them',t=>{
  const {cmd,submit}=local(t);
  for (const change of [{text:'   '},{text:'a'.repeat(501)},{scenario:'invalid'},
    {durationMs:-1},{sessionId:'02 '},{engine:'other'},{text:'a\0b'}]) {
    assert.throws(()=>submit(change),{code:'INVALID'});
  }
  const input=job({scenario:'approval'});
  cmd(input);
  for(let i=0;i<31;i++) submit({scenario:'approval'});
  assert.equal(cmd(input).duplicate,true);
  assert.throws(()=>submit(),{code:'QUEUE_FULL'});
  assert.equal(cmd({op:'snapshot'}).calls,0);
});

function launch({dir,cleanups}) {
  const child=spawn(process.execPath,['src/core/main.mjs',dir],{windowsHide:true,stdio:'pipe'});
  let err='';
  const lines=[];
  const done=once(child,'exit');
  child.stderr.on('data',chunk=>{err+=chunk;});
  createInterface({input:child.stdout}).on('line',line=>lines.push(JSON.parse(line)));
  cleanups.push(async()=>{if(child.exitCode===null) child.kill(); await done;});
  function send(data) {
    child.stdin.write(JSON.stringify({v:1,...data})+'\n');
  }
  async function reply(id) {
    return until(()=>{
      if(child.exitCode!==null) assert.fail('核心提前退出 '+err);
      return lines.find(r=>r.type==='reply'&&r.id===id);
    });
  }
  async function rpc(data) {
    const id=randomUUID();
    send({...data,id});
    const ans=await reply(id);
    assert.ok(ans.ok,ans.error);
    return ans.data;
  }
  async function stop(crash=false) {
    if(crash) child.kill(); else child.stdin.end();
    const [code]=await done;
    if(!crash) assert.equal(code,0,err);
  }
  return {lines,send,reply,rpc,stop,stdin:child.stdin,hello:()=>rpc({op:'hello'})};
}

test('only plan editing accepts a larger frame, including a partial header',async t=>{
  const p=launch(isolated(t));
  await p.hello();
  const padding='列'.repeat(15000);
  for(const op of ['round.coop.save','round.coop.merge','round.coop.preview']) {
    const data=JSON.stringify({op,spec:{padding},id:op,v:1});
    p.stdin.write(data.slice(0,7));
    await delay(5);
    p.stdin.write(data.slice(7)+'\n');
    const answer=await p.reply(op);
    assert.equal(answer.ok,false); // No active desk
    assert.notEqual(answer.code,'TOO_LARGE');
  }
  p.stdin.write('{"op":"round.coop.save","op":"snapshot","v":1,"id":"duplicate","padding":"'+padding+'"}\n');
  assert.equal((await p.reply('duplicate')).code,'TOO_LARGE');
  p.send({op:'round.coop.approve',padding,id:'still small'});
  p.send({op:'round.coop.save',padding:'a'.repeat(1024*1024),id:'over'});
  await p.rpc({op:'snapshot'});
  assert.deepEqual(p.lines.filter(r=>r.id===null).map(r=>r.code),['TOO_LARGE','TOO_LARGE']);
  await p.stop();
});

test('framing rejects bad input and keeps UTF-8 split across writes, reply precedes live events',async t=>{
  const p=launch(isolated(t));
  p.send({op:'snapshot',id:'before'});
  assert.equal((await p.reply('before')).code,'HANDSHAKE');
  p.send({op:'hello',v:2,id:'future'});
  assert.equal((await p.reply('future')).code,'VERSION');
  p.stdin.write('not json\n'+'x'.repeat(40000)+'\n');
  assert.equal((await p.hello()).version,1);
  assert.deepEqual(p.lines.filter(r=>r.id===null).map(r=>r.code),['BAD_JSON','TOO_LARGE']);
  const input=job();
  const bytes=Buffer.from(JSON.stringify({v:1,...input,id:'test'})+'\r\n');
  const index=bytes.indexOf('核')+1;
  p.stdin.write(bytes.subarray(0,index));
  await delay(20);
  p.stdin.write(bytes.subarray(index));
  const answer=await p.reply('test');
  assert.equal(answer.data.run.text,input.text);
  await until(()=>p.lines.some(r=>r.event?.type==='completed'));
  assert.ok(p.lines.indexOf(answer)<p.lines.findIndex(r=>r.type==='event'));
  await p.stop();
});

test('kill after acceptance: no replay of side effects, a held session blocks only its own queue',async t=>{
  const ctx=isolated(t);
  const a=launch(ctx);
  await a.hello();
  const input=job({durationMs:60000});
  const {run}=await a.rpc(input);
  const queued=(await a.rpc(job())).run;
  await until(()=>a.lines.some(m=>m.event?.type==='activity'));
  await a.stop(true);
  const b=launch(ctx);
  await b.hello();
  assert.equal((await b.rpc(input)).run.state,'uncertain');
  assert.equal((await b.rpc({op:'inspect',runId:queued.runId})).evidence,null);
  await b.rpc(job({meetingId:'B',sessionId:'02'}));
  await until(()=>b.lines.some(m=>m.event?.type==='completed'));
  const verified=await b.rpc({op:'verify',runId:run.runId});
  assert.equal(verified.state,'failed');
  await until(()=>b.lines.some(m=>m.event?.runId===queued.runId && m.event.type==='completed'));
  assert.equal((await b.rpc({op:'snapshot'})).calls,3);
  await b.stop();
});

test('a durable receipt missing from the core is recovered once, two competing decisions survive restart',async t=>{
  const ctx=isolated(t);
  const a=launch(ctx);
  await a.hello();
  const input=job({scenario:'lost_receipt'});
  const lost=(await a.rpc(input)).run;
  const waiting=(await a.rpc(job({scenario:'approval',sessionId:'02'}))).run;
  a.send({...decision(waiting,'approve','phone'),id:'phone'});
  a.send({...decision(waiting,'reject'),id:'desktop'});
  assert.equal((await a.reply('phone')).data.duplicate,false);
  assert.equal((await a.reply('desktop')).data.duplicate,true);
  await until(()=>a.lines.some(m=>m.event?.type==='uncertain') && a.lines.some(m=>m.event?.type==='completed'));
  await a.stop(true);
  const b=launch(ctx);
  await b.hello();
  const recovered=await b.rpc(input);
  assert.equal(recovered.run.state,'completed');
  assert.equal(recovered.run.received,1);
  assert.equal((await b.rpc(decision(waiting,'reject'))).run.approval.choice,'approve');
  assert.equal((await b.rpc({op:'inspect',runId:lost.runId})).evidence.attempts,1);
  assert.equal((await b.rpc({op:'snapshot'})).calls,2);
  await b.stop();
});
