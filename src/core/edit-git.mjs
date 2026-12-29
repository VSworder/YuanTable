// Edit checks use Git as evidence only. Explicit branch transactions in
// batch-git share the same executable resolution and isolated environment.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {check,CommandError} from './errors.mjs';

const oid=/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const diffOptions=['--no-ext-diff','--no-textconv','--no-renames','--name-only','-z'];
const cleanMessage='工作区文件与 Git 索引不一致，请核对未提交的改动和换行设置。未修改暂存区。';
const repoMessage='编辑权需要有初始提交的本机 Git 仓库根目录，请在「目标仓库」中选择实际代码仓。';
const gitName=process.platform==='win32'?'git.exe':'git';

export function git(root,args,{acceptOne=false,withStatus=false,message='无法只读核对 Git，请检查仓库状态与权限。',input,commitDate}={}) {
  // Resolve on PATH before changing cwd. A git.exe in the worktree must
  // never shadow the system executable, nor can GIT_DIR redirect evidence.
  const exe=(process.env.PATH??'').split(path.delimiter).filter(path.isAbsolute)
    .map(dir=>path.join(dir,gitName)).find(file=>fs.statSync(file,{throwIfNoEntry:false})?.isFile());
  check(exe,'找不到 Git，请先核对本机 Git 安装。');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  Object.assign(env,{GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1',
    GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:''});
  if(commitDate) env.GIT_AUTHOR_DATE=env.GIT_COMMITTER_DATE=commitDate;
  const r=spawnSync(exe,['--no-pager','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',
    '-c','color.ui=false',...args],{cwd:root,env,input,windowsHide:true,timeout:4000,maxBuffer:4*1024*1024});
  check(!r.error && (r.status===0 || acceptOne && r.status===1),message);
  if(r.status===1 && !withStatus) return null;
  try {
    const stdout=new TextDecoder('utf-8',{fatal:true}).decode(r.stdout);
    return withStatus?{status:r.status,stdout}:stdout;
  }
  catch { throw new CommandError('INVALID','Git 返回的路径无法核对。'); }
}

function inspect(file) {
  try {return fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});}
  catch { throw new CommandError('INVALID','无法核对编辑文件或仓库路径。'); }
}

export function requireEditRepo(root,{branchOperation=false}={}) {
  check(typeof root==='string' && path.isAbsolute(root) && !/^[\\/]{2}/.test(root),repoMessage);
  const folder=inspect(root),dot=inspect(path.join(root,'.git'));
  check(folder?.isDirectory() && (dot?.isDirectory() || dot?.isFile()),repoMessage);
  const [inside,bare,top,meta,head,branch,...rest]=git(root,['rev-parse','--is-inside-work-tree',
    '--is-bare-repository','--show-toplevel','--absolute-git-dir','HEAD^{commit}','--symbolic-full-name','HEAD'],
    {message:repoMessage}).trimEnd().split(/\r?\n/);
  check(inside==='true' && bare==='false' && top && !path.relative(root,top) && meta &&
    path.isAbsolute(meta) && !rest.length && oid.test(head) &&
    (branch==='HEAD' || branch?.startsWith('refs/heads/')),repoMessage);
  const dir=inspect(meta);
  check(dir?.isDirectory(),repoMessage);
  for(const name of ['index.lock','MERGE_HEAD','rebase-merge','rebase-apply','REVERT_HEAD','CHERRY_PICK_HEAD','sequencer'])
    check(!inspect(path.join(meta,name)),'Git 正在写入或处理合并、变基等操作，请完成后重试。');
  if(branchOperation) for(const name of ['HEAD.lock','BISECT_START','REBASE_HEAD','SQUASH_MSG'])
    check(!inspect(path.join(meta,name)),'Git 分支正在写入、二分查找或整理提交，请完成后重试。');
  return {head,branch,stamp:digest([top,meta,String(folder.dev),String(folder.ino),String(dir.dev),String(dir.ino)])};
}

function compareBase(root,base) {
  const current=requireEditRepo(root);
  check(base?.stamp===current.stamp && base.branch===current.branch && oid.test(base.head),
    '编辑期间仓库或分支已变化，请先核对。');
  return current;
}

export function checkEditBase(root,base) {
  const current=compareBase(root,base);
  if(current.head!==base.head) git(root,['merge-base','--is-ancestor',base.head,current.head],
    {message:'原提交已不在当前分支历史中，请先核对。'});
  return current;
}

function group(root,files) {
  check(Array.isArray(files) && files.length,'请选择同一批编辑的文件。');
  const seen=new Set(),exists=new Set();
  for(const file of files) {
    check(typeof file==='string' && file && !seen.has(file.toLowerCase()),'编辑文件无效或重复。');
    seen.add(file.toLowerCase());
    const parts=file.split('/');
    let target=root;
    for(const [i,part] of parts.entries()) {
      check(part && !/[\p{Cc}<>:"\\|?*]|[. ]$|^\.git$/iu.test(part),'编辑路径必须是仓库内的普通文件。');
      target=path.join(target,part);
      const st=inspect(target);
      if(!st) continue;
      if(i<parts.length-1) {
        check(st.isDirectory() && !inspect(path.join(target,'.git')),'编辑路径穿过链接或嵌套 Git 仓库。');
      } else {
        check(st.isFile() && st.nlink===1n,'编辑目标不能是目录或链接。');
        exists.add(file);
      }
    }
  }
  return exists;
}

export function inspectEditVersion(root,file) {
  const base=requireEditRepo(root);
  group(root,[file]);
  const spec=':(literal)'+file;
  const entry=git(root,['ls-tree','-z','--full-tree',base.head,'--',spec]);
  const tracked=/^100(?:644|755) blob [a-f0-9]+\t/.test(entry) &&
    entry.slice(entry.indexOf('\t')+1)===file+'\0';
  const lastCommit=tracked?git(root,['log','-1','--no-notes','--no-show-signature',
    '--format=%H',base.head,'--',spec]).trimEnd():null;
  check(!tracked || oid.test(lastCommit),'无法核对最近一次文件提交。');
  check(compareBase(root,base).head===base.head,'核对时有新的提交，请重试。');
  return {head:base.head,tracked,lastCommit};
}

function staged(root,specs=[]) {
  // A user's git add -N of an empty file otherwise looks like an ordinary
  // tracked empty blob to ls-files and is invisible to diff --cached.
  return git(root,['diff','--cached','--ita-visible-in-index',...diffOptions,'--ignore-submodules=none','HEAD','--',...specs])
    .split('\0').filter(Boolean);
}

export function checkEditIndex(root,files) {
  requireEditRepo(root);
  group(root,files);
  const allowed=new Set(files);
  check(staged(root).every(f=>allowed.has(f)),'暂存区有本组以外的改动，请勿一并提交。');
}

function checkClean(root,files,base) {
  const exists=group(root,files);
  const specs=files.map(file=>':(literal,icase)'+file);
  check(!staged(root,specs).length,'所选文件已有暂存的改动，请先核对提交范围。未修改暂存区。');
  // Diff/status can skip files based on cached mtime or index flags. Require
  // ordinary stage-0 entries and compare the actual worktree blobs with them.
  const entries=git(root,['ls-files','-v','--stage','-z','--',...specs]).split('\0').filter(Boolean);
  const tracked=new Map();
  for(const line of entries) {
    const match=/^H 100(644|755) ([a-f0-9]+) 0\t(.+)$/.exec(line);
    check(match && exists.has(match[3]),'文件已删除、大小写不符、被跳过检查或不是普通文件，请先核对。');
    if(process.platform!=='win32')
      check(!!(inspect(path.join(root,match[3])).mode & 0o100n)===(match[1]==='755'),cleanMessage);
    tracked.set(match[3],match[2]);
  }
  check(exists.size===tracked.size,'所选文件中有 Git 未跟踪的现有文件，请先核对。未修改暂存区。');
  const added=files.filter(f=>!tracked.has(f));
  if(added.length) check(git(root,['check-ignore','--',...added],{acceptOne:true})===null,
    '文件路径被 Git 忽略，无法核对交付。');
  const attrs=git(root,['check-attr','-z','--all','--',...files]).split('\0');
  for(let i=1;i<attrs.length;i+=3)
    check(attrs[i]!=='filter','文件使用自定义 Git 过滤器，不能自动核对。');
  if(tracked.size) {
    const names=[...tracked.keys()];
    // hash-object applies clean conversions without loading the index. With
    // autocrlf it can normalize CRLF already stored verbatim in an older blob.
    const hashes=git(root,['hash-object','--',...names]).trimEnd().split(/\r?\n/);
    check(hashes.length===names.length,cleanMessage);
    const mismatches=names.filter((f,i)=>hashes[i]!==tracked.get(f));
    if(mismatches.length) {
      // A clean diff alone may rely on cached timestamps. Also require
      // byte-for-byte equality with every mismatched stage-0 blob.
      const raw=git(root,['hash-object','--no-filters','--',...mismatches]).trimEnd().split(/\r?\n/);
      check(raw.length===mismatches.length && mismatches.every((f,i)=>raw[i]===tracked.get(f)),cleanMessage);
      check(!git(root,['diff',...diffOptions,'--',...mismatches.map(f=>':(literal)'+f)]),cleanMessage);
    }
  }
  check(compareBase(root,base).head===base.head,'核对时有新的提交，请重试。');
}

const fileProof=files=>digest([...files].sort());
export function createEditBase(root,files) {
  const base=requireEditRepo(root);
  checkClean(root,files,base);
  return {...base,files:fileProof(files)};
}

// Validate all active files against the same history before advancing the
// cursor. Only the paths actually handed over must have clean working copies.
export function verifyEditBatch(root,base,files,{grants=[],release=[],manual=false}={}) {
  const current=compareBase(root,base);
  check(Array.isArray(files) && base.files===fileProof(files),'请整组释放已申请的文件。');
  check(release.every(f=>files.includes(f)),'核对路径超出编辑范围。');
  const remaining=files.filter(f=>!release.includes(f));
  if(remaining.length) group(root,remaining);
  if(release.length) checkClean(root,release,current);
  const grantError='提交权基线已变化，或文件在领取提交权之前已有提交，请人工核对。';
  const heads=new Map();
  for(const {file,head} of grants) {
    check(files.includes(file) && !heads.has(file) && oid.test(head),grantError);
    heads.set(file,head);
  }
  const changes=[],cursor={...current,files:fileProof(remaining)};
  if(current.head===base.head) {
    check(grants.every(g=>g.head===base.head),grantError);
    return {changes,cursor};
  }
  const allowed=new Set(files.map(f=>f.toLowerCase())),seen=new Set();
  for(const {id,files:changed} of editHistory(root,base.head,current.head)) {
    seen.add(id);
    if(!changed.some(f=>allowed.has(f.toLowerCase()))) continue;
    check(changed.every(f=>files.includes(f)),'提交混入本组以外的路径，无法确认改动归属。');
    for(const f of changed) {
      const head=heads.get(f);
      check(head || manual,'文件尚未申请提交权，请在工作台手动核对。');
      // Walking newest first. The grant must precede this commit, including
      // when another file in the same commit was authorized earlier.
      check(!seen.has(head),grantError);
    }
    changes.push({id,files:changed});
  }
  check(grants.every(g=>g.head===base.head || seen.has(g.head)),grantError);
  check(compareBase(root,base).head===current.head,'核对时有新的提交，请重试。');
  return {changes:changes.reverse(),cursor};
}

// Newest first. An extra NUL marks each commit even if it changed no paths.
// Verify every parent including the last hop to the original baseline.
export function editHistory(root,base,tip) {
  check(oid.test(base) && oid.test(tip),'无效的提交范围。');
  const fields=git(root,['log','--no-notes','--no-show-signature','--first-parent','--max-count=512',
    '--format=%x00%H%x00%P',...diffOptions,'--ignore-submodules=none',base+'..'+tip,'--']).split('\0');
  const commits=[];
  let next=tip;
  for(let i=0;i<fields.length-1;) {
    const marker=fields[i++],id=fields[i++],parent=fields[i++];
    check(marker==='' && id===next && oid.test(parent),'提交历史发生分叉、合并或重写，无法核对归属。');
    next=parent;
    const files=[];
    while(fields[i]) files.push(fields[i++]);
    if(files.length) {
      check(files[0].startsWith('\n'),'Git 变更路径格式无法核对。');
      files[0]=files[0].slice(1);
    }
    commits.push({id,files});
  }
  check(next===base,'无法完整追溯至原始提交，请核对历史或提交数量。');
  return commits;
}

export function verifyEditRelease(root,base,files,gitHead) {
  const grants=gitHead===undefined?[]:files.map(file=>({file,head:gitHead}));
  const {changes}=verifyEditBatch(root,base,files,{grants,release:files,manual:gitHead===undefined});
  return {commits:changes.map(c=>c.id)};
}

export function verifyEditCheckpoint(root,base,files,gitHead) {
  check(oid.test(gitHead),'缺少提交权基线。');
  const grants=files.map(file=>({file,head:gitHead}));
  const {changes}=verifyEditBatch(root,base,files,{grants});
  check(changes.length,'没有新的本组提交，未登记存档。');
  return changes.map(c=>c.id);
}
