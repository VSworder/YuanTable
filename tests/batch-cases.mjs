import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';

export function batchTests(fixture) {
  function lab(t,options) {
    const setup=fixture(t,options);
    const {cmd,git,root}=setup;
    git('config','user.name','Batch Test');
    git('config','user.email','batch@example.invalid');
    git('config','commit.gpgSign','false');
    const preview=(action,batchId,message)=>cmd('batchPreview',{action,batchId,message,root});
    const apply=p=>cmd('batchApply',{confirmed:true,token:p.token}).batch;
    return {...setup,view:preview,apply,begin:()=>apply(preview('start'))};
  }

  async function readyToMerge(t) {
    const setup=lab(t);
    const {begin,start,write,git,view,apply}=setup;
    const batch=begin(),seat=await start(0,'strict');
    await seat.bind();
    await seat.cli('edit','A');
    write('A','only-in-the-merge-diff\n');
    await seat.cli('commit','A');
    git('commit','--only','-qm','save','--','A');
    await seat.cli('release','A');
    seat.done();
    await tick();
    const review=apply(view('finish',batch.id,'审查后合入'));
    return {...setup,review,inspect:()=>view('merge',batch.id)};
  }

  test('Git 批次 · 同仓两席部分交接和存档，多次提交合成一笔，用户审查合入后才清理',async t=>{
    const {cmd,root,git,write,start,begin,view,apply,restart}=lab(t,{separate:true});
    const base=git('rev-parse','HEAD');
    const batch=begin();
    assert.equal(batch.base,base);
    assert.equal(git('symbolic-ref','HEAD'),batch.taskBranch);
    const first=await start(0,'strict',root);
    assert.ok(first.job.prompt.includes(batch.taskBranch.slice(11)));
    await first.bind();
    const second=await start(1,'strict',root);
    await second.bind();
    assert.throws(()=>view('finish',batch.id,'不得提前收尾'),/执行中/);
    await first.cli('edit','A','文 件.txt');
    await second.cli('edit','B');
    write('A','step 1');write('文 件.txt','doc');
    await first.cli('commit','A','文 件.txt');
    git('commit','--only','-qm','first','--','A','文 件.txt');
    await first.cli('checkpoint','A','文 件.txt');
    await first.cli('release','文 件.txt');
    write('B','second');
    await second.cli('commit','B');
    git('commit','--only','-qm','second','--','B');
    await second.cli('release','B');
    write('A','final');
    await first.cli('commit','A');
    git('commit','--only','-qm','third','--','A');
    await first.cli('release','A');
    first.done();second.done();await tick();
    restart();
    const tip=git('rev-parse','HEAD');
    assert.equal(cmd('batchList')[0].state,'active');
    const preview=view('finish',batch.id,'本批次的一次提交');
    assert.match(preview.details,/文 件.txt/);
    assert.match(preview.details,/\+1  −1　文 件.txt/);
    assert.match(preview.details,/已交接提交　3/);
    assert.equal(git('branch','--list','codex/yt-review-*'),'');
    const review=apply(preview);
    assert.equal(review.state,'review');
    assert.equal(review.tip,tip);
    assert.equal(git('rev-parse','main'),base);
    assert.equal(git('rev-parse','HEAD'),tip);
    assert.equal(git('rev-list','--count',base+'..'+tip),'3');
    assert.equal(git('rev-list','--count',base+'..'+review.candidate),'1');
    assert.equal(git('log','-1','--format=%s',review.reviewBranch),'本批次的一次提交');
    assert.equal(git('diff','--name-only',tip,review.reviewBranch),'');
    assert.equal(git('status','--porcelain'),'');
    assert.equal(cmd('status').editRows.length,3);
    restart();
    assert.equal(cmd('batchList')[0].candidate,review.candidate);
    assert.throws(()=>view('cleanup',batch.id),/原分支/);
    git('switch','-q','main');
    assert.throws(()=>view('cleanup',batch.id),/合并/);
    // This simulates the user's own review and merge, outside YuanTable.
    git('merge','--ff-only','-q',review.reviewBranch);
    const cleanup=view('cleanup',batch.id);
    assert.equal(cleanup.deleteReview,true);
    assert.match(cleanup.details,/删除上述任务分支和候选分支/);
    assert.ok(git('branch','--list','codex/yt-task-*'));
    assert.equal(apply(cleanup).state,'closed');
    assert.equal(git('branch','--list','codex/yt-task-*'),'');
    assert.equal(git('branch','--list','codex/yt-review-*'),'');
    assert.equal(git('rev-parse','main'),review.candidate);
    assert.equal(git('status','--porcelain'),'');
    restart();
    assert.equal(cmd('batchList')[0].state,'closed');
    assert.match(cmd('batchList')[0].instruction,/已删除本批任务分支和候选分支/);
    assert.ok(cmd('batchList')[0].instruction.includes(tip));
    assert.equal(cmd('status').editRows.length,3);
  });

  test('Git 批次 · 审查真实差异后确认快进，保留任务和候选分支，另行确认清理',async t=>{
    const {cmd,git,review:b,inspect,view,apply,restart,write}=await readyToMerge(t);
    const plan=inspect();
    assert.equal(plan.action,'merge');
    assert.match(plan.details,/仅本批改动 · 采用本批版本　A/);
    for(const text of ['main',b.base,b.candidate,b.reviewBranch.slice(11),'-base','+only-in-the-merge-diff'])
      assert.ok(plan.details.includes(text),text);
    assert.equal(git('symbolic-ref','HEAD'),b.taskBranch);
    assert.equal(git('rev-parse',b.baseBranch),b.base);
    // Reviewing a diff has a longer window than the two-minute branch previews.
    const now=Date.now();
    t.mock.method(Date,'now',()=>now+3*60_000);
    assert.equal(apply(plan).state,'merged');
    assert.throws(()=>apply(plan),/确认/);
    restart();
    assert.equal(cmd('batchList')[0].state,'merged');
    assert.throws(()=>view('merge',b.id),/变化/);
    assert.equal(git('symbolic-ref','HEAD'),b.baseBranch);
    assert.equal(git('rev-parse','HEAD'),b.candidate);
    assert.equal(git('rev-list','--count',b.base+'..HEAD'),'1');
    assert.equal(git('rev-parse',b.reviewBranch),b.candidate);
    assert.equal(git('rev-parse',b.taskBranch),b.tip);
    assert.equal(git('status','--porcelain'),'');
    const cleanup=view('cleanup',b.id);
    write('B','private change');
    assert.throws(()=>apply(cleanup),/工作区|暂存区/);
    assert.equal(cmd('batchList')[0].state,'merged');
    assert.equal(git('rev-parse',b.taskBranch),b.tip);
    write('B','base');
    assert.equal(apply(view('cleanup',b.id)).state,'closed');
    assert.equal(git('branch','--list',b.taskBranch.slice(11)),'');
    assert.equal(git('branch','--list',b.reviewBranch.slice(11)),'');
    assert.equal(git('rev-parse','HEAD'),b.candidate);
  });

  test('Git 批次 · 未确认、重启、超时和预览后改动均阻止合并，旧凭证失效',async t=>{
    const {cmd,git,review:b,inspect,apply,restart,write}=await readyToMerge(t);
    const before=git('show-ref','--head');
    const unconfirmed=inspect();
    assert.throws(()=>cmd('batchApply',{token:unconfirmed.token,confirmed:false}),/确认/);
    assert.throws(()=>apply(unconfirmed),/确认/);
    const previous=inspect();
    restart();
    assert.throws(()=>apply(previous),/确认/);
    const expired=inspect(),now=Date.now();
    t.mock.method(Date,'now',()=>now+16*60_000);
    assert.throws(()=>apply(expired),/确认|过期/);
    const stale=inspect();
    write('B','private change');
    assert.throws(()=>apply(stale),/工作区|暂存区/);
    assert.equal(git('status','--porcelain').trim(),'M B');
    write('B','base');
    assert.throws(()=>apply(stale),/确认/);
    assert.equal(cmd('batchList')[0].state,'review');
    assert.equal(git('symbolic-ref','HEAD'),b.taskBranch);
    assert.equal(git('show-ref','--head'),before);
  });

  test('Git 批次 · 快进落账中断不保存代码差异，重开只读核对，不重试或自动清理',async t=>{
    const {cmd,dir,git,review:b,inspect,apply,restart}=await readyToMerge(t);
    const plan=inspect();
    assert.match(plan.details,/only-in-the-merge-diff/);
    const db=new DatabaseSync(path.join(dir,'test.db'));
    try {
      db.exec("CREATE TRIGGER fail_merge BEFORE UPDATE ON git_batches WHEN OLD.state='pending' AND NEW.state='merged' BEGIN SELECT RAISE(ABORT,'模拟断电'); END");
      assert.throws(()=>apply(plan),/模拟断电/);
      db.exec('DROP TRIGGER fail_merge');
      const {data}=db.prepare('SELECT data FROM git_batches WHERE id=?').get(b.id);
      assert.equal(JSON.parse(data).intent.action,'merge');
      assert.ok(!data.includes(plan.token));
      assert.doesNotMatch(data,/only-in-the-merge-diff/);
    } finally { db.close(); }
    const refs=git('show-ref','--head'),log=git('reflog','--all','--format=%H %gs');
    restart();
    const [pending]=cmd('batchList');
    assert.equal(pending.state,'pending');
    assert.equal(pending.pendingAction,'merge');
    assert.throws(()=>apply(plan),/确认/);
    const recover=()=>cmd('batchCheck',{batchId:b.id}).batch;
    assert.equal(recover().state,'merged');
    assert.throws(recover,/变化/);
    assert.equal(git('show-ref','--head'),refs);
    assert.equal(git('reflog','--all','--format=%H %gs'),log);
    assert.equal(git('symbolic-ref','HEAD'),b.baseBranch);
    assert.equal(git('rev-parse','HEAD'),b.candidate);
    assert.equal(git('rev-parse',b.taskBranch),b.tip);
    assert.equal(git('rev-parse',b.reviewBranch),b.candidate);
  });

  test('Git 批次 · 确认绑定预览与原桌，拒绝无编辑策略的派发及私下提交',async t=>{
    const {cmd,view,apply,git,write,begin,seats,restart}=lab(t);
    const first=view('start');
    assert.throws(()=>cmd('batchApply',{token:first.token}),/确认/);
    assert.throws(()=>apply(first),/确认/);
    const stale=view('start');
    const fresh=view('start');
    assert.throws(()=>apply(stale),/确认/);
    assert.throws(()=>apply(fresh),/确认/);
    assert.equal(git('branch','--show-current'),'main');
    const batch=begin();
    assert.throws(()=>cmd('preview',{work:{kind:'task',goal:'改动',scope:'编辑',acceptance:'检查',to:seats[0]}}),
      /协作编辑/);
    assert.throws(()=>view('finish',batch.id,'x\ny'),/说明/);
    const {peer}=cmd('copy',{title:'另一桌'});
    assert.deepEqual(cmd('batchList',{peer}),[]);
    cmd('mode',{mode:'execute',peer});
    assert.throws(()=>cmd('preview',{peer,editMode:'normal',
      work:{kind:'task',goal:'其他任务',scope:'编辑',acceptance:'检查',to:seats[0]}}),/其他圆桌/);
    assert.throws(()=>cmd('batchPreview',{peer,action:'finish',batchId:batch.id,message:'外桌'}),/变化/);
    cmd('open');
    write('A','private');
    git('commit','--only','-qm','private','--','A');
    assert.throws(()=>view('finish',batch.id,'不要带上私聊'),/未核实交接/);
    assert.equal(git('branch','--list','codex/yt-review-*'),'');
    assert.equal(git('rev-parse','main'),batch.base);
    const before=git('show-ref','--head');
    const log=git('reflog','--format=%H %gs');
    const archive=view('archive',batch.id);
    assert.match(archive.details,/仅结束/);
    assert.equal(apply(archive).state,'archived');
    restart();
    assert.equal(cmd('batchList')[0].state,'archived');
    assert.equal(git('show-ref','--head'),before);
    assert.equal(git('reflog','--format=%H %gs'),log);
    assert.throws(()=>view('cleanup',batch.id),/变化/);
    git('switch','-q','main');
    assert.equal(begin().state,'active');
  });

  test('Git 批次 · 已还原的实验只归档，未交接与未核对时不提前解除跟踪',async t=>{
    const {cmd,view,apply,git,write,start,begin,restart}=lab(t);
    const batch=begin();
    const a=await start(0);
    await a.bind();
    await a.cli('edit','A');
    for(const value of ['experiment','base']) {
      await a.cli('commit','A');
      write('A',value);
      git('commit','--only','-qm',value,'--','A');
      await a.cli('checkpoint','A');
    }
    assert.throws(()=>view('archive',batch.id),/执行中/);
    cmd('stop',{messageId:a.job.messageId});
    await tick();
    restart();
    assert.throws(()=>view('archive',batch.id),/回执|任务/);
    cmd('recover');
    await tick();
    assert.throws(()=>view('finish',batch.id,'空候选'),/没有净改动/);
    const before=git('show-ref','--head');
    assert.equal(apply(view('archive',batch.id)).state,'archived');
    assert.equal(git('show-ref','--head'),before);
    assert.equal(git('symbolic-ref','HEAD'),batch.taskBranch);
    assert.equal(git('status','--porcelain'),'');
  });

  test('Git 批次 · 从预览到确认出现新文件时保留用户改动，空任务切回后才撤销',t=>{
    const {cmd,view,apply,git,write,begin}=lab(t);
    const stale=view('start');
    write('README.md','not staged');
    assert.throws(()=>apply(stale),/工作区|暂存区/);
    assert.deepEqual(cmd('batchList'),[]);
    assert.equal(git('status','--porcelain'),'?? README.md');
    git('add','--','README.md');
    git('commit','-qm','new base');
    const batch=begin();
    assert.throws(()=>view('cancel',batch.id),/原分支/);
    git('switch','-q','main');
    const p=view('cancel',batch.id);
    assert.equal(apply(p).state,'cancelled');
    assert.throws(()=>apply(p),/确认/);
    assert.equal(git('rev-parse','main'),batch.base);
    assert.equal(git('branch','--list','codex/yt-task-*'),'');
  });

  test('Git 批次 · 修改分支后数据库收录中断，重开只核对，不再次写入 Git',t=>{
    const {cmd,view,apply,dir,git,restart}=lab(t);
    const db=new DatabaseSync(path.join(dir,'test.db'));
    try {
      const p=view('start');
      db.exec("CREATE TRIGGER fail_record BEFORE UPDATE ON git_batches WHEN NEW.state='active' BEGIN SELECT RAISE(ABORT,'模拟断电'); END");
      assert.throws(()=>apply(p),/模拟断电/);
      db.exec('DROP TRIGGER fail_record');
    } finally { db.close(); }
    const before=git('reflog','--format=%H %gs');
    restart();
    const [pending]=cmd('batchList');
    assert.equal(pending.state,'pending');
    assert.equal(pending.pendingAction,'start');
    assert.equal(git('symbolic-ref','HEAD'),pending.taskBranch);
    assert.throws(()=>apply({token:'other'}),/确认/);
    const check=()=>cmd('batchCheck',{batchId:pending.id}).batch;
    assert.equal(check().state,'active');
    assert.throws(check,/变化/);
    assert.equal(git('reflog','--format=%H %gs'),before);
  });

  test('Git 批次 · 候选和清理均遭遇落账中断，先核实原提交和用户合并，不重投',async t=>{
    const {cmd,dir,git,write,begin,view,apply,start,restart}=lab(t);
    const b=begin(),a=await start(1);
    await a.bind();
    await a.cli('edit','A');
    await a.cli('commit','A');
    write('A','ready');
    git('commit','--only','-qm','checkpoint','--','A');
    await a.cli('release','A');
    a.done();
    await tick();
    function interrupt(preview) {
      const db=new DatabaseSync(path.join(dir,'test.db'));
      try {
        db.exec("CREATE TRIGGER fail_record BEFORE UPDATE ON git_batches WHEN OLD.state='pending' BEGIN SELECT RAISE(ABORT,'模拟断电'); END");
        assert.throws(()=>apply(preview),/模拟断电/);
        db.exec('DROP TRIGGER fail_record');
      } finally { db.close(); }
      restart();
      assert.equal(cmd('batchList')[0].state,'pending');
    }
    const recover=()=>{
      const before=git('show-ref','--head');
      const state=cmd('batchCheck',{batchId:b.id}).batch;
      assert.equal(git('show-ref','--head'),before);
      return state;
    };
    interrupt(view('finish',b.id,'准备审查'));
    const commit=git('rev-parse',b.reviewBranch);
    git('switch','-q','main');
    git('merge','--ff-only','-q',b.reviewBranch);
    const review=recover();
    assert.equal(review.candidate,commit);
    assert.equal(review.state,'review');
    interrupt(view('cleanup',b.id));
    const closed=recover();
    assert.equal(closed.state,'closed');
    assert.match(closed.instruction,/已删除本批任务分支和候选分支/);
    assert.equal(git('rev-parse','main'),commit);
    assert.equal(git('branch','--list','codex/yt-task-*'),'');
    assert.equal(git('branch','--list','codex/yt-review-*'),'');
  });
}
