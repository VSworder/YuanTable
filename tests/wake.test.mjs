import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {boardRows} from '../src/core/work-board.mjs';
import {wakeRows} from '../src/core/round-wake.mjs';
import {identity} from '../src/core/session-wire.mjs';
import {seatLock} from '../src/core/round-executions.mjs';

const preview=(cmd,row,work={},options={})=>cmd('preview',{editMode:row.mode,targetRepo:row.root,
  work:{kind:'task',wakeId:row.id,to:row.to,goal:row.goal,scope:row.scope,acceptance:row.acceptance,...work},...options});

// Uses the isolated Git checkout, two simulated engines and the real edit
// hook/CLI pipe from edit-work.test.mjs.
export function wakeTests(fixture) {
  test('【唤醒】请求离席成员，逐席核对后再接续，交付给已收尾的请求方，重开后只恢复对应依赖',async t=>{
    const {cmd,start,root,cwd,seats,calls,send,restart,write}=fixture(t,{separate:true});
    const a=await start(0,'strict',root);await a.bind();
    const b=await start(1,'strict',root);await b.bind();
    b.done('不公开的答复');await tick();
    const available=await a.cli('status');
    assert.deepEqual(available.available.map(s=>s.number),[2]);
    assert(!JSON.stringify(available).includes('不公开的答复'));
    assert(!JSON.stringify(available).includes(root));
    const {id}=await a.cli('request','2','请给出接口签名');
    await assert.rejects(a.cli('request','2','又要一份'),/重复/);
    const [row]=cmd('status').wakes;
    assert.equal(row.id,id+'/request');
    assert.equal(row.to,seats[1]);
    assert.equal(row.mode,'strict');
    assert.equal(row.root,root);
    assert.match(row.goal,/请给出接口签名/);
    assert.throws(()=>preview(cmd,row,{to:seats[0]}),/变化/);
    assert.throws(()=>preview(cmd,row,{goal:'替换材料'}),/变化/);
    assert.throws(()=>preview(cmd,row,{}, {editMode:'normal'}),/原协作策略/);
    assert.throws(()=>preview(cmd,row,{}, {targetRepo:cwd}),/原协作策略/);
    const draft=preview(cmd,row);
    assert.equal(draft.calls,1);
    assert.throws(()=>cmd('send',{token:draft.token}),/确认/);
    assert.equal(calls.length,2);
    a.done();await tick();
    assert.deepEqual(restart().wakes,[row]);
    send(preview(cmd,row,{scope:'仅允许登记仓库内 A 的相对路径和验证说明'}));
    await tick();
    assert.equal(calls.length,3);
    assert.equal(cmd('status').wakes.length,0);
    const response=calls[2];
    assert(!response.job.prompt.includes(b.token) && !response.job.prompt.includes('不公开的答复'));
    await response.bind();
    await assert.rejects(b.cli('status'));
    assert.equal((await response.cli('status')).dependencies[0].id,id);
    await assert.rejects(response.cli('submit',id,'../A','越界'));
    await response.cli('submit',id,'A','原文件');
    assert.throws(()=>preview(cmd,row),/变化/);
    const [delivery]=cmd('status').wakes;
    assert.equal(delivery.id,id+'/delivery');
    assert.equal(delivery.to,seats[0]);
    response.done();await tick();
    assert.deepEqual(restart().wakes,[delivery]);
    const stale=preview(cmd,delivery);
    write('A','已变更');
    assert.throws(()=>send(stale),/文件已变化/);
    assert.equal(calls.length,3);
    write('A','base');
    send(preview(cmd,delivery));await tick();
    const receiver=calls[3];await receiver.bind();
    const [d]=(await receiver.cli('status')).dependencies;
    assert.equal(d.id,id);
    assert.equal(d.file,'A');
    assert.equal(d.state,'submitted');
    assert((await receiver.cli('inspect','A')).versions[0].verified);
    await receiver.cli('resolve',id);
    receiver.done();await tick();
    assert.deepEqual(restart().wakes,[]);
    assert.throws(()=>preview(cmd,delivery),/变化/);
    assert.equal(calls.length,4);
    assert(!JSON.stringify(cmd('minutes')).includes('接口签名'));
  });

  test('【唤醒】活跃成员仅收钩子提示，未核实旧回执时不能交付，核实后可向已结束的请求方交付',async t=>{
    const {cmd,start,calls}=fixture(t);
    const a=await start(0);await a.bind();
    const b=await start(1);await b.bind();
    const {id}=await a.cli('request','2','阶段成果');
    assert.deepEqual(cmd('status').wakes,[]);
    assert.match(JSON.stringify(await b.guard('',{hookEventName:'PreInvocation',invocationNum:2})),/公示/);
    cmd('stop',{messageId:a.job.messageId});await tick();
    await assert.rejects(b.cli('submit',id,'A','等待核对'),/已核实/);
    assert.deepEqual(cmd('status').wakes,[]);
    cmd('recover',{messageId:a.job.messageId});await tick();
    await b.cli('submit',id,'A','核对后提供');
    assert.equal(cmd('status').wakes[0].id,id+'/delivery');
    b.done();await tick();
    assert.equal(calls.length,2);
  });

  test('【唤醒】收件前撤销、分支变更、同席新任务均拦截旧唤醒',async t=>{
    const {cmd,start,calls,send,git}=fixture(t);
    const a=await start(0);await a.bind();
    const b=await start(1);await b.bind();
    b.done();await tick();
    const {id}=await a.cli('request','2','首条');
    const old=preview(cmd,cmd('status').wakes[0]);
    await a.cli('resolve',id);
    assert.throws(()=>send(old),/变化/);
    await a.cli('request','2','第二条');
    const [row]=cmd('status').wakes;
    git('checkout','-q','-b','other');
    assert.throws(()=>preview(cmd,row),/分支/);
    git('checkout','-q','main');
    const next=await start(1);await next.bind();
    assert.deepEqual(cmd('status').wakes,[]);
    assert.deepEqual((await next.cli('status')).dependencies,[]);
    next.done();await tick();
    assert.throws(()=>preview(cmd,row),/变化/);
    assert.equal(calls.length,3);
    a.done();await tick();
  });

  test('【唤醒】同席有两条未处理请求时逐项核对，一次接续只认领一条',async t=>{
    const {cmd,start,send,calls,restart}=fixture(t);
    const a=await start(0);await a.bind();
    const b=await start(1);await b.bind();
    const first=await a.cli('request','2','第一条');
    const second=await a.cli('request','2','第二条');
    a.done();b.done();await tick();
    const [one,two]=cmd('status').wakes;
    assert.equal(one.id,first.id+'/request');
    assert.equal(two.id,second.id+'/request');
    send(preview(cmd,one));await tick();
    const responder=calls[2];await responder.bind();
    assert.deepEqual(cmd('status').wakes,[]);
    assert.deepEqual((await responder.cli('status')).dependencies.map(d=>d.id),[first.id]);
    await assert.rejects(responder.cli('submit',second.id,'B','未被唤醒的请求'));
    responder.done();await tick();
    assert.deepEqual(restart().wakes,[two]);
    send(preview(cmd,two));await tick();
    const other=calls[3];await other.bind();
    assert.deepEqual((await other.cli('status')).dependencies.map(d=>d.id),[second.id]);
    other.done();await tick();
    assert.deepEqual(cmd('status').wakes,[]);
    assert.equal(calls.length,4);
  });

  test('【唤醒】第三席看不到依赖细节，跨桌占用、来源不符和待核对状态不提供唤醒',()=>{
    const seats=[1,2,3].map(i=>({id:'s'+i,harness:'codex',source:'test',cwd:'example'}));
    const table={peer:'local',seats,boardBindings:{},posts:[],names:{},executions:[],
      dependencies:[{from:1,to:2,state:'open',id:'D-1-1',text:'仅双方可见'}]};
    const running=new Map();
    for(const [i,item] of seats.entries()) {
      const messageId='job'+i,to=identity(item),inputNumber=i+1;
      table.names[to]='seat'+i;
      table.posts.push({author:'user',to,messageId,private:true,work:{kind:'task'}});
      table.boardBindings[inputNumber]={peer:table.peer,messageId,to,mode:'strict',stamp:'folder',
        root:'example',repo:{stamp:'git',branch:'branch'}};
      const ticket={item,inputNumber,messageId,writer:{stamp:'folder'},editMode:'strict'};
      table.executions.push(ticket);
      running.set(messageId,{pending:ticket,seat:seatLock(item),hooks:{active:true,edit:{bound:true}}});
    }
    const view=JSON.stringify(boardRows(table,running,[],3,'folder'));
    assert(!view.includes('仅双方可见') && !view.includes('D-1-1'));
    running.delete('job1');
    assert.deepEqual(wakeRows(table,running),[]);
    table.executions.splice(1,1);
    assert.deepEqual(wakeRows(table,running),[]);
    table.posts.push({private:true,author:identity(seats[1]),replyTo:2});
    assert.equal(wakeRows(table,running).length,1);
    const other=new Map([[seatLock(seats[1]),{peer:'other'}]]);
    assert.deepEqual(wakeRows(table,running,other),[]);
    table.boardBindings[2].peer='other';
    assert.deepEqual(wakeRows(table,running),[]);
  });
}
