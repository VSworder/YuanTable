// Only an explicitly confirmed merge may advance the original branch.
// Candidate creation, review, trial and cleanup never touch checked-out files.
import {isDeepStrictEqual} from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import {git,requireEditRepo,editHistory,createEditBase} from './edit-git.mjs';
import {check} from './errors.mjs';

const oid=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const hidden=/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const changed='仓库状态已变化，请重新预览。';
const dirty='请先核对工作区、暂存区和未跟踪文件，圆桌不会替你保存或清除改动。';
const unclear='无法确认上次分支操作的结果，请人工核对，勿重试。';

function clean(root) {
  const entries=git(root,['ls-files','-v','--stage','-z']).split('\0').filter(Boolean);
  const names=entries.map(line=>{
    // Check skip-worktree and assume-unchanged flags before trusting status.
    check(/^H (100644|100755|120000) [a-f0-9]+ 0\t/.test(line),
      '存在跳过检查的文件、子模块或未解决的冲突，无法核对整个仓库。');
    return line.slice(line.indexOf('\t')+1);
  });
  if(names.length) {
    const attrs=git(root,['check-attr','-z','--stdin','filter'],{input:names.join('\0')+'\0'}).split('\0');
    check(attrs.length===3*names.length+1 && names.every((n,i)=>attrs[i*3]===n &&
      ['unspecified','unset'].includes(attrs[i*3+2])),'仓库使用自定义 Git 过滤器，无法无副作用核对。');
  }
  check(!git(root,['status','--porcelain=v1','-z','--untracked-files=normal','--ignore-submodules=none']),dirty);
}

function inspect(root,b) {
  const repo=requireEditRepo(root,{branchOperation:true});
  check(repo.stamp===b.stamp && uuid.test(b.id) && oid.test(b.base) &&
    b.taskBranch==='refs/heads/codex/yt-task-'+b.id && b.reviewBranch==='refs/heads/codex/yt-review-'+b.id &&
    /^refs\/heads\/[^\s]+$/u.test(b.baseBranch) && !hidden.test(b.baseBranch) &&
    !/^refs\/heads\/codex\/yt-(task|review)-/i.test(b.baseBranch),'批次关联的仓库或分支无效。');
  const names=[b.baseBranch,b.taskBranch,b.reviewBranch];
  const refs=new Map();
  const rows=git(root,['for-each-ref','--format=%(refname)%00%(objectname)%00%(symref)','refs/heads/']);
  for(const row of rows.split(/\r?\n/).filter(Boolean)) {
    const [name,id,sym]=row.split('\0');
    if(!names.some(n=>n.toLowerCase()===name.toLowerCase())) continue;
    check(names.includes(name) && oid.test(id) && sym==='','分支是符号引用或存在大小写冲突，请核对。');
    refs.set(name,id);
  }
  // for-each-ref skips dangling symbolic refs. They still reserve the name.
  for(const name of names) if(!refs.has(name))
    check(git(root,['symbolic-ref','--no-recurse','-q',name],{acceptOne:true})===null,
      '分支指向了不存在的引用，请人工核对。');
  check(refs.has(b.baseBranch) && refs.get(repo.branch)===repo.head &&
    git(root,['symbolic-ref','--no-recurse','HEAD']).trimEnd()===repo.branch,
    '需要检出本批次的原分支或任务分支，请核对。');
  return {...repo,target:refs.get(b.baseBranch),task:refs.get(b.taskBranch),review:refs.get(b.reviewBranch)};
}

function available(root,ref,allowed=0) {
  const entries=git(root,['worktree','list','--porcelain','-z']).split('\0');
  const used='其他工作树仍在使用这个分支，请完成二分、变基或切离分支后再试。';
  const target=ref.toLowerCase();
  check(entries.filter(line=>line.toLowerCase()==='branch '+target).length===allowed,used);
  const count=entries.filter(line=>line.startsWith('worktree ')).length;
  if(count===1)return; // requireEditRepo already checked our own operation markers.
  // Detached HEAD hides the branch bisect/rebase will return to. Inspect only
  // Git's administrative directories, never a path from another checkout.
  const uncertain='无法核实其他工作树的分支占用，已停止本次操作。';
  const common=git(root,['rev-parse','--path-format=absolute','--git-common-dir']).trimEnd();
  check(path.isAbsolute(common),uncertain);
  try {
    const linked=path.join(common,'worktrees');
    check(fs.lstatSync(common).isDirectory() && fs.lstatSync(linked).isDirectory(),uncertain);
    const dirs=[common,...fs.readdirSync(linked).map(name=>path.join(linked,name))];
    check(dirs.length===count,uncertain);
    for(const dir of dirs) {
      check(fs.lstatSync(dir).isDirectory(),uncertain);
      const read=name=>{
        const file=path.join(dir,name),stat=fs.lstatSync(file);
        check(stat.isFile() && stat.size>0 && stat.size<=65536,uncertain);
        return new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(file)).trimEnd().toLowerCase();
      };
      if(fs.lstatSync(path.join(dir,'BISECT_START'),{throwIfNoEntry:false})) {
        const start=read('BISECT_START');
        check(start && !hidden.test(start),uncertain);
        check(start!==target && 'refs/heads/'+start!==target,used);
      }
      for(const rebase of ['rebase-merge','rebase-apply']) {
        const state=fs.lstatSync(path.join(dir,rebase),{throwIfNoEntry:false});
        if(!state)continue;
        check(state.isDirectory(),uncertain);
        const start=read(path.join(rebase,'head-name'));
        check(!hidden.test(start) && (start.startsWith('refs/heads/') || start==='detached head'),uncertain);
        check(start!==target,used);
        const updates=path.join(rebase,'update-refs');
        if(fs.lstatSync(path.join(dir,updates),{throwIfNoEntry:false}))
          check(!read(updates).split(/\r?\n/).includes(target),used);
      }
    }
  } catch(e) {check(false,e.message===used?used:uncertain);}
}

function treeOf(root,commit) {
  const tree=git(root,['rev-parse','--verify',commit+'^{tree}']).trimEnd();
  check(oid.test(tree),'无法核对提交树。');
  return tree;
}

function verifyCandidate(root,b,tip,candidate) {
  check(oid.test(tip) && oid.test(candidate),unclear);
  const content=git(root,['cat-file','commit',candidate]);
  const lines=content.split('\n');
  check(lines[0]==='tree '+treeOf(root,tip) && lines[1]==='parent '+b.base &&
    lines[2]?.startsWith('author ') && lines[3]?.startsWith('committer ') &&
    lines[4]==='' && lines[5]===b.message && lines[6]==='' && lines.length===7,
    '候选提交的父提交、文件树或说明与原批次不一致。');
}

// Freeze the commit identity and timestamp via a hash computed WITHOUT -w.
// This makes the exact object identifiable even after a crash, without
// persisting the local Git user's name or email in the batch database.
function candidateId(root,b,tree,timestamp) {
  check(Number.isSafeInteger(timestamp) && timestamp>0 && typeof b.message==='string' &&
    b.message.trim() && b.message.length<=512 && !hidden.test(b.message),'请填写单行候选提交说明。');
  check(git(root,['config','--type=bool','--get','commit.gpgsign'],{acceptOne:true})?.trimEnd()!=='true',
    '当前 Git 配置要求签名，圆桌无法生成未签名候选，请在原仓库人工处理。');
  const commitDate=timestamp+' +0000';
  const identity=role=>git(root,['var','GIT_'+role+'_IDENT'],
    {commitDate,message:'无法核实 Git 提交身份，请先核对仓库用户名和邮箱。'}).trimEnd();
  const input=['tree '+tree,'parent '+b.base,'author '+identity('AUTHOR'),
    'committer '+identity('COMMITTER'),'',b.message,''].join('\n');
  const candidate=git(root,['hash-object','-t','commit','--stdin'],{input}).trimEnd();
  check(oid.test(candidate),'无法预先核实候选提交。');
  return candidate;
}

const diffFlags=['--no-ext-diff','--no-textconv','--no-renames','--ignore-submodules=none'];

// Track the resulting mode and blob per path, including deletions. Renames
// appear as delete/add pairs, just like the patch displayed below.
function versions(root,base,tree) {
  const result=new Map();
  if(base===tree) return result;
  const fields=git(root,['diff',...diffFlags,'--raw','--no-abbrev','-z',base,tree,'--']).split('\0');
  for(let i=0;i<fields.length-1;i+=2) {
    const record=/^:\d{6} (\d{6}) [a-f0-9]+ ([a-f0-9]+) [AMDT]$/.exec(fields[i]);
    const file=fields[i+1];
    check(record && file && !hidden.test(file),'无法核对差异中的文件来源。');
    result.set(file,record[1]+' '+record[2]);
  }
  return result;
}

export function reviewOrigins(root,{base,candidate,target,tree}) {
  const batch=versions(root,base,candidate),main=versions(root,base,target);
  const merged=base===target?batch:versions(root,base,tree);
  const labels=new Map();
  for(const file of new Set([...batch.keys(),...main.keys(),...merged.keys()])) {
    const a=batch.get(file),b=main.get(file),out=merged.get(file);
    const source=!a&&!b?'试合产生的新路径':!a?'仅主线改动':!b?'仅本批改动':
      a===b?'双方改成相同内容':'双方都改过';
    const effect=out===b?'主线已保留':out===a?'采用本批版本':'Git 自动合成';
    labels.set(file,source+' · '+effect);
  }
  return labels;
}

// Diffs are delivered to the review window only, never to the durable intent.
export function reviewDiff(root,from,to,labels) {
  check(oid.test(from) && oid.test(to),changed);
  const diff=git(root,['-c','core.quotePath=false','diff',...diffFlags,
    '--no-color','--full-index','--unified=3','--src-prefix=a/','--dst-prefix=b/',from,to,'--'],
    {message:'无法展示完整差异，可能超出预览容量。请回原仓库核对。'});
  check(diff.length<=512*1024,'差异过大，无法完整展示。请在原仓库审查合并。');
  const safe=diff.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,c=>c==='\n'||c==='\t'?c:
    '\\u{'+c.codePointAt(0).toString(16)+'}');
  if(!labels) return safe;
  const markers=new Map([...labels].map(([file,label])=>['diff --git a/'+file+' b/'+file,label]));
  return safe.replace(/^diff --git .+$/gm,line=>markers.has(line)?'【'+markers.get(line)+'】\n'+line:line);
}

function checkMergeTarget(root,b,state,task,review) {
  const {branch,head,target}=state;
  check(task===b.tip && review===b.candidate,'任务或候选分支有变化，请核对原批次。');
  verifyCandidate(root,b,task,review);
  check(branch===b.taskBranch && head===task || branch===b.baseBranch && head===target,
    '请回到任务分支或原分支后重新审查。');
  available(root,b.baseBranch,branch===b.baseBranch?1:0);
  check(git(root,['merge-base','--is-ancestor',review,target],{acceptOne:true})===null,
    '候选已合入原分支，请切回原分支后单独预览清理。');
  check(git(root,['merge-base','--all',target,review],{acceptOne:true})?.trimEnd()===b.base,
    '原分支已偏离开工起点，请人工核对历史。');
  state.tip=task;
  state.candidate=review;
  state.message=b.message;
  state.tree=treeOf(root,review);
  state.result=review;
  state.stage=target===b.base?'confirm':'trial';
}

// Block checkout filters and external merge drivers. The incoming tree can
// contain rules or files that don't exist in the currently checked-out tree.
function ordinaryTree(root,tree) {
  const entries=git(root,['ls-tree','-r','-z',tree]).split('\0').filter(Boolean);
  const files=entries.map(line=>{
    check(/^100(?:644|755) blob [a-f0-9]+\t/.test(line),'试合包含链接或子模块，请在原仓库审查。');
    const file=line.slice(line.indexOf('\t')+1);
    check(!hidden.test(file),'变更路径含不可见字符，无法审查。');
    return file;
  });
  check(new Set(files.map(file=>file.toLowerCase())).size===files.length,'文件名存在大小写冲突，请人工核对。');
  if(!files.length) return;
  const values=git(root,['check-attr','--source='+tree,'-z','--stdin','filter'],{input:files.join('\0')+'\0'}).split('\0');
  check(values.length===3*files.length+1 && files.every((file,i)=>values[3*i]===file &&
    ['unspecified','unset'].includes(values[3*i+2])),'合并涉及 Git 过滤器，请在原仓库审查。');
}

function protectLocalFiles(root,from,to) {
  // Status and read-tree can both trust cached size/mtime. Reuse the editor's
  // content check for tracked paths that this checkout will replace or delete.
  // Bound each set of literal pathspecs for the Windows command line.
  const existing=git(root,['diff',...diffFlags,'--diff-filter=MDT','--name-only','-z',from,to,'--']);
  let files=[],length=0;
  const verify=()=>{
    if(files.length) check(createEditBase(root,files).head===from,changed);
    files=[];
    length=0;
  };
  for(const file of existing.split('\0').filter(Boolean)) {
    if(length+file.length+24>24000) verify();
    files.push(file);
    length+=file.length+24;
  }
  verify();
  // Ignored paths do not appear in status. A read-tree dry run alone does
  // not reliably flag them, including under a junction or a replaced parent.
  const additions=git(root,['diff',...diffFlags,'--diff-filter=A','--name-only','-z',from,to,'--']);
  const problem='无法安全更新工作区，新增路径已有本机同名文件、目录或链接。请先核对。';
  for(const file of additions.split('\0').filter(Boolean)) {
    let current=root;
    const parts=file.split('/');
    for(const [i,part] of parts.entries()) {
      check(part && !/[:\\]|[. ]$|^\.git$/i.test(part),problem);
      current=path.join(current,part);
      let found;
      try {found=fs.lstatSync(current,{throwIfNoEntry:false});}
      catch {check(false,problem);}
      if(!found) break;
      check(i<parts.length-1 && found.isDirectory() && !found.isSymbolicLink(),problem);
    }
  }
}

function checkoutTree(root,state,dryRun) {
  if(treeOf(root,state.head)===state.tree) return;
  protectLocalFiles(root,state.head,state.tree);
  git(root,['read-tree',...(dryRun?['-n']:[]),'-m','-u','--no-recurse-submodules',state.head,state.tree],
    {message:'无法安全更新工作区，可能有占用、未跟踪或被忽略的同名文件。请核对目录和暂存区。'});
}

// Trial writes only unreferenced Git objects. In particular, no MERGE_HEAD,
// conflict markers, index entries or temporary branches are left behind.
export function trialGitBatch(root,b,preview) {
  const s=snapshot(root,b,'merge');
  check(s.stage==='trial' && isDeepStrictEqual(s,preview),changed);
  check(git(root,['config','--name-only','--get-regexp','^merge\\..*\\.driver$'],{acceptOne:true})===null,
    '仓库配置了自定义合并驱动，请在原仓库审查。');
  for(const ref of [s.base,s.target,s.candidate]) ordinaryTree(root,ref);
  const {status,stdout}=git(root,['merge-tree','--write-tree','--name-only','--no-messages','-z',
    '--merge-base='+s.base,s.target,s.candidate],{acceptOne:true,withStatus:true,message:'Git 试合失败，请核对仓库和版本。'});
  const [tree,...rest]=stdout.split('\0');
  check(oid.test(tree),'无法核对试合文件树。');
  if(status===1) {
    const conflicts=rest.filter(Boolean);
    check(conflicts.length && conflicts.every(p=>!hidden.test(p)),'存在无法显示的冲突路径，请在原仓库核对。');
    return {conflicts};
  }
  check(tree!==treeOf(root,s.target),'原分支已包含本批净改动，未生成空提交。请核对后选择仅结束跟踪。');
  ordinaryTree(root,tree);
  const timestamp=Math.floor(Date.now()/1000);
  const result=candidateId(root,{...b,base:s.target},tree,timestamp);
  const proof={...s,stage:'confirm',tree,result,timestamp};
  checkoutTree(root,proof,true);
  return {proof};
}

function snapshot(root,b,action,timestamp) {
  const {head,branch,stamp,target,task,review}=inspect(root,b);
  const {base,baseBranch,taskBranch,reviewBranch}=b;
  clean(root);
  const state={action,head,branch,stamp,target,base,baseBranch,taskBranch,reviewBranch,commits:[],files:[]};
  if(action==='start') {
    const version=git(root,['version']).match(/^git version (\d+)\.(\d+)/);
    check(version && (+version[1]>2 || +version[1]===2 && +version[2]>=46),
      '安全创建任务分支需要 Git 2.46 或更高版本。');
    check(branch===baseBranch && head===base,changed);
    check(!task && !review,'任务分支或候选分支已存在，不能覆盖。');
    available(root,taskBranch);
  } else if(action==='finish') {
    check(branch===taskBranch && task===head,'请先回到本批次的任务分支。');
    check(!review,'候选分支已存在，不能覆盖。');
    available(root,reviewBranch);
    check(git(root,['merge-base','--all',target,head],{acceptOne:true})?.trimEnd()===base,
      '目标分支和任务分支已偏离原始分叉点，请人工核对。');
    state.commits=editHistory(root,base,head).reverse();
    state.stats=git(root,['diff','--no-ext-diff','--no-textconv','--no-renames','--ignore-submodules=none',
      '--numstat','-z',base,head,'--']).split('\0').filter(Boolean).map(line=>{
      const parts=/^(\d+|-)\t(\d+|-)\t(.+)$/u.exec(line);
      check(parts && !hidden.test(parts[3]),'无法核对净改动的文件名和行数。');
      return {file:parts[3],added:parts[1],deleted:parts[2]};
    });
    state.files=state.stats.map(change=>change.file);
    check(state.files.length,'本批没有净改动，不生成空候选提交。');
    check(state.commits.every(c=>c.files.every(f=>!hidden.test(f))),'变更路径中有不可见字符，请先核对。');
    state.tree=treeOf(root,head);
    state.message=b.message;
    state.timestamp=timestamp;
    state.candidate=candidateId(root,b,state.tree,timestamp);
  } else if(action==='merge') {
    checkMergeTarget(root,b,state,task,review);
    if(state.stage==='confirm' && branch===baseBranch) {
      ordinaryTree(root,state.tree);
      checkoutTree(root,state,true);
    }
  } else {
    check(action==='cleanup' || action==='cancel','未知的分支操作。');
    check(branch===baseBranch,'请先切回原分支。候选未合并时请先选择「审查合并」。');
    available(root,taskBranch);
    if(action==='cancel') {
      check(task===base && !review,'任务分支已有提交或候选分支已存在，不能撤销空批次。');
    } else {
      check(task===b.tip && review===b.candidate,'任务或候选分支有变化，请核对原批次。');
      verifyCandidate(root,b,task,review);
      const integrated=b.mergedCommit??review;
      check(oid.test(integrated),'无法核对已合入的提交。');
      git(root,['merge-base','--is-ancestor',integrated,target],
        {message:'原分支尚未包含本批合入结果，请先审查并合并。'});
      // A trial merge may have created a new commit with a different parent.
      // Only remove the original candidate if it too is reachable from the target.
      state.deleteReview=integrated===review ||
        git(root,['merge-base','--is-ancestor',review,target],{acceptOne:true})!==null;
      if(state.deleteReview) available(root,reviewBranch);
      state.candidate=review;
    }
    state.tip=task;
  }
  return state;
}

export function previewGitBatch(root,batch,action) {
  return snapshot(root,batch,action,Math.floor(Date.now()/1000));
}

// Only the exact tree reviewed by the user may be written. Never re-run the
// merge algorithm when applying or recovering the final confirmation.
function completedTrial(root,b,state,preview) {
  check(preview?.stage==='confirm' && oid.test(preview.tree) && oid.test(preview.result),
    '请先确认试合，再审查合并结果。');
  const {tree,timestamp,result}=preview;
  const proof={...state,stage:'confirm',tree,timestamp,result};
  check(isDeepStrictEqual(proof,preview) && treeOf(root,tree)===tree,changed);
  ordinaryTree(root,tree);
  check(result===candidateId(root,{...b,base:state.target},tree,timestamp),changed);
  checkoutTree(root,proof,true);
  return proof;
}

// Git disallows verifying the current HEAD referent in the same transaction
// as a symref-update of HEAD. The expected old HEAD oid guards that ref.
export function applyGitBatch(root,b,action,preview) {
  let state;
  try {
    state=snapshot(root,b,action,preview?.timestamp);
    if(action==='merge' && state.stage==='trial') state=completedTrial(root,b,state,preview);
    check(isDeepStrictEqual(state,preview),changed);
    const repo=requireEditRepo(root,{branchOperation:true});
    check(repo.head===state.head && repo.stamp===state.stamp && repo.branch===state.branch,changed);
  } catch(e) {
    // The caller can retire the pending confirmation without reconciliation.
    // From the first object/ref write onwards, any error requires inspection.
    e.noGitWrite=true;
    throw e;
  }
  const {taskBranch,reviewBranch,baseBranch,base,target,head,tree,tip,candidate}=state;
  let commands;
  if(action==='finish' || action==='merge' && state.target!==base) {
    const parent=action==='finish'?base:target;
    const id=git(root,['-c','i18n.commitEncoding=UTF-8','commit-tree',tree,'-p',parent,'-F','-'],
      {commitDate:state.timestamp+' +0000',input:state.message+'\n',message:'创建提交失败，请核对本地 Git 身份和仓库。'}).trimEnd();
    check(id===(action==='finish'?candidate:state.result),'提交与预览不一致，未更新分支，请核对 Git 身份。');
  }
  if(action==='start') {
    // Git forbids touching HEAD and its current referent in one transaction.
    // Guard HEAD by old object ID. No files change when both trees match.
    commands=['create '+taskBranch+' '+base,'symref-update HEAD '+taskBranch+' oid '+base];
  } else if(action==='finish') {
    commands=['verify '+baseBranch+' '+target,'verify '+taskBranch+' '+head,'create '+reviewBranch+' '+candidate];
  } else if(action==='merge') {
    commands=['verify '+reviewBranch+' '+candidate,'update '+baseBranch+' '+state.result+' '+target];
    if(state.branch===taskBranch) commands.push('symref-update HEAD '+baseBranch+' oid '+tip);
    else commands.push('verify '+taskBranch+' '+tip);
    checkoutTree(root,state,false);
  } else {
    commands=['verify '+baseBranch+' '+target,'delete '+taskBranch+' '+tip];
    if(action==='cleanup') commands.push((state.deleteReview?'delete ':'verify ')+reviewBranch+' '+candidate);
  }
  git(root,['update-ref','--no-deref','-m','YuanTable '+action,'--stdin'],
    {input:['start',...commands,'prepare','commit',''].join('\n'),message:'Git 分支操作未获确认，请核对分支、权限和占用情况。'});
  const {applied,...result}=checkGitBatch(root,b,action,state);
  check(applied,unclear);
  return result;
}

// Reconcile an interrupted confirmation by observation only. Unreachable
// candidate objects are not proof that a branch was successfully created.
export function checkGitBatch(root,b,action,s) {
  const {head,branch,stamp,target,task,review}=inspect(root,b);
  check(s.action===action && stamp===s.stamp && oid.test(s.target) && b.base===s.base &&
    b.baseBranch===s.baseBranch && b.taskBranch===s.taskBranch && b.reviewBranch===s.reviewBranch,unclear);
  if(action==='start') {
    check(head===s.base && target===s.target && !review,unclear);
    if(branch===s.baseBranch && !task) return {applied:false};
    check(branch===s.taskBranch && task===s.base,unclear);
  } else if(action==='finish') {
    check(task===s.head && s.message===b.message && oid.test(s.candidate),unclear);
    if(!review) {
      check(branch===s.taskBranch && target===s.target,unclear);
      check(git(root,['cat-file','--batch-check'],{input:s.candidate+'\n'}).trimEnd()===s.candidate+' missing',unclear);
      return {applied:false};
    }
    check(review===s.candidate,unclear);
    if(target!==s.target) git(root,['merge-base','--is-ancestor',s.target,target],{message:unclear});
    verifyCandidate(root,b,task,review);
    return {applied:true,tip:task,candidate:review};
  } else if(action==='merge') {
    check(s.stage==='confirm' && task===s.tip && task===b.tip && review===b.candidate &&
      review===s.candidate && oid.test(s.result) && s.message===b.message,unclear);
    verifyCandidate(root,b,task,review);
    // A crash between read-tree and the ref transaction may leave the index
    // ahead of HEAD. Never report a clean rollback or retry in that state.
    clean(root);
    if(target===s.target && branch===s.branch && head===s.head) return {applied:false};
    check(target===s.result && branch===b.baseBranch && head===target && treeOf(root,target)===s.tree &&
      git(root,['rev-list','--parents','-1',target]).trimEnd()===target+' '+s.target,unclear);
    return {applied:true,mergedCommit:target};
  } else {
    check((action==='cleanup' || action==='cancel') && branch===s.baseBranch,unclear);
    if(action==='cleanup') check(oid.test(s.tip) && s.tip===b.tip &&
      oid.test(s.candidate) && s.candidate===b.candidate,unclear);
    if(target!==s.target) git(root,['merge-base','--is-ancestor',s.target,target],{message:unclear});
    // Older pending records only authorized removing the task branch. Never
    // infer a wider deletion or accept a partial transaction after restart.
    if(task===s.tip && review===s.candidate) return {applied:false};
    const deleteReview=action==='cleanup' && s.deleteReview===true;
    check(!task && review===(deleteReview?undefined:s.candidate),unclear);
    if(deleteReview) git(root,['merge-base','--is-ancestor',s.candidate,target],{message:unclear});
  }
  return {applied:true};
}
