import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {requireEditRepo} from '../src/core/edit-git.mjs';
import {previewGitBatch,applyGitBatch,checkGitBatch} from '../src/core/batch-git.mjs';

function fixture(t,{history=false}={}) {
  const parent=path.resolve(import.meta.dirname,'../artifacts/tests');
  fs.mkdirSync(parent,{recursive:true});
  const dir=fs.mkdtempSync(path.join(parent,'batch-git-'));
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(dir)),fs.realpathSync.native(parent));
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});
  });
  const root=path.join(dir,'协作仓');
  fs.mkdirSync(root);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(dir,'no-config')});
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],
    {cwd:root,env,windowsHide:true,encoding:'utf8'}).trimEnd();
  const write=(name,content)=>fs.writeFileSync(path.join(root,name),content);
  const add=(name,content)=>{
    write(name,content);
    git('add','--',name);
    git('commit','-qm','保存 '+name,'--only','--',name);
    return git('rev-parse','HEAD');
  };
  git('init','-q','-b','main');
  git('config','user.name','临时测试席');
  git('config','user.email','test@example.invalid');
  git('config','commit.gpgsign','false');
  git('config','core.autocrlf','false');
  add('A','initial');
  if(history) {add('pre','one');add('pre','two');}
  const {branch,head,stamp}=requireEditRepo(root),id=randomUUID();
  const batch={id,baseBranch:branch,base:head,stamp,taskBranch:'refs/heads/codex/yt-task-'+id,
    reviewBranch:'refs/heads/codex/yt-review-'+id,message:'完成双席任务'};
  const preview=action=>JSON.parse(JSON.stringify(previewGitBatch(root,batch,action)));
  const apply=(action,s=preview(action))=>Object.assign(batch,applyGitBatch(root,batch,action,s));
  const check=(action,s)=>checkGitBatch(root,batch,action,s);
  return {root,dir,git,write,add,batch,preview,apply,check};
}

test('共享任务分支保留过程提交，生成一笔候选，审查合并后才清理两条临时分支',t=>{
  const {root,batch:b,git,add,preview,apply,check}=fixture(t);
  const index=path.join(root,'.git','index'),before=fs.readFileSync(index);
  const start=preview('start');
  assert.equal(check('start',start).applied,false);
  apply('start',start);
  assert.equal(check('start',start).applied,true);
  assert.deepEqual(fs.readFileSync(index),before);
  assert.equal(git('symbolic-ref','HEAD'),b.taskBranch);
  const first=add('A','save'),second=add('测试.bin',Buffer.of(0,1,2)),last=add('A','final');
  const finalIndex=fs.readFileSync(index);
  const finish=preview('finish');
  assert.equal(check('finish',finish).applied,false);
  assert.deepEqual(finish.files,['A','测试.bin']);
  assert.deepEqual(finish.stats,[{file:'A',added:'1',deleted:'1'},{file:'测试.bin',added:'-',deleted:'-'}]);
  assert.deepEqual(finish.commits,[{id:first,files:['A']},{id:second,files:['测试.bin']},{id:last,files:['A']}]);
  apply('finish',finish);
  assert.deepEqual(check('finish',finish),{applied:true,candidate:b.candidate,tip:last});
  assert.deepEqual(fs.readFileSync(index),finalIndex);
  assert.equal(git('symbolic-ref','HEAD'),b.taskBranch);
  assert.equal(git('rev-parse','HEAD'),last);
  assert.equal(git('rev-parse',b.baseBranch),b.base);
  assert.equal(git('log','--format=%P','-1',b.candidate),b.base);
  assert.equal(git('log','--format=%B','-1',b.candidate),b.message);
  assert.equal(git('rev-parse',b.candidate+'^{tree}'),git('rev-parse',last+'^{tree}'));
  assert.throws(()=>preview('cleanup'),/原分支/);
  git('switch','-q','main');
  assert.throws(()=>preview('cleanup'),/尚未包含/);
  git('merge','--ff-only','-q',b.reviewBranch);
  const cleanup=preview('cleanup');
  assert.equal(cleanup.deleteReview,true);
  assert.equal(check('cleanup',cleanup).applied,false);
  apply('cleanup',cleanup);
  assert.equal(check('cleanup',cleanup).applied,true);
  assert.equal(git('branch','--list',b.taskBranch.slice(11)),'');
  assert.equal(git('branch','--list',b.reviewBranch.slice(11)),'');
  assert.equal(git('rev-parse','HEAD'),b.candidate);
  assert.equal(git('rev-list','--count',b.base+'..main'),'1');
});

for(const operation of ['bisect','rebase']) test('清理不删除其他工作树正在 '+operation+' 的候选分支，旧预览也失效',t=>{
  const {dir,batch:b,git,add,preview,apply}=fixture(t,{history:true});
  apply('start');
  add('A','test');
  apply('finish');
  apply('merge');
  const old=preview('cleanup'),linked=path.join(dir,'other-worktree');
  const other=(...args)=>git('-C',linked,...args);
  git('worktree','add','-q','-b','alternate',linked,b.base);
  fs.writeFileSync(path.join(linked,'A'),'conflict');
  other('commit','--only','-qm','alternate','--','A');
  other('switch','-q',b.reviewBranch.slice(11));
  if(operation==='bisect') {
    other('bisect','start','HEAD',git('rev-list','--max-parents=0','HEAD'));
  } else {
    assert.throws(()=>other('rebase','alternate'));
    assert.equal(other('diff','--name-only','--diff-filter=U'),'A');
  }
  assert.equal(other('branch','--show-current'),'');
  assert.throws(()=>preview('cleanup'),/工作树/);
  assert.throws(()=>apply('cleanup',old),e=>e.noGitWrite && e.message.includes('工作树'));
  assert.equal(git('rev-parse',b.reviewBranch),b.candidate);
  assert.equal(git('rev-parse',b.taskBranch),b.tip);
  other(operation,operation==='bisect'?'reset':'--abort');
  other('switch','-q','--detach','HEAD');
  assert.equal(preview('cleanup').deleteReview,true);
});

test('清理前复核候选工作树和分支指向，拒绝陈旧预览，事务失败保留两条分支',t=>{
  const {root,dir,batch:b,git,write,add,preview,apply,check}=fixture(t);
  apply('start');
  add('A','ready');
  apply('finish');
  apply('merge');
  const cleanup=preview('cleanup');
  const occupied=path.join(dir,'review-worktree');
  git('worktree','add','-q',occupied,b.reviewBranch.slice(11));
  assert.throws(()=>apply('cleanup',cleanup),e=>e.noGitWrite && e.message.includes('工作树'));
  git('worktree','remove',occupied);
  git('update-ref',b.reviewBranch,b.base,b.candidate);
  assert.throws(()=>apply('cleanup',cleanup),e=>e.noGitWrite && e.message.includes('变化'));
  assert.equal(git('rev-parse',b.taskBranch),b.tip);
  git('update-ref',b.reviewBranch,b.candidate,b.base);
  const lock='.git/'+b.reviewBranch+'.lock';
  write(lock,'occupied');
  try {
    assert.throws(()=>apply('cleanup',cleanup),/分支操作未获确认/);
    assert.equal(check('cleanup',cleanup).applied,false);
    assert.equal(git('rev-parse',b.taskBranch),b.tip);
    assert.equal(git('rev-parse',b.reviewBranch),b.candidate);
  } finally {fs.unlinkSync(path.join(root,lock));}
  add('B','new main commit');
  assert.throws(()=>apply('cleanup',cleanup),e=>e.noGitWrite && e.message.includes('重新预览'));
  const latest=preview('cleanup');
  assert.equal(latest.deleteReview,true);
  apply('cleanup',latest);
  assert.equal(git('branch','--list','codex/yt-*'),'');
  assert.equal(git('rev-parse','HEAD^'),b.candidate);
});

test('清理恢复区分旧版单删和新版双删，单边丢失不能算完成或回退',t=>{
  const {batch:b,git,add,preview,apply,check}=fixture(t);
  apply('start');
  add('A','ready');
  apply('finish');
  apply('merge');
  const next=preview('cleanup'),legacy={...next};
  delete legacy.deleteReview;
  assert.equal(check('cleanup',legacy).applied,false);
  git('update-ref','-d',b.taskBranch,b.tip);
  assert.equal(check('cleanup',legacy).applied,true);
  assert.throws(()=>check('cleanup',next),/无法确认/);
  git('update-ref','-d',b.reviewBranch,b.candidate);
  assert.throws(()=>check('cleanup',legacy),/无法确认/);
  assert.equal(check('cleanup',next).applied,true);
  git('update-ref',b.taskBranch,b.tip);
  assert.throws(()=>check('cleanup',next),/无法确认/);
  assert.equal(git('rev-parse',b.taskBranch),b.tip);
  assert.equal(git('branch','--list',b.reviewBranch.slice(11)),'');
});

test('合并预览拒绝主线被其他工作树检出、候选被替换和过程分支有新提交',t=>{
  const {batch:b,git,dir,add,preview,apply,check}=fixture(t);
  apply('start');
  add('A','candidate version');
  apply('finish');
  const plan=preview('merge');
  assert.deepEqual(check('merge',plan),{applied:false});
  const elsewhere=path.join(dir,'other');
  git('worktree','add','-q',elsewhere,'main');
  assert.throws(()=>apply('merge',plan),e=>e.noGitWrite && e.message.includes('工作树'));
  git('worktree','remove',elsewhere);
  git('update-ref',b.reviewBranch,b.base,b.candidate);
  assert.throws(()=>apply('merge',plan),e=>e.noGitWrite);
  git('update-ref',b.reviewBranch,b.candidate,b.base);
  add('A','private edit');
  assert.throws(()=>apply('merge',plan),e=>e.noGitWrite);
  assert.equal(git('rev-parse','main'),b.base);
});

test('合并也支持已切回原分支，保护被忽略的本机同名文件',t=>{
  const {root,batch:b,git,write,add,preview,apply,check}=fixture(t);
  apply('start');
  add('new.txt','from the batch');
  apply('finish');
  git('switch','-q','main');
  write('.git/info/exclude','new.txt\n');
  write('new.txt','local ignored');
  assert.throws(()=>preview('merge'),/无法安全更新/);
  assert.equal(fs.readFileSync(path.join(root,'new.txt'),'utf8'),'local ignored');
  fs.unlinkSync(path.join(root,'new.txt'));
  const plan=preview('merge');
  apply('merge',plan);
  assert.equal(check('merge',plan).applied,true);
  assert.equal(git('symbolic-ref','HEAD'),b.baseBranch);
  assert.equal(git('rev-parse','HEAD'),b.candidate);
  assert.equal(fs.readFileSync(path.join(root,'new.txt'),'utf8'),'from the batch');
  assert.equal(git('status','--porcelain'),'');
});

for(const remove of [false,true]) test('合并前重新核实等长且保留时间的本机改动，禁止'+(remove?'删除':'覆盖'),t=>{
  const {root,git,write,add,apply,preview}=fixture(t);
  // Mimic a synchronizer preserving the old timestamp on a same-size edit.
  git('config','core.trustctime','false');
  git('config','core.checkStat','minimal');
  apply('start');
  if(remove) {
    git('rm','-q','--','A');
    git('commit','-qm','remove A');
  } else add('A','replacement');
  apply('finish');
  git('switch','-q','main');
  const file=path.join(root,'A'),time=new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(file,time,time);
  git('update-index','--refresh');
  const plan=preview('merge'),refs=git('show-ref','--head');
  write('A','private');
  fs.utimesSync(file,time,time);
  assert.equal(git('status','--porcelain'),'');
  const index=fs.readFileSync(path.join(root,'.git','index'));
  assert.throws(()=>apply('merge',plan),e=>e.noGitWrite && /工作区文件/.test(e.message));
  assert.throws(()=>preview('merge'),/工作区文件/);
  assert.equal(fs.readFileSync(file,'utf8'),'private');
  assert.equal(git('show-ref','--head'),refs);
  assert.deepEqual(fs.readFileSync(path.join(root,'.git','index')),index);
});

test('分支核对拒绝未跟踪、暂存、工作树改动、跳过标记、合并中和已脱离的 HEAD',t=>{
  const {git,root,batch:b,write,preview,apply}=fixture(t);
  const start=preview('start');
  const blocked=()=>assert.throws(()=>apply('start',start),e=>e.noGitWrite===true);
  write('.git/BISECT_START','main\n');
  assert.throws(()=>preview('start'),/二分/);
  fs.unlinkSync(path.join(root,'.git','BISECT_START'));
  write('新文件','not tracked');
  blocked();
  git('add','--','新文件');
  blocked();
  git('commit','-qm','external');
  blocked();
  assert.equal(git('symbolic-ref','HEAD'),'refs/heads/main');
  assert.equal(git('branch','--list',b.taskBranch.slice(11)),'');
  write('A','not staged');
  blocked();
  git('update-index','--assume-unchanged','--','A');
  assert.throws(()=>preview('start'),/跳过检查/);
  git('update-index','--no-assume-unchanged','--','A');
  write('A','initial');
  git('switch','--detach','-q');
  assert.throws(()=>preview('start'),/检出/);
  write('.git/MERGE_HEAD',b.base+'\n');
  assert.throws(()=>preview('start'),/合并/);
  assert.equal(fs.readFileSync(path.join(root,'A'),'utf8'),'initial');
});

test('任务分支不可覆盖、拒绝错误关联，空批次只允许切回后撤销',t=>{
  const {batch:b,root,git,preview,apply,check}=fixture(t);
  assert.throws(()=>previewGitBatch(root,{...b,taskBranch:b.baseBranch},'start'),/无效/);
  git('symbolic-ref',b.taskBranch,'refs/heads/missing');
  assert.throws(()=>preview('start'),/不存在/);
  git('symbolic-ref','--delete',b.taskBranch);
  git('branch',b.reviewBranch.slice(11));
  assert.throws(()=>preview('start'),/已存在/);
  git('branch','-d',b.reviewBranch.slice(11));
  apply('start');
  assert.throws(()=>preview('cancel'),/切回/);
  assert.throws(()=>preview('finish'),/没有净改动/);
  git('switch','-q','main');
  const cancel=preview('cancel');
  assert.deepEqual(check('cancel',cancel),{applied:false});
  apply('cancel',cancel);
  assert.deepEqual(check('cancel',cancel),{applied:true});
  assert.equal(git('branch','--list',b.taskBranch.slice(11)),'');
});

test('目标分支独立前进时仍以开工基线生成候选，签名要求和旧预览会阻止写入',t=>{
  const {batch:b,git,dir,add,preview,apply,check}=fixture(t);
  apply('start');
  add('B','b');
  git('switch','-q','main');
  const target=add('C','c');
  assert.throws(()=>preview('cancel'),/已有提交/);
  git('switch','-q',b.taskBranch.slice(11));
  git('config','commit.gpgsign','true');
  assert.throws(()=>preview('finish'),/签名/);
  git('config','commit.gpgsign','false');
  const v1=preview('finish');
  add('A','a');
  assert.throws(()=>apply('finish',v1),e=>e.noGitWrite && e.message.includes('重新预览'));
  assert.equal(git('branch','--list',b.reviewBranch.slice(11)),'');
  const v2=preview('finish');
  assert.equal(v2.target,target);
  apply('finish',v2);
  git('switch','-q','main');
  assert.equal(check('finish',v2).applied,true);
  assert.equal(git('rev-parse',b.candidate+'^'),b.base);
  assert.equal(git('rev-parse','main'),target);
  assert.equal(git('diff','--name-only',b.base,b.candidate),'A\nB');
  git('merge','--no-ff','-qm','经审查合并',b.reviewBranch);
  assert.equal(check('finish',v2).applied,true);
  const cleanup=preview('cleanup');
  git('worktree','add','-q',path.join(dir,'another-worktree'),b.taskBranch.slice(11));
  assert.throws(()=>apply('cleanup',cleanup),e=>e.noGitWrite && e.message.includes('工作树'));
  assert.equal(git('rev-parse',b.taskBranch),b.tip);
});

test('合并历史和被替换的分支引用不可用来生成或冒认候选',t=>{
  const {batch:b,git,add,preview,apply,check}=fixture(t);
  apply('start');
  add('A','a');
  const p=preview('finish');
  git('branch',b.reviewBranch.slice(11),'main');
  assert.throws(()=>check('finish',p),/无法确认/);
  assert.throws(()=>apply('finish',p),e=>e.noGitWrite && e.message.includes('已存在'));
  git('branch','-d',b.reviewBranch.slice(11));
  git('switch','-q','-c','other','main');
  add('B','b');
  git('switch','-q',b.taskBranch.slice(11));
  git('merge','-qm','merge','other');
  assert.throws(()=>preview('finish'),/分叉|合并/);
});
