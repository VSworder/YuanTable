import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID,createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as step } from 'node:timers/promises';
import { Rounds } from '../src/core/rounds.mjs';
import { identity } from '../src/core/session-wire.mjs';
import { manageRequest,prepareRequest,receiveRequest,reserveRequestTarget } from '../src/core/round-requests.mjs';
import { writerRoot } from '../src/core/round-executions.mjs';
import { EditLedger } from '../src/core/edit-ledger.mjs';
import { RoundBatches } from '../src/core/round-batches.mjs';

// Keep the fixture independent of either desktop app and of live workspaces.
function desk(t,{separate=false,user=false,limit=6,close}={}) {
  const root=path.resolve('artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'delivery-'));
  t.after(()=>{close?.();fs.rmSync(dir,{recursive:true,maxRetries:4});});
  const own=path.join(dir,'代码'),maker=separate?path.join(dir,'设计'):own;
  fs.mkdirSync(own);
  if(separate) fs.mkdirSync(maker);
  const seats=[own,maker,own].map((cwd,i)=>({harness:i===1?'agy':'codex',id:randomUUID(),source:'fixture',cwd}));
  const [a,b,c]=seats.map(identity);
  let table={peer:randomUUID(),seats,posts:[
    {author:a,text:'请提供一张界面草图。'},
    {author:a,text:'不可引用',private:true},
    {author:b,text:'已撤回',withdrawn:true}
  ]};
  const request={from:user?'user':a,to:b,source:user?null:1,scope:'只共享一张已确认的图片',
    goal:'界面草图',acceptance:'说明验证过程',limit};
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const edits=new EditLedger(db,()=>{}),batches=new RoundBatches(db),unresolved=new Map();
  const cmd=(op,more={})=>manageRequest(table,{op:'round.request.'+op,requestId:'R-001',...more},
    file=>edits.checkCopy(file,table.peer,unresolved,batches));
  const prepare=(kind,id='R-001')=>prepareRequest(table,{kind,requestId:id});
  const reply=(text,author=b,kind='dispatch',id='R-001')=>receiveRequest(table,{kind,requestId:id},author,text);
  cmd('create',request);
  return {
    own,maker,dir,a,b,c,request,cmd,prepare,reply,db,unresolved,
    get table(){return table;},
    get r(){return table.requests[0];},
    get v(){return table.requests[0].versions.at(-1);},
    get selected(){return {version:this.v.version,sha256:this.v.sha256};},
    restart(){table=JSON.parse(JSON.stringify(table));},
    write(content='设计第一稿',name='草图 1.png'){fs.writeFileSync(path.join(maker,name),content);}
  };
}

test('用户请求只接受执行席提交，文件确认绑定版本与摘要，不代用户验收',t=>{
  const d=desk(t,{user:true});
  d.write();
  const dispatch=d.prepare('dispatch');
  assert.equal(dispatch.key,d.b);
  assert.match(dispatch.text,/submit R-001 v1/);
  assert.deepEqual(d.prepare('dispatch'),dispatch);
  assert.equal(d.r.used,0);
  const submit='已验证\nsubmit R-001 v1 草图 1.png | 分辨率正确';
  assert.throws(()=>d.reply(submit,d.c),/席位/);
  assert.equal(d.r.versions.length,0);
  assert.match(d.reply(submit),/等待用户验收/);
  assert.equal(d.v.sha256,createHash('sha256').update('设计第一稿').digest('hex'));
  assert.equal(d.v.bytes,Buffer.byteLength('设计第一稿'));
  assert.equal(d.r.status,'submitted');
  assert.throws(()=>d.reply(submit),/待派发/);
  assert.throws(()=>d.prepare('return'),/不可回传/);
  assert.throws(()=>d.cmd('accept',{...d.selected,version:2}),/版本/);
  assert.throws(()=>d.cmd('accept',{...d.selected,sha256:'错误'}),/版本/);
  d.cmd('accept',d.selected);
  assert.equal(d.r.status,'accepted');
  assert.throws(()=>d.cmd('cancel'),/结束/);
});

test('同工作区从派发、提交、回传到两版验收，重排/重启保持席位，不重复投递',t=>{
  const d=desk(t);
  d.write();
  d.r.used++;
  d.reply('submit R-001 v1 草图 1.png | 预览正确');
  const v1=d.selected;
  assert.equal(d.r.status,'submitted');
  assert.equal(d.v.deliveredPath,d.v.path);
  assert.throws(()=>d.cmd('accept',d.selected),/尚未送达/);
  d.table.seats.reverse();d.restart();
  const first=d.prepare('return');
  assert.equal(first.key,d.a);
  assert(first.text.includes('草图 1.png') && first.text.includes(d.v.sha256));
  assert(!first.text.includes(d.own));
  assert.throws(()=>d.reply('已收到',d.c,'return'),/席位/);
  d.r.used++;
  d.reply('希望降低亮度',d.a,'return');
  assert.equal(d.r.status,'delivered');
  assert.throws(()=>d.prepare('return'),/不可回传/);
  d.cmd('revise',{version:1,feedback:'降低亮度'});
  d.restart();
  assert.equal(d.r.used,2);
  assert.equal(d.r.status,'open');
  assert.match(d.prepare('dispatch').text,/降低亮度[\s\S]+submit R-001 v2/);
  assert.match(d.reply('submit R-001 v1 草图 1.png | 误用旧编号'),/未登记/);
  d.write('调整完毕','二版.png');
  d.reply('submit R-001 v2 二版.png | 亮度已调整');
  assert.equal(d.v.previous,1);
  assert.notEqual(d.v.sha256,v1.sha256);
  assert.equal(d.r.versions[0].sha256,v1.sha256);
  d.reply('收到',d.a,'return');
  assert.throws(()=>d.cmd('accept',v1),/版本/);
  d.restart();
  d.cmd('accept',d.selected);
  assert.equal(d.r.status,'accepted');
  assert.equal(d.r.versions.length,2);
});

test('跨工作区未确认不复制，目标不存在才独占写入，回传只出现目标相对路径',t=>{
  const d=desk(t,{separate:true});
  const image=Buffer.alloc(310000,123);
  d.write(image);
  d.reply('submit R-001 v1 草图 1.png | 校验通过');
  const share={...d.selected,path:'验收.png',confirmed:true};
  const destination=path.join(d.own,share.path);
  assert.throws(()=>d.prepare('return'),/确认复制/);
  assert.throws(()=>d.cmd('share',{...share,confirmed:false}),/确认/);
  assert.throws(()=>d.cmd('share',{...share,sha256:'旧摘要'}),/确认/);
  assert.throws(()=>d.cmd('share',{...share,path:'../越界.png'}),/目录跳转/);
  assert.equal(fs.existsSync(destination),false);
  fs.writeFileSync(path.join(d.own,'已有.png'),'手工文件');
  assert.throws(()=>d.cmd('share',{...share,path:'已有.png'}),/存在|EEXIST/);
  assert.equal(fs.readFileSync(path.join(d.own,'已有.png'),'utf8'),'手工文件');
  d.write('内容已替换');
  assert.throws(()=>d.cmd('share',share),/变化/);
  assert.equal(fs.existsSync(destination),false);
  d.write(image);
  d.cmd('share',share);
  assert.deepEqual(fs.readFileSync(destination),image);
  assert.equal(d.r.status,'submitted');
  assert.throws(()=>d.cmd('share',share),/无需复制|已有共享/);
  d.restart();
  const {key,text}=d.prepare('return');
  assert.equal(key,d.a);
  assert(text.includes('验收.png') && !text.includes('草图 1.png') && !text.includes(d.maker));
  fs.writeFileSync(destination,'新版本');
  assert.throws(()=>d.prepare('return'),/变化/);
  fs.writeFileSync(destination,image);
  d.reply('收到',d.a,'return');
  fs.writeFileSync(destination,'再替换');
  assert.throws(()=>d.cmd('accept',d.selected),/变化/);
  assert.equal(d.r.status,'delivered');
});

test('跨桌复制不占用未交接的新文件，不写入有待核对任务或其他桌 Git 批次的目标',t=>{
  const d=desk(t,{separate:true});
  const {db,unresolved}=d;
  d.write();
  d.reply('submit R-001 v1 草图 1.png | 校验通过');
  const request={op:'round.request.share',requestId:d.r.id,...d.selected,path:'接收.png',confirmed:true};
  assert.throws(()=>manageRequest(d.table,request),/无法核对共享位置/);
  const share=()=>d.cmd('share',request);
  const dest=path.join(d.own,request.path),writer=writerRoot({cwd:d.own});
  const foreign={peer:'other',root:writer.root};
  db.prepare('INSERT INTO edit_groups VALUES(?,?,0,?)').run('g','other',
    JSON.stringify({...foreign,task:'t',files:['接收.PNG']}));
  assert.throws(share,/编辑权/);
  db.exec('UPDATE edit_groups SET done=1');
  unresolved.set('x',{ticket:{work:{kind:'task'},route:'queue',writer}});
  assert.throws(share,/待核对回执/);
  unresolved.clear();
  db.prepare('INSERT INTO git_batches VALUES(?,?,?,?)').run('b','other','active',
    JSON.stringify({...foreign,state:'active'}));
  assert.throws(share,/其他圆桌的 Git 批次/);
  assert.equal(fs.existsSync(dest),false);
  assert.equal(d.v.deliveredPath,undefined);
  db.exec("UPDATE git_batches SET state='archived'");
  share();
  assert.equal(fs.readFileSync(dest,'utf8'),'设计第一稿');
});

test('同一会话目录下指定不同目标，提交、显式复制和回传都绑定本次交付版本',t=>{
  const d=desk(t);
  const root=path.join(d.dir,'项目仓库'),file='result.txt';
  fs.mkdirSync(root);
  d.write('文档区同名文件',file);
  const request={kind:'dispatch',requestId:d.r.id,delivery:writerRoot({cwd:d.maker})};
  reserveRequestTarget(d.table,request,writerRoot({cwd:root}));
  d.restart();
  const work=JSON.parse(JSON.stringify(request));
  const reply=()=>receiveRequest(d.table,work,d.b,'submit R-001 v1 result.txt | 已核对');
  assert.match(reply(),/未登记/);
  assert(!d.v);
  fs.writeFileSync(path.join(root,file),'仓库内交付物');
  assert.match(reply(),/确认共享/);
  assert.equal(d.v.deliveredPath,undefined);
  assert.equal(d.v.root,fs.realpathSync.native(root));
  assert.equal(d.v.sha256,createHash('sha256').update('仓库内交付物').digest('hex'));
  const options={...d.selected,path:'verified.txt',confirmed:true};
  assert.throws(()=>d.prepare('return'),/确认复制/);
  assert.throws(()=>d.cmd('share',{...options,path:file}),/已存在/);
  assert.equal(fs.readFileSync(path.join(d.own,file),'utf8'),'文档区同名文件');
  d.restart();
  d.cmd('share',options);
  assert.equal(fs.readFileSync(path.join(d.own,options.path),'utf8'),'仓库内交付物');
  const {text}=d.prepare('return');
  assert(text.includes(options.path) && !text.includes(root) && !text.includes(file));
  d.reply('收到',d.a,'return');
  d.cmd('accept',d.selected);
  assert.equal(d.r.status,'accepted');
});

test('执行席目录不同但交付根就是收件工作区，使用原文件，返修可另选目标',t=>{
  const d=desk(t,{separate:true});
  const work={kind:'dispatch',requestId:d.r.id};
  fs.writeFileSync(path.join(d.own,'v.txt'),'v1');
  d.write('v2','v.txt');
  reserveRequestTarget(d.table,work,writerRoot({cwd:d.own}));
  receiveRequest(d.table,work,d.b,'submit R-001 v1 v.txt | 已验证');
  assert.equal(d.v.deliveredPath,'v.txt');
  assert.equal(d.v.stamp,d.r.fromRoot);
  assert.match(d.prepare('return').text,/v\.txt/);
  d.reply('请返修',d.a,'return');
  d.cmd('revise',{version:1,feedback:'增加说明'});
  d.restart();
  const first=structuredClone(d.v);
  reserveRequestTarget(d.table,work);
  receiveRequest(d.table,work,d.b,'submit R-001 v2 v.txt | 已验证');
  assert.deepEqual(d.r.versions[0],first);
  assert.equal(d.v.stamp,d.r.toRoot);
  assert.equal(d.v.deliveredPath,undefined);
  assert.equal(d.v.sha256,createHash('sha256').update('v2').digest('hex'));
});

test('目标目录或会话目录被替换时不认领同名同内容的文件，用户验收不回退原目录',t=>{
  const d=desk(t,{user:true});
  const target=path.join(d.dir,'仓库'),file='artifact';
  fs.mkdirSync(target);
  d.write('相同内容',file);
  fs.writeFileSync(path.join(target,file),'相同内容');
  const work={kind:'dispatch',requestId:d.r.id};
  const writer=writerRoot({cwd:target});
  assert.throws(()=>reserveRequestTarget(d.table,work,{root:target,stamp:'旧目录'}),/工作区/);
  reserveRequestTarget(d.table,work,writer);
  const submit=()=>receiveRequest(d.table,work,d.b,'submit R-001 v1 artifact | 通过');
  const replace=folder=>{
    const copy=folder+'-原目录';
    fs.renameSync(folder,copy);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder,file),'相同内容');
    return ()=>{fs.renameSync(folder,folder+'-替代目录');fs.renameSync(copy,folder);};
  };
  for(const folder of [d.maker,target]) {
    const restore=replace(folder);
    assert.match(submit(),/未登记/);
    assert.equal(d.v,undefined);
    restore();
  }
  assert.match(submit(),/等待用户验收/);
  d.restart();
  const saved=d.v.stamp;
  delete d.v.stamp;
  assert.throws(()=>d.cmd('accept',d.selected),/目录绑定不完整/);
  d.v.stamp=saved;
  fs.writeFileSync(path.join(target,file),'被修改');
  assert.throws(()=>d.cmd('accept',d.selected),/变化/);
  fs.writeFileSync(path.join(target,file),'相同内容');
  d.cmd('accept',d.selected);
  assert.equal(d.r.status,'accepted');
});

test('旧版记录没有单独交付根时继续核验原工作区',t=>{
  const d=desk(t,{user:true});
  d.write();
  d.reply('submit R-001 v1 草图 1.png | 通过');
  delete d.v.root;
  delete d.v.stamp;
  d.restart();
  d.cmd('accept',d.selected);
  assert.equal(d.r.status,'accepted');
});

test('拒绝绝对路径、设备、数据流、软链接与硬链接，文件失效保留原回复可重试',t=>{
  const d=desk(t);
  const outside=path.join(d.dir,'外部');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside,'x'),'outside');
  const junction=path.join(d.maker,'link'),hard=path.join(d.maker,'hard');
  try {
    fs.symlinkSync(outside,junction,process.platform==='win32'?'junction':'dir');
    fs.linkSync(path.join(outside,'x'),hard);
  } catch(e) {
    if(!['EPERM','EACCES'].includes(e.code)) throw e;
    t.diagnostic('环境禁止创建测试链接，使用模拟链接属性。实际联接需在允许创建链接的环境复测。');
    const real=fs.lstatSync;
    t.mock.method(fs,'lstatSync',(file,options)=>{
      if(file===junction) return {isDirectory:()=>false,isSymbolicLink:()=>true};
      if(file===hard) return {isFile:()=>true,nlink:2n};
      return real(file,options);
    });
  }
  for(const file of ['../外部/x','link/x','hard','..\\外部\\x','a/../x',path.join(outside,'x'),
    'Z:lib','z:/lib','/lib','a//b','x:stream','\\\\server\\share\\x','prn.txt','NUL','x.','不存在.png']) {
    const note=d.reply('submit R-001 v1 '+file+' | 均应拒绝');
    assert.match(note,/未登记/,file);
    if(file==='hard'||file==='link/x') assert.match(note,/链接/);
    assert.equal(d.r.versions.length,0);
    assert.equal(d.r.status,'open');
  }
  d.write();
  d.reply('submit R-001 v1 草图 1.png | 完成');
  d.prepare('return');
  fs.unlinkSync(path.join(d.maker,d.v.path));
  assert.throws(()=>d.prepare('return'));
  assert.equal(d.r.status,'submitted');
});

test('请求来源绑定本桌公开原话，不能冒名、串单、用私信或撤回内容伪造请求',t=>{
  const d=desk(t);
  for(const changed of [{source:0},{source:2},{source:3,from:d.b,to:d.c},{from:d.c},{to:d.a},{limit:0}])
    assert.throws(()=>d.cmd('create',{...d.request,...changed}));
  assert.equal(d.table.requests.length,1);
  d.cmd('create',{...d.request,goal:'草图二'});
  assert.equal(d.table.requests[1].id,'R-002');
  d.write();
  assert.throws(()=>d.prepare('dispatch','R-009'),/本桌/);
  assert.match(d.reply('submit R-002 v1 草图 1.png | 错单'),/未登记/);
  assert.match(d.reply('submit R-001 v1 草图 1.png | 这是引用\n不是实际交付'),/未登记/);
  assert(d.table.requests.every(r=>r.versions.length===0));
  d.table.peer=randomUUID();
  assert.throws(()=>d.prepare('dispatch'),/本桌/);
});

test('通知回传期间文件变化仍记录消息送达，明确警示版本不符且不能验收或自动重发',t=>{
  const d=desk(t);
  d.write();
  d.reply('submit R-001 v1 草图 1.png | 已验证');
  d.prepare('return');
  d.write('回传期间换版');
  assert.match(d.reply('收到路径',d.a,'return'),/已送达.*文件核对未通过/);
  d.restart();
  assert.equal(d.r.status,'delivered');
  assert.throws(()=>d.cmd('accept',d.selected),/变化/);
  assert.throws(()=>d.prepare('return'),/不可回传/);
});

test('澄清、阻塞、拒绝后由用户决定是否修订，不为重试、恢复或换版重置预算',t=>{
  const d=desk(t,{limit:3});
  for(const [status,verb] of [['clarify','clarify'],['blocked','blocked'],['declined','decline']]) {
    d.prepare('dispatch');
    d.r.used++;
    d.reply('回报\n'+verb+' R-001 需要确认');
    assert.equal(d.r.status,status);
    assert.throws(()=>d.prepare('dispatch'),/待派发/);
    d.restart();
    if(d.r.used<d.r.limit) d.cmd('revise',{feedback:'已确认'});
  }
  assert.throws(()=>d.cmd('revise',{feedback:'已确认'}),/用完/);
  d.table.pending={};
  assert.throws(()=>d.cmd('cancel'),/核对/);
  d.table.pending=null;
  d.cmd('cancel');
  assert.throws(()=>d.prepare('dispatch'));
  d.cmd('create',{...d.request,limit:1});
  d.table.requests[1].used=1;
  assert.throws(()=>d.prepare('dispatch','R-002'),/用完/);
});

function roundDesk(t) {
  let db,round,peer,receipt;
  const close=()=>{round?.close();db?.close();};
  const d=desk(t,{close}),items=d.table.seats;
  const calls=[];
  const wire={
    connected:true,list:()=>({items,errors:[]}),blocked:()=>false,close(){},checkQueue(){},
    pin:item=>identity(item)===d.a?{writer:true}:{},
    send:(job,signal,progress,deliver)=>new Promise((ok,fail)=>{
      signal.addEventListener('abort',()=>fail(signal.reason),{once:true});
      calls.push({...job,finish(text){deliver(text);ok();}});
    }),
    recover:async(job,signal,deliver)=>{
      assert.equal(job.messageId,calls.at(-1).messageId);
      deliver(receipt);
    }
  };
  const cmd=(op,args={})=>{
    const result=round.command({op:'round.'+op,peer,...args});
    if(op==='copy') peer=result.peer;
    return result;
  };
  const restart=()=>{
    close();
    db=new DatabaseSync(path.join(d.dir,'desk.sqlite'));
    round=new Rounds(db,d.dir,()=>{},wire);
    cmd('list');
    if(peer) cmd('open');
    else peer=cmd('create',{title:'交付联调',seats:items.map(identity)}).peer;
  };
  const send=(review,options={})=>cmd('send',{token:review.token,acceptQueue:true,acceptWork:true,...options});
  const preview=kind=>cmd('preview',{work:{kind,requestId:'R-001'}});
  const current=()=>cmd('work').requests[0];
  const recover=async text=>{receipt=text;cmd('recover');await step();};
  restart();
  return {d,calls,cmd,restart,send,preview,current,recover};
}

test('两执行器联调，重启后核对迟到交付，回传确认时重验版本与权限，不向第三席补发',async t=>{
  const {d,calls,cmd,restart,send,preview,current,recover}=roundDesk(t);
  send(cmd('preview',{order:[d.a],text:'需求评审'}));
  calls[0].finish('我要一张界面草图。');await step();
  const requestId='R-001';
  cmd('request.create',{...d.request,source:2,limit:2});
  assert.throws(()=>preview('dispatch'),/执行模式/);
  cmd('mode',{mode:'execute'});
  const first=preview('dispatch');
  assert.deepEqual(first.targets.map(x=>x.key),[d.b]);
  assert.throws(()=>send(first,{acceptWork:false}),/确认/);
  assert.equal(current().used,0);
  assert.equal(calls.length,1);
  send(preview('dispatch'));
  assert.equal(calls.length,2);
  assert.match(calls[1].prompt,/submit R-001 v1/);
  assert.doesNotMatch(calls[1].prompt,/需求评审/);
  d.write();
  restart();
  assert(cmd('status').pending);
  assert.equal(current().used,1);
  assert.throws(()=>preview('dispatch'),/核对/);
  await recover('定向报告\nsubmit R-001 v1 草图 1.png | 已按要求验证');
  assert.equal(current().status,'submitted');
  assert.equal(current().used,1);
  assert.equal(calls.length,2);
  assert.throws(()=>cmd('recover'),/没有待核对/);
  assert.throws(()=>preview('dispatch'),/待派发/);
  const stale=preview('return');
  assert.deepEqual(stale.targets.map(x=>x.key),[d.a]);
  d.write('被覆盖');
  assert.throws(()=>send(stale),/变化/);
  d.write();
  assert.throws(()=>send(preview('return'),{acceptQueue:false}),/队列/);
  assert.equal(current().used,1);
  assert.equal(calls.length,2);
  send(preview('return'));
  assert.match(calls[2].prompt,/草图 1\.png/);
  assert.doesNotMatch(calls[2].prompt,/定向报告/);
  calls[2].finish('确认收到，待用户决定。');await step();
  assert.equal(current().status,'delivered');
  assert.equal(current().used,2);
  assert.equal(cmd('work').reports.length,2);
  restart();
  cmd('request.accept',{requestId,version:1,sha256:current().versions[0].sha256});
  assert.equal(current().status,'accepted');
  cmd('mode',{mode:'topic'});
  assert.throws(()=>cmd('preview',{order:[d.c],text:'引用',quotes:[4]}),/定向|公开/);
  assert.throws(()=>cmd('decide',{text:'定向回报',sources:[4]}),/公开/);
  const review=cmd('preview',{order:[d.c],text:'后续评审'});
  assert.deepEqual(review.targets[0].materials.map(x=>x.number),[1,2,7]);
  assert.doesNotMatch(JSON.stringify(cmd('minutes')),/R-001|定向报告|草图 1/);
  assert.equal(calls.length,3);
});

test('已核实的错误提交仍然保存完整回报，重启不自动发起第二次，未投递的副本没有工单',async t=>{
  const {d,calls,cmd,restart,send,preview,current}=roundDesk(t);
  cmd('mode',{mode:'execute'});
  cmd('request.create',{...d.request,source:null,from:'user',limit:1});
  send(preview('dispatch'));
  const raw='我提供的是别的请求\nsubmit R-999 v1 草图 1.png | 文件无效';
  calls[0].finish(raw);await step();
  restart();
  assert.equal(cmd('status').pending,false);
  assert.equal(cmd('work').reports[0].reply,raw);
  assert.equal(current().status,'open');
  assert.equal(current().versions.length,0);
  assert.match(current().note,/未登记/);
  assert.throws(()=>preview('dispatch'),/用完/);
  assert.equal(calls.length,1);
  cmd('copy',{title:'另一个项目'});
  assert.equal(current(),undefined);
});
