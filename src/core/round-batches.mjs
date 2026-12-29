import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {check,CommandError} from './errors.mjs';
import {localPath} from './edit-ledger.mjs';
import {requireEditRepo} from './edit-git.mjs';
import {writerRoot,contains} from './round-executions.mjs';
import {previewGitBatch,trialGitBatch,reviewDiff,reviewOrigins,applyGitBatch,checkGitBatch} from './batch-git.mjs';
import {checkBatchReady} from './batch-evidence.mjs';

const nextState={start:'active',finish:'review',merge:'merged',cleanup:'closed',cancel:'cancelled',archive:'archived'};
const notes={
  start:'已切到共享任务分支。派发时选择常规或严格协作编辑，并使用同一目标仓库。',
  finish:'已生成一笔候选提交，仍在任务分支。请选择「审查合并」核对差异。',
  merge:'已合入原分支并切回。任务和候选分支仍保留，清理临时分支需要另行确认。',
  cleanup:'已删除本批临时任务分支，候选分支和交接记录保留。',
  cancel:'空任务分支已删除，原分支未改动。',
  archive:'已结束跟踪，所有 Git 内容与交接记录保留。请先核对当前分支，再继续派发。'
};
function batchNote(b) {
  return b.action==='cleanup' && b.reviewDeleted===true
    ?'已删除本批任务分支和候选分支，保留合入提交和交接记录。':notes[b.action];
}
const branch=ref=>ref.replace(/^refs\/heads\//,'');
const changed='批次已变化，请刷新并重新预览。';
const sameRoot=(a,b)=>path.relative(a,b)==='';
function checkFinalBranch(b,repo) {
  check(repo.branch!==b.taskBranch && repo.branch!==b.reviewBranch,'本批已收尾，请勿继续写入任务或候选分支。');
}

function newBatch(peer,root) {
  check(localPath(root) && root.length<=1024 && !root.split(/[\\/]/).includes('..'),
    '请选择目标 Git 仓库根目录的本机绝对路径。');
  const writer=writerRoot({cwd:root});
  check(sameRoot(root,writer.root) && localPath(writer.root),'请直接选择真实仓库路径，不要使用链接或路径别名。');
  const {stamp,head:base,branch:baseBranch}=requireEditRepo(writer.root);
  check(baseBranch.startsWith('refs/heads/') && !/^refs\/heads\/codex\/yt-(task|review)-/i.test(baseBranch),
    '请从原项目分支开始，不能在临时分支、候选分支或分离的 HEAD 上开批次。');
  const id=randomUUID();
  return {id,peer,root:writer.root,writerStamp:writer.stamp,stamp,base,baseBranch,
    taskBranch:'refs/heads/codex/yt-task-'+id,reviewBranch:'refs/heads/codex/yt-review-'+id};
}

function mergeDetails(b,s) {
  const target=branch(b.baseBranch);
  const lines=['目标分支　'+target+'　'+s.target,'候选分支　'+branch(b.reviewBranch),
    '候选提交　'+s.candidate,'提交说明　'+b.message,'仓库　'+b.root,'批次起点　'+b.base];
  const diff=(from,to)=>reviewDiff(b.root,from,to)||'（没有文件差异）';
  if(s.stage==='trial') lines.push('',
    '原分支已有新提交。确认试合后，Git 会计算两边合在一起的结果，仅写入本机 Git 对象，不改分支、暂存区或工作区。',
    '如有冲突将停下。无冲突时还需再次审查并确认。','',
    '原分支自开工以来的改动',diff(b.base,s.target),'本批候选自开工以来的改动',diff(b.base,s.candidate));
  else {
    const labels=reviewOrigins(b.root,s);
    lines.push('合入提交　'+s.result,'',
      s.target===b.base?'原分支未变，将快进至候选提交。':
        '试合未发现 Git 冲突。请检查逻辑是否兼容。将在原分支最新提交之上新增一笔提交，保留原候选。',
      '确认后会切回 '+target+'，工作区将与合入结果一致。保留任务和候选分支，不推送。','',
      '文件来源　按开工时的路径和版本比较，改名分作删除和新增。',
      ...Array.from(labels,([file,label])=>label+'　'+file),'',
      '相对 '+target+' 的最终差异（+ 新增，- 删除）',reviewDiff(b.root,s.target,s.tree,labels));
  }
  return lines.join('\n');
}

function details(b,action,s) {
  if(action==='merge') return mergeDetails(b,s);
  const lines=['仓库　'+b.root,'原分支　'+branch(b.baseBranch),'批次起点　'+b.base,
    '任务分支　'+branch(b.taskBranch)];
  if(action==='archive') {
    if(b.candidate) lines.push('候选分支　'+branch(b.reviewBranch),'候选提交　'+b.candidate);
    lines.push('','仅结束圆桌对本批次的跟踪，保存历史记录。不会切换、删除、合并分支，也不会改动文件、暂存区或提交。'+
      '结束后不能用该批次生成候选或清理分支。若仍在任务分支，后续提交也会落在那里，请自行核对。');
  } else if(action==='start') {
    lines.push('','将新建并切换到上面的共享任务分支。所有使用此目录的窗口都会看到分支变化。文件和暂存区不变。',
      '请让同仓成员开启协作编辑，仍按文件存档和交接。不要混入私下提交。没有提交时可手动切回原分支后取消。');
  } else if(action==='cancel') {
    lines.push('','仅删除仍指向批次起点的空任务分支。');
  } else {
    lines.push('任务末次提交　'+(b.tip??s.head),'候选分支　'+branch(b.reviewBranch),
      '候选提交　'+(b.candidate??s.candidate),'提交说明　'+b.message);
    if(action==='cleanup') {
      lines.push('已核实合入提交　'+(b.mergedCommit??b.candidate),'',
        s.deleteReview?'原分支历史已包含候选提交。将删除上述任务分支和候选分支。':
          '原分支已包含试合结果，但未包含原候选提交。仅删除上述任务分支，保留候选分支。',
        '交接记录和提交号保留。失去引用的过程提交可能被 Git 回收。');
    } else {
      lines.push('','将以批次起点为唯一父提交，使用任务分支最终文件树新建一笔本地候选提交。'+
        '使用本仓 Git 身份，不运行提交钩子，不签名。请在合入前自行审查、测试。');
      if(s.target && s.target!==b.base) lines.push('原分支已前进到 '+s.target+'。候选仍基于原起点，请审查分支差异与冲突。');
      lines.push('','净变更文件　'+s.files.length,...s.stats.map(({file,added,deleted})=>
        '  '+(added==='-'?'二进制':('+'+added+'  −'+deleted))+'　'+file),
        '','已交接提交　'+s.commits.length,...s.commits.map(c=>c.id+'\n  '+c.files.join('\n  ')));
    }
  }
  lines.push('','本次操作不合并、不推送，不改写原分支历史。');
  return lines.join('\n');
}

function present(b) {
  const {id,root,state,base,baseBranch,taskBranch,reviewBranch,message,tip,candidate}=b;
  let instruction=batchNote(b);
  if(state==='review') instruction='选择「审查合并」查看差异。你确认后，圆桌将候选合入 '+branch(baseBranch)+
    '。如果原分支已有新提交，先试合，再审查最终差异。已在外部合入候选的，可直接预览清理。';
  if(state==='pending') instruction='上次操作结果未明。请先核对 Git 结果，不要重复操作。';
  if(b.mergedCommit) instruction+='\n合入提交　'+b.mergedCommit;
  if(b.commits) instruction+='\n过程提交（'+b.commits.length+'）\n'+b.commits.join('\n');
  return {id,root,state,base,baseBranch,taskBranch,reviewBranch,message,tip,candidate,
    instruction,pendingAction:b.intent?.action};
}

// One-shot previews live in memory. Before changing refs, record the exact
// intent durably. Recovery inspects refs only and never repeats a Git write.
export class RoundBatches {
  constructor(db) {
    this.db=db;
    db.exec('CREATE TABLE IF NOT EXISTS git_batches ('+
      'id TEXT PRIMARY KEY,peer TEXT NOT NULL,state TEXT NOT NULL,data TEXT NOT NULL CHECK(json_valid(data)))');
  }
  list(peer) {
    return this.db.prepare('SELECT data FROM git_batches WHERE peer=? ORDER BY rowid DESC').all(peer)
      .map(row=>present(JSON.parse(row.data)));
  }
  live() {
    return this.db.prepare("SELECT data FROM git_batches WHERE state IN ('active','pending','review','merged')").all()
      .map(row=>JSON.parse(row.data));
  }
  checkCopy(file,peer) {
    for(const b of this.live()) {
      if(!contains(b.root,file)) continue;
      if(b.state==='review' || b.state==='merged') {
        checkFinalBranch(b,requireEditRepo(b.root));
        continue;
      }
      check(b.state!=='pending','目标仓库有待核对的 Git 操作，未复制。');
      check(b.peer===peer,'目标仓库已有其他圆桌的 Git 批次，未复制。');
      const repo=requireEditRepo(b.root);
      check(repo.stamp===b.stamp && repo.branch===b.taskBranch,'请核对本批次的目标仓库和任务分支。');
    }
  }
  // A private task without an editing policy must not accidentally write
  // untracked changes into a batch. Recheck both at preview and at dispatch.
  bind(plan,peer) {
    const {writer,edit}=plan;
    if(!writer) return;
    let batch;
    for(const b of this.live()) {
      if(!contains(writer.root,b.root) && !contains(b.root,writer.root)) continue;
      if(b.state==='review' || b.state==='merged') {
        checkFinalBranch(b,edit && sameRoot(b.root,writer.root)?edit.repo:requireEditRepo(b.root));
        continue;
      }
      check(b.state!=='pending','该仓库有待核对的 Git 操作。');
      check(peer===b.peer && writer.stamp===b.writerStamp,'该目录已有其他圆桌或仓库的 Git 批次。');
      check(edit,'该仓库已开 Git 批次，请选择常规或严格协作编辑。');
      check(edit.repo.stamp===b.stamp && edit.repo.branch===b.taskBranch,'请核对本批次的目标仓库和任务分支。');
      batch=b;
    }
    if(!edit) return;
    check(!Object.hasOwn(edit,'batchId') || edit.batchId===batch?.id,changed);
    edit.batchId=batch?.id;
    if(batch) edit.rule+='\n使用当前共享任务分支 '+branch(batch.taskBranch)+'，只做获准的文件提交，不切分支、不整理历史。';
  }
  record(peer,id) {
    check(typeof id==='string' && id.length<=64,changed);
    const r=this.db.prepare('SELECT data FROM git_batches WHERE peer=? AND id=?').get(peer,id);
    check(r,changed);
    return JSON.parse(r.data);
  }
  ready(t,b,action,snapshot,unresolved,running) {
    for(const other of this.live()) {
      if(other.id!==b.id && !['review','merged'].includes(other.state))
        check(!contains(other.root,b.root) && !contains(b.root,other.root),'该目录已有进行中或待核对的 Git 批次。');
    }
    checkBatchReady(this.db,t,b,action,snapshot,unresolved,running);
  }
  preview(c,t,unresolved,running) {
    const action=c.action;
    check(typeof action==='string' && Object.hasOwn(nextState,action),'未知的 Git 批次操作。');
    const b=action==='start'?newBatch(t.peer,c.root):this.record(t.peer,c.batchId);
    if(action==='archive') check(['active','review','merged'].includes(b.state),changed);
    else if(action==='cleanup') check(['review','merged'].includes(b.state),changed);
    else if(action!=='start') check(b.state===(action==='merge'?'review':'active'),changed);
    const before=JSON.stringify(b);
    if(action==='finish') {
      const message=typeof c.message==='string'?c.message.trim():'';
      check(message && message.length<=200 && message.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(message),
        '候选提交说明限 1 至 200 个字符，请使用一行文字。');
      b.message=message;
    }
    const snapshot=action==='archive'?null:previewGitBatch(b.root,b,action);
    this.ready(t,b,action,snapshot,unresolved,running);
    return this.offer({b,action,snapshot,before},snapshot?.stage==='trial'?'trial':undefined);
  }
  offer({b,action,snapshot,before},stage) {
    const token=randomUUID(),text=details(b,action,snapshot);
    this.review={token,b,action,snapshot,before,expires:Date.now()+(action==='merge'?900000:120000)};
    return {token,action,details:text,...(stage?{stage}:{}),
      ...(action==='cleanup'?{deleteReview:snapshot.deleteReview}:{})};
  }
  consume(c,t,trial) {
    const review=this.review;
    this.review=null;
    check(review && c.confirmed===true && c.token===review.token && review.b.peer===t.peer &&
      Date.now()<review.expires && (review.snapshot?.stage==='trial')===trial,
      '确认已过期或与本次操作不符，请重新预览并审查。');
    return review;
  }
  trial(c,t,unresolved,running) {
    const {b,action,before,snapshot}=this.consume(c,t,true);
    check(action==='merge' && JSON.stringify(this.record(t.peer,b.id))===before,changed);
    this.ready(t,b,action,snapshot,unresolved,running);
    const {proof,conflicts}=trialGitBatch(b.root,b,snapshot);
    if(conflicts) return {action,stage:'conflict',token:'',details:[
      '试合发现冲突，已停止。工作区、暂存区和分支均未改动。','仓库　'+b.root,
      '原分支　'+branch(b.baseBranch)+'　'+snapshot.target,'候选提交　'+b.candidate,
      '请人工核对以下文件后再处理。','',...conflicts].join('\n')};
    return this.offer({b,action,before,snapshot:proof},'confirm');
  }
  replace(before,b) {
    const r=this.db.prepare('UPDATE git_batches SET state=?,data=? WHERE peer=? AND id=? AND data=?')
      .run(b.state,JSON.stringify(b),b.peer,b.id,before);
    check(r.changes===1,changed);
  }
  apply(c,t,unresolved,running) {
    const {b,action,snapshot,before}=this.consume(c,t,false);
    const pending={...b,state:'pending',intent:{action,snapshot}};
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ready(t,b,action,snapshot,unresolved,running);
      if(action==='archive') {
        // Only a journal change. In particular, never infer that a candidate
        // was merged or that a divergent work branch can be deleted.
        b.state=nextState.archive;
        b.action=action;
        this.replace(before,b);
      } else if(action==='start')
        this.db.prepare('INSERT INTO git_batches VALUES(?,?,?,?)').run(b.id,b.peer,pending.state,JSON.stringify(pending));
      else this.replace(before,pending);
      this.db.exec('COMMIT');
    } catch(e) { this.db.exec('ROLLBACK'); throw e; }
    if(action==='archive') return {note:notes.archive,batch:present(b)};
    let result;
    try { result=applyGitBatch(b.root,b,action,snapshot); }
    catch(e) {
      // A stale preview rejected before the first Git write did not take
      // ownership of this repository. Do not leave a phantom pending batch.
      if(e.noGitWrite===true) {
        this.undoIntent(pending);
        throw e;
      }
      throw new CommandError('INVALID',(e instanceof CommandError?e.message:'Git 操作异常。')+
        ' 请刷新批次并核对上次操作，不要重复执行。');
    }
    return this.complete(pending,result);
  }
  complete(pending,result) {
    const {intent,...b}=pending;
    const {action,snapshot}=intent;
    if(action==='finish') {
      b.tip=result.tip;
      b.candidate=result.candidate;
      b.commits=snapshot.commits.map(c=>c.id);
    }
    if(action==='merge') b.mergedCommit=result.mergedCommit;
    if(action==='cleanup') b.reviewDeleted=snapshot.deleteReview===true;
    b.state=nextState[action];
    b.action=action;
    this.replace(JSON.stringify(pending),b);
    return {note:batchNote(b),batch:present(b)};
  }
  check(t,id) {
    const pending=this.record(t.peer,id);
    check(pending.state==='pending',changed);
    const {intent,...b}=pending;
    const {action,snapshot}=intent;
    const result=checkGitBatch(b.root,b,action,snapshot);
    if(result.applied) return this.complete(pending,result);
    check(result.applied===false,'仍无法核对上次 Git 操作，请检查仓库。');
    return this.undoIntent(pending);
  }
  undoIntent(pending) {
    const {intent:{action},...b}=pending;
    if(action==='start') {
      check(this.db.prepare('DELETE FROM git_batches WHERE id=? AND data=?').run(b.id,JSON.stringify(pending)).changes===1,changed);
    } else {
      b.state=b.mergedCommit?'merged':action==='cleanup'||action==='merge'?'review':'active';
      if(action==='finish') delete b.message;
      this.replace(JSON.stringify(pending),b);
    }
    return {note:'已核实上次分支操作未生效，未重试。',batch:action==='start'?null:present(b)};
  }
}
