import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {requireEditRepo,createEditBase,checkEditBase,checkEditIndex,verifyEditRelease,
  verifyEditBatch,inspectEditVersion} from '../src/core/edit-git.mjs';

// Every Git write in this suite is a simulated editor in a disposable repo.
function repo(t) {
  const parent=path.resolve(import.meta.dirname,'../artifacts/tests');
  fs.mkdirSync(parent,{recursive:true});
  const root=fs.mkdtempSync(path.join(parent,'git 核对-'));
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(root)),fs.realpathSync.native(parent));
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
  });
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(root,'no-user-config')});
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','user.name=Tester',
    '-c','user.email=local@example.invalid',...args],{cwd:root,env,windowsHide:true,encoding:'utf8'}).trimEnd();
  const write=(name,bytes)=>fs.writeFileSync(path.join(root,name),bytes);
  git('init','-q','-b','main');
  git('config','core.autocrlf','false');
  assert.throws(()=>requireEditRepo(root),/初始提交/);
  write('A','first');write('B','second');write('A[1]','bracket');write('A1','unrelated');
  write('.gitignore','*.cache\n');
  git('add','--','A','B','A[1]','A1','.gitignore');
  git('commit','-qm','initial');
  return {root,git,write,head:()=>git('rev-parse','HEAD')};
}

test('同组可先后提交，跨组改动和空提交不记入，未修改时直接核对',t=>{
  const {root,git,write,head}=repo(t);
  const files=['A','新文件.md'];
  const base=JSON.parse(JSON.stringify(createEditBase(root,files)));
  assert.deepEqual(verifyEditRelease(root,base,[...files].reverse()),{commits:[]});
  assert.throws(()=>verifyEditRelease(root,base,files,'0'.repeat(40)),/提交权基线/);
  assert.throws(()=>verifyEditRelease(root,base,['A']),/整组/);
  write('B','new');git('commit','-qm','other','--','B');
  const gitHead=head();
  assert.equal(checkEditBase(root,base).head,gitHead);
  write('A','next');write('新文件.md','第三行');
  assert.throws(()=>verifyEditRelease(root,base,files),/未跟踪/);
  git('add','--',...files);
  checkEditIndex(root,files);
  assert.throws(()=>verifyEditRelease(root,base,files),/暂存/);
  git('commit','-qm','add file');
  const first=head();
  git('commit','--allow-empty','-qm','empty');
  fs.unlinkSync(path.join(root,'A'));
  assert.throws(()=>verifyEditRelease(root,base,files),/删除/);
  git('commit','-qm','remove','--','A');
  assert.deepEqual(verifyEditRelease(root,base,files,gitHead),{commits:[first,head()]});
  assert.throws(()=>verifyEditRelease(root,base,files,first),/领取提交权之前/);
  assert.throws(()=>verifyEditRelease(root,base,files,head()),/领取提交权之前/);
  assert.throws(()=>verifyEditRelease(root,base,files,'0'.repeat(40)),/提交权基线/);
  write('新文件.md','changed');
  assert.throws(()=>verifyEditRelease(root,base,files),/未提交/);
});

test('预存的暂存项不丢失，拒绝整批夹带、跳过检查和未提交改动',t=>{
  const {root,git,write,head}=repo(t);
  write('B','user staged');git('add','--','B');
  write('B','user unstaged');
  const index=path.join(root,'.git','index'),prior=fs.readFileSync(index);
  const base=createEditBase(root,['A']);
  assert.throws(()=>createEditBase(root,['B']),/暂存/);
  assert.throws(()=>checkEditIndex(root,['A']),/本组以外/);
  assert.deepEqual(fs.readFileSync(index),prior);
  write('A','edited');git('commit','-qm','only A','--only','--','A');
  assert.deepEqual(verifyEditRelease(root,base,['A'],base.head),{commits:[head()]});
  assert.equal(git('show',':B'),'user staged');
  assert.equal(fs.readFileSync(path.join(root,'B'),'utf8'),'user unstaged');
  const next=createEditBase(root,['A']);
  write('A','another');git('add','--','A');git('commit','-qm','mixed');
  assert.throws(()=>verifyEditRelease(root,next,['A']),/混入/);
  git('update-index','--assume-unchanged','--','B');
  assert.throws(()=>createEditBase(root,['B']),/被跳过/);
});

test('已按 CRLF 提交的文件在自动换行环境下可领权、提交和交接，真实改动仍拦截',t=>{
  const {root,git,write,head}=repo(t);
  const files=['A[1]','B'];
  write('A[1]','first\r\n');write('B','second\n');
  git('commit','--only','-qm','seed different endings','--',...files);
  git('config','core.autocrlf','true');
  fs.unlinkSync(path.join(root,'B'));
  git('restore','--worktree','--','B');
  assert.equal(fs.readFileSync(path.join(root,'B'),'utf8'),'second\r\n');
  const blob=git('rev-parse',':A[1]');
  assert.equal(git('hash-object','--no-filters','--','A[1]'),blob);
  assert.notEqual(git('hash-object','--','A[1]'),blob);
  assert.equal(git('status','--porcelain'),'');
  const index=path.join(root,'.git','index'),prior=fs.readFileSync(index);
  const base=createEditBase(root,files);
  assert.deepEqual(verifyEditRelease(root,base,files),{commits:[]});
  assert.deepEqual(fs.readFileSync(index),prior);
  write('B','modify\r\n');
  assert.throws(()=>createEditBase(root,files),/未提交/);
  write('B','second\r\n');
  write('A[1]','first\n');
  assert.throws(()=>createEditBase(root,files),/未提交/);
  write('A[1]','first\r\nnext\r\n');
  assert.throws(()=>verifyEditRelease(root,base,files,base.head),/未提交/);
  git('add','--','A[1]');
  assert.throws(()=>createEditBase(root,files),/暂存/);
  git('commit','--only','-qm','append','--','A[1]');
  assert.deepEqual(verifyEditRelease(root,base,files,base.head),{commits:[head()]});
});

test('原始字节相同但 Git 强制规范换行并报告差异时仍拒绝编辑',t=>{
  const {root,git,write}=repo(t);
  write('A','old\r\n');
  git('commit','--only','-qm','seed CRLF','--','A');
  write('.gitattributes','A text eol=lf\n');
  fs.utimesSync(path.join(root,'A'),1_700_000_000,1_700_000_000);
  assert.equal(git('hash-object','--no-filters','--','A'),git('rev-parse',':A'));
  assert.equal(git('diff','--name-only','--','A'),'A');
  assert.throws(()=>createEditBase(root,['A']),/未提交/);
});

test('按字面路径查询 HEAD 版本，不混入工作树、暂存区或嵌套仓库',t=>{
  const {root,git,write,head}=repo(t);
  const initial=head();
  write('A1','neighbor');git('commit','-qm','neighbor','--','A1');
  write('new.txt','new');git('add','--','new.txt');
  write('A[1]','dirty');
  assert.deepEqual(inspectEditVersion(root,'A[1]'),{head:head(),tracked:true,lastCommit:initial});
  assert.deepEqual(inspectEditVersion(root,'A1'),{head:head(),tracked:true,lastCommit:head()});
  assert.deepEqual(inspectEditVersion(root,'new.txt'),{head:head(),tracked:false,lastCommit:null});
  assert.deepEqual(inspectEditVersion(root,'missing'),{head:head(),tracked:false,lastCommit:null});
  git('init','-q','-b','main','nested');
  assert.throws(()=>inspectEditVersion(root,'nested/A'),/嵌套/);
  assert.throws(()=>inspectEditVersion(root,'../A'),/路径/);
  assert.equal(git('show',':new.txt'),'new');
});

test('每个文件单独核对提交权基线，拆分交接后不再认领已交出的路径',t=>{
  const {root,git,write,head}=repo(t);
  const files=['A','B'],base=createEditBase(root,files);
  const a={file:'A',head:base.head};
  write('B','unfinished');write('A','save');
  git('commit','--only','-qm','save','--','A');
  const saved=head();
  const b={file:'B',head:saved};
  assert.throws(()=>verifyEditBatch(root,base,files,{grants:[b]}),/尚未申请/);
  assert.throws(()=>verifyEditBatch(root,base,files,{grants:[{...a,head:saved},b]}),/领取提交权之前/);
  const first=verifyEditBatch(root,base,files,{grants:[a,b],release:['A']});
  assert.deepEqual(first.changes,[{id:saved,files:['A']}]);
  write('A','different seat');git('commit','--only','-qm','next seat','--','A');
  git('commit','--only','-qm','B','--','B');
  const last=verifyEditBatch(root,first.cursor,['B'],{grants:[b],release:['B']});
  assert.deepEqual(last.changes,[{id:head(),files:['B']}]);
  assert.throws(()=>verifyEditBatch(root,first.cursor,['A'],{grants:[a]}),/整组/);
});

test('同一笔修改两个文件必须各自已授权，夹带组外路径和跨越授权均不采信',t=>{
  const {root,git,write,head}=repo(t);
  const files=['A','B'],base=createEditBase(root,files);
  const a={file:'A',head:base.head};
  write('A1','another seat');git('commit','--only','-qm','another seat','--','A1');
  const b={file:'B',head:head()};
  write('A','first!');write('B','second!');
  git('commit','--only','-qm','both','--','A','B');
  assert.throws(()=>verifyEditBatch(root,base,files,{grants:[a]}),/尚未申请/);
  assert.throws(()=>verifyEditBatch(root,base,files,{grants:[a,{...b,head:head()}]}),/领取提交权之前/);
  const ok=verifyEditBatch(root,base,files,{grants:[a,b]});
  assert.deepEqual(ok.changes,[{id:head(),files:['A','B']}]);
  write('A1','foreign');write('B','mixed');
  git('commit','--only','-qm','mixed','--','A1','B');
  assert.throws(()=>verifyEditBatch(root,base,files,{grants:[a,b]}),/混入/);
});

test('忽略规则、路径边界和嵌套仓库不能绕过申请，方括号按原名处理',t=>{
  const {root,git,write}=repo(t);
  for(const file of ['..','../A','/A','D:/A','.git/config',':(glob)A*','A\\..\\B'])
    assert.throws(()=>createEditBase(root,[file]),/路径/);
  assert.throws(()=>createEditBase(root,['new.cache']),/忽略/);
  write('untracked','draft');
  assert.throws(()=>createEditBase(root,['untracked']),/未跟踪/);
  write('intent','');git('add','-N','--','intent');
  assert.throws(()=>createEditBase(root,['intent']),/暂存/);
  git('init','-q','-b','main','nested');
  assert.throws(()=>createEditBase(root,['nested/A']),/嵌套/);
  write('A1','different');git('add','--','A1');
  const base=createEditBase(root,['A[1]']);
  assert.deepEqual(verifyEditRelease(root,base,['A[1]']),{commits:[]});
  write('.gitattributes','A[[]1] filter=custom\n');
  assert.throws(()=>createEditBase(root,['A[1]']),/过滤器/);
});

test('编辑文件不能使用硬链接',t=>{
  const {root}=repo(t);
  try { fs.linkSync(path.join(root,'A'),path.join(root,'hardlink')); }
  catch(e) {
    if(['EPERM','EACCES'].includes(e.code)) return t.skip('此环境禁止创建硬链接，须本机单独验收。');
    throw e;
  }
  assert.throws(()=>createEditBase(root,['hardlink']),/链接/);
});

test('原分支或历史变化、仓库替换和 Git 环境重定向均不冒认提交',t=>{
  const {root,git,write,head}=repo(t);
  const base=createEditBase(root,['A']);
  const current=head();
  const key='GIT_DIR',old=process.env[key];
  try {
    process.env[key]=path.join(root,'not-a-repo');
    assert.equal(requireEditRepo(root).head,current);
  } finally {if(old==null) delete process.env[key];else process.env[key]=old;}
  fs.mkdirSync(path.join(root,'sub'));
  assert.throws(()=>requireEditRepo(path.join(root,'sub')),/根目录/);
  assert.throws(()=>checkEditBase(root,{...base,stamp:'changed'}),/分支/);
  git('switch','-qc','other');
  assert.throws(()=>verifyEditRelease(root,base,['A']),/分支/);
  git('switch','-q','main');
  write('A','rewritten');git('commit','--amend','-qm','other root','--','A');
  assert.throws(()=>checkEditBase(root,base),/历史/);
  assert.throws(()=>verifyEditRelease(root,base,['A']),/历史/);
});
