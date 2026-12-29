import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';

const file='文 件.txt';
const content=(title,body)=>[title,'one','two','three','four','five','six','seven',body,''].join('\n');

export function divergedTests(fixture) {
  async function fork(t,{conflict=false,extra=false}={}) {
    const setup=fixture(t);
    const {cmd,root,git,write,start}=setup;
    git('config','user.name','Batch Test');
    git('config','user.email','batch@example.invalid');
    git('config','commit.gpgsign','false');
    write(file,content('original-title','original-body'));
    git('commit','--only','-qm','shared base','--',file);
    const apply=({token})=>cmd('batchApply',{token,confirmed:true}).batch;
    const {id:batchId}=apply(cmd('batchPreview',{action:'start',root}));
    const view=(action='merge')=>cmd('batchPreview',{action,batchId,message:'双线审查'});
    const trial=({token})=>cmd('batchTrial',{token,confirmed:true});
    const seat=await start(0,'strict');
    await seat.bind();
    const paths=extra?[file,'A','other']:[file];
    await seat.cli('edit',...paths);
    write(file,content('original-title','candidate-body'));
    if(extra) {
      write('A','shared value');
      fs.unlinkSync(path.join(root,'other'));
    }
    await seat.cli('commit',...paths);
    git('commit','--only','-qm','seat edit','--',...paths);
    await seat.cli('release',...paths);
    seat.done();
    await tick();
    const review=apply(view('finish'));
    git('switch','-q','main');
    write(file,content('main-title',conflict?'different-body':'original-body'));
    write('B','main-only\n');
    if(extra) write('A','shared value');
    git('commit','--only','-qm','independent edit','--',file,'B',...(extra?['A']:[]));
    const target=git('rev-parse','HEAD');
    git('switch','-q',review.taskBranch.slice(11));
    const snapshot=()=>({
      refs:git('show-ref','--head'),branch:git('symbolic-ref','HEAD'),
      log:git('reflog','--format=%H %gs'),index:git('ls-files','--stage','-z'),
      status:git('status','--porcelain'),text:fs.readFileSync(path.join(root,file),'utf8')
    });
    return {...setup,apply,view,trial,review,target,snapshot};
  }

  test('Git 分叉 · 审查两边后试合，同文件不同位置的改动合为主线的一笔，另确认清理',async t=>{
    const {root,git,review,target,view,trial,apply,snapshot,restart,cmd}=await fork(t);
    const before=snapshot();
    const first=view();
    assert.equal(first.action,'merge');
    assert.equal(first.stage,'trial');
    assert.ok(first.token);
    assert.match(first.details,/\+main-title/);
    assert.match(first.details,/\+candidate-body/);
    assert.deepEqual(snapshot(),before);
    const final=trial(first);
    assert.equal(final.action,'merge');
    assert.equal(final.stage,'confirm');
    assert.ok(final.token && final.token!==first.token);
    assert.match(final.details,/\+candidate-body/);
    assert.match(final.details,/双方都改过 · Git 自动合成　文 件\.txt/);
    assert.match(final.details,/仅主线改动 · 主线已保留　B/);
    assert.match(final.details,/【双方都改过 · Git 自动合成】\ndiff --git a\/文 件.txt/);
    assert.deepEqual(snapshot(),before);
    assert.equal(apply(final).state,'merged');
    const result=git('rev-parse','HEAD');
    assert.equal(git('symbolic-ref','HEAD'),review.baseBranch);
    assert.equal(git('log','-1','--format=%P',result),target);
    assert.equal(git('rev-list','--count',target+'..main'),'1');
    assert.notEqual(result,review.candidate);
    assert.equal(git('rev-parse',review.reviewBranch),review.candidate);
    assert.equal(git('rev-parse',review.taskBranch),review.tip);
    assert.equal(git('show','HEAD:B'),'main-only');
    assert.equal(fs.readFileSync(path.join(root,file),'utf8'),content('main-title','candidate-body'));
    assert.equal(git('status','--porcelain'),'');
    assert.throws(()=>apply(final));
    restart();
    assert.equal(cmd('batchList')[0].state,'merged');
    const cleanup=view('cleanup');
    assert.equal(cleanup.deleteReview,false);
    assert.match(cleanup.details,/未包含原候选提交.*保留候选分支/);
    assert.equal(git('rev-parse',review.taskBranch),review.tip);
    assert.equal(apply(cleanup).state,'closed');
    assert.equal(git('branch','--list',review.taskBranch.slice(11)),'');
    assert.equal(git('rev-parse',review.reviewBranch),review.candidate);
    assert.equal(git('rev-parse','main'),result);
    assert.match(cmd('batchList')[0].instruction,/候选分支和交接记录保留/);
  });

  test('Git 分叉 · 双方改成相同内容、单边删除和主线保留均列入文件来源',async t=>{
    const {view,trial}=await fork(t,{extra:true});
    const result=trial(view());
    assert.equal(result.stage,'confirm');
    assert.match(result.details,/双方改成相同内容 · 主线已保留　A/);
    assert.match(result.details,/仅本批改动 · 采用本批版本　other/);
    assert.match(result.details,/仅主线改动 · 主线已保留　B/);
    assert.match(result.details,/deleted file mode/);
  });

  test('Git 分叉 · 主线已完整包含候选改动时不生成空提交',async t=>{
    const {git,review,view,trial,write,root}=await fork(t);
    git('switch','-q','main');
    write(file,content('original-title','candidate-body'));
    fs.unlinkSync(path.join(root,'other'));
    git('commit','--only','-qm','partially integrated','--',file,'other');
    git('switch','-q',review.taskBranch.slice(11));
    // All candidate changes are already present. No empty commit is allowed.
    assert.throws(()=>trial(view()),/已包含本批净改动/);
  });

  test('Git 分叉 · 同行冲突列出文件，不签发合并凭证，不移动分支或改动索引和工作区',async t=>{
    const {cmd,view,trial,apply,snapshot}=await fork(t,{conflict:true});
    const before=snapshot();
    const first=view();
    const blocked=trial(first);
    assert.equal(blocked.stage,'conflict');
    assert.equal(blocked.token,'');
    assert.ok(blocked.details.includes(file));
    assert.throws(()=>apply(blocked));
    assert.throws(()=>apply(first));
    assert.equal(cmd('batchList')[0].state,'review');
    assert.deepEqual(snapshot(),before);
  });

  test('Git 分叉 · 两次确认不能跳过或互换，试合后手工改动必须保留',async t=>{
    const {cmd,view,trial,apply,write,snapshot}=await fork(t);
    const before=snapshot();
    const first=view();
    assert.throws(()=>apply(first));
    const unconfirmed=view();
    assert.throws(()=>cmd('batchTrial',{token:unconfirmed.token}));
    const once=view();
    trial(once);
    assert.throws(()=>trial(once));
    const final=trial(view());
    assert.throws(()=>trial(final));
    assert.deepEqual(snapshot(),before);
    const valid=trial(view());
    assert.equal(valid.stage,'confirm');
    write(file,'private change after preview\n');
    const dirty=snapshot();
    assert.throws(()=>apply(valid));
    assert.equal(cmd('batchList')[0].state,'review');
    assert.deepEqual(snapshot(),dirty);
  });

  test('Git 分叉 · 试合后任务分支出现等长同时间改动，确认被拦且仍可审查',async t=>{
    const {root,git,cmd,view,trial,apply,write,snapshot}=await fork(t);
    git('config','core.trustctime','false');
    git('config','core.checkStat','minimal');
    const local=path.join(root,file),time=new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(local,time,time);
    git('update-index','--refresh');
    const final=trial(view());
    assert.equal(final.stage,'confirm');
    write(file,content('personal-title','candidate-body'));
    fs.utimesSync(local,time,time);
    const dirty=snapshot();
    assert.equal(dirty.status,'');
    assert.throws(()=>apply(final),/工作区文件/);
    assert.equal(cmd('batchList')[0].state,'review');
    assert.deepEqual(snapshot(),dirty);
  });

  test('Git 分叉 · 试合后主线再次前进，拒绝用旧结果覆盖新提交',async t=>{
    const {git,cmd,view,trial,apply,write,snapshot,review}=await fork(t);
    const final=trial(view());
    assert.equal(final.stage,'confirm');
    git('switch','-q','main');
    write('other','newer main edit\n');
    git('commit','--only','-qm','main moved again','--','other');
    git('switch','-q',review.taskBranch.slice(11));
    const moved=snapshot();
    assert.throws(()=>apply(final));
    assert.equal(cmd('batchList')[0].state,'review');
    assert.deepEqual(snapshot(),moved);
    assert.equal(git('show','main:other'),'newer main edit');
  });
}
