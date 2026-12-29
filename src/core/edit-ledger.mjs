import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,randomBytes} from 'node:crypto';
import {check} from './errors.mjs';
import {writerRoot,contains,checkWriter,isExecution,seatLock} from './round-executions.mjs';
import {requireEditRepo,createEditBase,checkEditBase,verifyEditBatch} from './edit-git.mjs';

const fold=s=>s.toLowerCase();
const quote=s=>"'"+s.replaceAll("'","''")+"'";
const tool=path.join(import.meta.dirname,'yt.mjs');
const modeName=mode=>mode==='strict'?'严格':'常规';
export const handoverNotice=' 存在未交接文件，请在编辑权页核对。';

export function localPath(value) {
  return typeof value==='string' && value===value.trim() && path.isAbsolute(value) &&
    !/^[\\/]{2}|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) &&
    (process.platform!=='win32' || /^[A-Za-z]:[\\/][^:]*$/.test(value));
}

export function planEdits(mode,targetRepo) {
  check(['normal','strict'].includes(mode),'请选择常规或严格协作编辑。');
  check(targetRepo===undefined || targetRepo==='' || localPath(targetRepo),'目标仓库须为本机 Git 根目录的完整绝对路径。');
  check(fs.statSync(tool,{throwIfNoEntry:false})?.isFile(),'缺少协作编辑命令，请检查程序目录。');
  const token=randomBytes(32).toString('hex');
  return {mode,token,targetRepo:targetRepo||undefined};
}

function guidance(edit,root,nativeReview,harness) {
  const prefix='& '+quote(process.execPath)+' '+quote(tool)+' --task '+edit.token;
  const git='git -C '+quote(root);
  return '本轮协作编辑（'+modeName(edit.mode)+'）。目标仓库为 '+root+'。编辑权、提交和交付路径均相对此目录。'+
    '原会话目录和原生权限不变。'+
    (nativeReview?'已选圆桌审批。命令工作目录始终保持原会话目录，包括调用圆桌 CLI 时。不要切换到目标仓库或其子目录，否则审批可能只出现在原窗口。文件工具和读写命令使用目标仓库内的绝对路径，Git 使用下方 git -C 写法。':
      '修改文件时使用目标仓库内的绝对路径，或在目标仓库根目录运行工具。')+
    'PowerShell 命令前缀仅本次有效，不要转发或写入文件。\n'+prefix+
    (harness==='codex'?'\nCodex 的圆桌协作命令使用加密临时通道。使用上述前缀时保留原会话目录和默认沙箱，不申请提权。通道失败即停报，不重试。文件和 Git 操作仍遵循原生权限。':'')+
    '\n每条命令单独运行。先在前缀后加 locks 检查接入。默认只读，读文件无需申请。写入前加 edit 路径... 一次申请同批相对文件，成功后重读最新内容。冲突立即返回，不要持锁等待、轮询或绕过检查。'+
    (edit.mode==='strict'?"\n严格模式优先用原生文件工具。PowerShell 重读用 Get-Content -LiteralPath '文件绝对路径' -Raw。仅当任务允许追加整行且编码匹配时，可用 Add-Content -LiteralPath '文件绝对路径' -Value '文本'。使用字面量，勿用 .NET 表达式、管道或重定向。":'')+
    '\n在任务授权内自行决定提交时机。用 commit 路径... 只领要提交的文件，可选同批部分路径。按需 '+git+' add -- 指定路径，再 '+git+' commit --only -m "说明" -- 指定路径。'+
    '中途提交后用 checkpoint 路径... 登记存档，只交还指定文件的 Git 提交权，保留编辑权。下次提交重新领取提交权。'+
    '用 release 路径... 核对并交接，可单独交接同批某个文件，未改也要释放。禁止全量暂存、合并、推送、代提他人改动。命令失败或缺少授权时停下报告。';
}

// Workspace-relative ordinary files only. Revalidate on every operation,
// including delete/rename and release. A missing leaf may be a new file.
export function fileName(root,value,toolDir) {
  check(typeof value==='string' && value.length>0 && value.length<=1024 && value===value.trim() &&
    !/^[\\/]{2}/.test(value) && !value.split(/[\\/]/).includes('..'),'请使用仓库内的普通文件路径。');
  if(toolDir) {
    // Only the CLI interprets paths relative to the approved root. Native
    // edits are relative to the tool's actual cwd, even for identical names.
    check(path.isAbsolute(value)?localPath(value):!value.includes(':'),'工具路径无法核实。');
    const full=path.resolve(toolDir,value);
    check(contains(root,full),'写入目标不在本轮目标仓库中，请使用仓库内的绝对路径。');
    value=path.relative(root,full);
  }
  const parts=value.replace(/^\.[\\/]/,'').split(/[\\/]/);
  check(!parts[0].startsWith('-'),'文件路径不能以选项开头。');
  let full=root;
  for(const [i,p] of parts.entries()) {
    check(p && !/[\p{Cc}\p{Zl}\p{Zp}<>:"|?*]|[. ]$/u.test(p) &&
      !/^(?:\.git|git~\d+|con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(p),
      '不能使用 Git 元数据、设备名、通配符或目录跳转。');
    full=path.join(full,p);
    const stat=fs.lstatSync(full,{throwIfNoEntry:false});
    if(!stat) continue;
    check(!stat.isSymbolicLink() && (i===parts.length-1?stat.isFile() && stat.nlink===1:stat.isDirectory()) &&
      path.relative(full,fs.realpathSync.native(full))==='','文件必须是普通文件，目录不能使用链接或路径别名。');
  }
  return parts.join('/');
}
function paths(root,files,toolDir) {
  check(Array.isArray(files) && files.length && files.length<=64,'请指定 1 至 64 个文件。');
  const result=files.map(f=>fileName(root,f,toolDir));
  const names=result.map(fold);
  check(!names.some((a,i)=>names.some((b,j)=>i!==j && (a===b || a.startsWith(b+'/')))),
    '文件清单有重复或文件与目录相互冲突。');
  return result;
}
const owns=(group,file)=>group.files.some(f=>fold(f)===fold(file));
const overlaps=(group,file)=>group.files.some(other=>fold(file)===fold(other) ||
  fold(file).startsWith(fold(other)+'/') || fold(other).startsWith(fold(file)+'/'));
// Older outstanding rows have one grant for the whole group. Never invent a
// grant for a file while restoring an interrupted task.
const grants=g=>g.grants??(g.git?g.files.map(file=>({file,head:g.gitHead})):[]);
const baseline=g=>g.cursor??(g.commits?.length?{...g.base,head:g.commits.at(-1)}:g.base);
function summary(g) {
  const gitFiles=g.done?[]:grants(g).map(r=>r.file),commits=g.commits??[];
  return {id:g.id,files:g.files,label:g.label,mode:g.mode,commits,gitFiles,
    phase:g.done?(commits.length?'已提交并释放':'未改动，已释放'):
      g.problem || (gitFiles.length?'持有 Git 提交权':commits.length?'已存档，继续编辑':'编辑中')};
}

// Capture one continuous first-parent interval for every active path. A
// combined A+B commit can back two separate checkpoints or handovers.
function verifyFiles(g,selected,release,manual=false) {
  check(writerRoot({cwd:g.root}).stamp===g.stamp,'原工作区已变化，未释放。');
  paths(g.root,g.files);
  const rights=grants(g);
  if(!release) check(selected.every(f=>rights.some(r=>r.file===f)),'请先领取指定文件的 Git 提交权并完成一次提交。');
  const {changes,cursor}=verifyEditBatch(g.root,baseline(g),g.files,
    {grants:rights,release:release?selected:[],manual});
  const pending=r=>r.pending || changes.some(c=>c.files.includes(r.file));
  if(!release) check(rights.some(r=>selected.includes(r.file) && pending(r)),'没有新的指定文件提交，未登记存档。');
  const evidence=[...(g.evidence??(g.commits??[]).map(id=>({id,files:g.files}))),...changes];
  const project=files=>{
    const records=evidence.filter(c=>c.files.some(f=>files.includes(f)));
    return {...g,files,evidence:records,commits:records.map(c=>c.id),git:undefined,gitHead:undefined,problem:undefined};
  };
  const remaining=release?g.files.filter(f=>!selected.includes(f)):g.files;
  const active=remaining.length?{...project(remaining),cursor,
    grants:rights.filter(r=>!selected.includes(r.file)).map(r=>({...r,head:cursor.head,pending:pending(r)}))}:undefined;
  const done=release?{...project(selected),id:active?randomUUID():g.id,done:true,grants:[]}:undefined;
  return {active,done};
}

// Only the desktop core writes this SQLite database. Claims are atomic.
// Partial handovers split off a history row in the same transaction.
// Git calls are read-only. Claims survive lost receipts,
// restart, closed tabs and skipped turns independently of chat history.
export class EditLedger {
  constructor(db,notify) {
    this.db=db;
    this.notify=notify;
    db.exec('CREATE TABLE IF NOT EXISTS edit_groups(id TEXT PRIMARY KEY,peer TEXT NOT NULL,done INTEGER NOT NULL,data TEXT NOT NULL CHECK(json_valid(data)));'+
      'CREATE INDEX IF NOT EXISTS edit_state ON edit_groups(done,peer)');
  }
  open() {
    return this.db.prepare('SELECT data FROM edit_groups WHERE done=0').all().map(r=>JSON.parse(r.data));
  }
  rows(t,running) {
    if(!t) return [];
    const active=this.open().filter(g=>g.peer===t.peer);
    const history=this.db.prepare('SELECT data FROM edit_groups WHERE done=1 AND peer=? ORDER BY rowid DESC LIMIT 40')
      .all(t.peer).map(r=>JSON.parse(r.data));
    return [...active,...history].map(g=>{
      const row={...summary(g),root:g.root,inputNumber:g.inputNumber,done:!!g.done};
      const pending=t.executions?.some(p=>p.messageId===g.task);
      row.canCheck=!g.done && !pending && !running.has(g.task);
      if(!g.done && !running.has(g.task) && !g.problem)
        row.phase=pending?'等待核对原会话':'待核对文件与提交';
      return row;
    });
  }
  // A managed task can join an already managed, live workspace only after
  // another runner has actually received a matching PreToolUse checkpoint.
  preview(item,route,plan,peer,unresolved,running,queuedBehind) {
    const edit=plan.edit;
    const verified=new Map();
    const ready=id=>{
      const h=running.get(id)?.hooks;
      return h?.active && h.edit?.bound && !h.problem;
    };
    const target=edit?.targetRepo?{cwd:edit.targetRepo}:item;
    const writer=checkWriter(target,route,unresolved,plan.writer,ticket=>{
      if(!edit || !ticket.editMode) return false;
      if(ticket.peer!==peer) {
        const run=running.get(ticket.messageId);
        check(edit.mode==='strict' && ticket.editMode==='strict',
          '另一张桌正在使用此仓库。跨桌并行须双方都启用严格协作编辑。');
        check(run?.pending===ticket && run.hooks?.job===ticket && ready(ticket.messageId),
          '另一张桌的写前检查尚未就绪或回执待核对，请先在原桌核实。');
        verified.set(ticket.messageId,ticket.peer);
        return true;
      }
      check(ticket.editMode===edit.mode,'相同工作区的并行任务须选择相同的协作编辑策略。');
      check(ready(ticket.messageId),'相同工作区的前一席尚未核实写前检查。请等待其运行 locks，或先核对原任务。');
      return true;
    });
    check(!edit || writer,'独立只读接续不能申请协作编辑。');
    if(!writer) return;
    // Only a preview on the same session may wait behind an active grant.
    // Dispatch must recheck without this exception after handover.
    const previous=queuedBehind && running.get(queuedBehind)?.pending;
    for(const g of this.open()) {
      if(!contains(writer.root,g.root) && !contains(g.root,writer.root)) continue;
      if(previous && g.task===previous.messageId && g.peer===previous.peer && g.peer!==peer &&
        seatLock(previous.item)===seatLock(item) && ready(g.task)) continue;
      check(edit && g.mode===edit.mode && g.stamp===writer.stamp &&
        (g.peer===peer?ready(g.task):verified.has(g.task) && verified.get(g.task)===g.peer),
        '工作区还有未交接的编辑权，请回原桌核对文件与提交。');
    }
    if(edit) {
      const origin=writerRoot(item);
      check(!edit.origin || edit.origin.stamp===origin.stamp,'原会话目录已变化，请重新预览。');
      check(localPath(writer.root),'无法核实本机目标仓库。');
      const repo=requireEditRepo(writer.root);
      if(edit.repo) check(repo.stamp===edit.repo.stamp && repo.head===edit.repo.head &&
        repo.branch===edit.repo.branch,'预览后仓库或分支已变化，请重新预览。');
      else edit.repo=repo;
      edit.origin=origin;
      edit.rule=guidance(edit,writer.root,plan.nativeReview,item.harness);
    }
    plan.writer=writer;
  }
  // An explicit copy uses exclusive create, but a new file can already have
  // an outstanding edit grant even when no directory entry exists yet.
  checkCopy(file,peer,unresolved,batches) {
    const target=path.join(fs.realpathSync.native(path.dirname(file)),path.basename(file));
    for(const g of this.open()) {
      if(!contains(g.root,target)) continue;
      check(!overlaps(g,path.relative(g.root,target).split(path.sep).join('/')),
        '目标路径有未交接的编辑权，未复制。请先在原桌核对。');
    }
    for(const {ticket} of unresolved.values()) {
      if(!isExecution(ticket.work) || ticket.route==='exec') continue;
      const writer=ticket.writer??writerRoot(ticket.item);
      check(!contains(writer.root,target),'目标工作区仍有执行任务或待核对回执，未复制。');
    }
    batches.checkCopy(target,peer);
  }
  bind(job,plan,label) {
    const {writer,editMode:mode,messageId:task,peer}=job;
    const {root,stamp}=writer;
    const live=()=>{
      check(writerRoot(job.item).stamp===plan.origin.stamp,'原会话目录已变化，已停止本次编辑。');
      check(writerRoot({cwd:plan.targetRepo||job.item.cwd}).stamp===stamp,'目标仓库已变化，已停止本次编辑。');
      return this.open().filter(g=>g.stamp===stamp);
    };
    const command=(op,args)=>{
      const all=live();
      check(Array.isArray(args),'文件参数错误。');
      if(op==='locks') {
        check(!args.length,'locks 不接收路径。');
        return {root,locks:all.filter(g=>g.peer===peer).map(g=>({...summary(g),mine:g.task===task}))};
      }
      const mine=all.filter(g=>g.peer===peer && g.task===task);
      if(op==='release' && args.length===1 && args[0]==='--all') return this.release(mine);
      const files=paths(root,args);
      const group=mine.find(g=>files.every(f=>owns(g,f)));
      if(op==='edit') {
        if(group) return {group:summary(group),note:'已持有所列文件，请核对最新内容。'};
        for(const g of all) {
          const overlap=files.find(a=>overlaps(g,a));
          check(!overlap,(overlap??'文件')+' 已由'+(g.peer===peer?g.label:'其他任务')+'占用，整组未申请。请勿持锁等待。');
        }
        const base=createEditBase(root,files);
        check(base.stamp===plan.repo.stamp && base.branch===plan.repo.branch,'仓库或分支已变化。');
        const row={id:randomUUID(),peer,task,inputNumber:job.inputNumber,label,root,stamp,mode,files,base,batchId:plan.batchId};
        this.db.prepare('INSERT INTO edit_groups VALUES(?,?,0,?)').run(row.id,peer,JSON.stringify(row));
        this.notify();
        return {group:summary(row),note:'申请成功。请重新读取文件，完成后核对释放。'};
      }
      check(group,'请指定本人同批申请的文件。用 locks 核对。');
      const selected=group.files.filter(f=>files.some(item=>fold(item)===fold(f)));
      if(op==='release') {
        const {active,done}=verifyFiles(group,selected,true);
        if(active) this.save([active],[done]);
        else this.save([done]);
        return {released:[summary(done)]};
      }
      if(op==='checkpoint') {
        const {active:next}=verifyFiles(group,selected,false);
        this.save([next]);
        return {group:summary(next),note:'已登记存档并交还指定文件的 Git 提交权。编辑权保留，下一次提交前重新领取提交权。'};
      }
      check(op==='commit','未知的编辑操作。');
      const rights=grants(group);
      const {cursor}=verifyEditBatch(root,baseline(group),group.files,{grants:rights});
      const added=selected.filter(file=>!rights.some(r=>r.file===file));
      if(added.length) {
        group.grants=[...rights,...added.map(file=>({file,head:cursor.head}))];
        this.save([group]);
      }
      return {group:summary(group),note:'已取得指定文件提交权，尚未提交。请用 git commit --only 显式指定路径。中途存档用 checkpoint，完成交接用 release。'};
    };
    const guard=({op,files,cwd,gitDir})=>{
      const all=live();
      check(localPath(cwd),'写前检查缺少工具的实际目录，请核对新版钩子。');
      const actual=writerRoot({cwd});
      if(op==='cli') return;
      if(op==='unknown') {
        check(mode==='normal','严格协作无法确认命令写入范围，已拒绝。请使用明确文件工具或单独安排执行。');
        check(actual.stamp===stamp,'无法判断命令的写入范围，请在目标仓库根目录运行。');
        return;
      }
      check(['write','git','commit'].includes(op),'共享编辑禁止全量暂存、仓库改写或无法核对的写操作。');
      const mine=all.filter(g=>g.peer===peer && g.task===task);
      if(op==='write') {
        const groups=new Set();
        for(const file of paths(root,files,actual.root)) {
          const group=mine.find(g=>owns(g,file));
          check(group,'未获得 '+file+' 的编辑权。请先用本轮 edit 命令一次申请所有目标，再重读文件。');
          groups.add(group);
        }
        for(const g of groups) checkEditBase(root,baseline(g));
        return;
      }
      let gitRoot=actual;
      if(gitDir!==undefined) {
        check(typeof gitDir==='string' && gitDir && (path.isAbsolute(gitDir)?localPath(gitDir):!gitDir.includes(':')),
          '无法核实 Git 工作目录。');
        gitRoot=writerRoot({cwd:path.resolve(cwd,gitDir)});
      }
      check(gitRoot.stamp===stamp,'Git 操作必须在本轮目标仓库根目录执行，或使用 git -C 指定该目录。');
      check(Array.isArray(files) && files.length,'请用 git commit --only -m "说明" -- 指定路径，禁止提交整个暂存区。');
      const targets=paths(root,files,root);
      const owner=mine.find(g=>targets.every(f=>grants(g).some(r=>fold(r.file)===fold(f))));
      check(owner,'暂存或提交前请用本轮 commit 命令申请同批指定文件的提交权。');
      checkEditBase(root,baseline(owner));
    };
    return {token:plan.token,command,guard};
  }
  save(groups,history=[]) {
    if(!groups.length) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const write=this.db.prepare('UPDATE edit_groups SET done=?,data=? WHERE id=? AND done=0');
      for(const g of groups) check(write.run(g.done?1:0,JSON.stringify(g),g.id).changes===1,'编辑记录已变化。');
      for(const g of history) this.db.prepare('INSERT INTO edit_groups VALUES(?,?,1,?)').run(g.id,g.peer,JSON.stringify(g));
      this.db.exec('COMMIT');
    } catch(e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.notify();
  }
  release(groups,manual=false) {
    const done=groups.map(g=>verifyFiles(g,g.files,true,manual).done);
    this.save(done);
    return {released:done.map(summary)};
  }
  finish(job) {
    if(!job.editMode) return '';
    const groups=this.open().filter(g=>g.task===job.messageId && g.peer===job.peer);
    const checked=groups.map(g=>{
      try {return verifyFiles(g,g.files,true).done;}
      catch(e) {return {...g,problem:'待核对 · '+(e.code==='INVALID'?e.message:'文件或 Git 状态无法确认')};}
    });
    this.save(checked);
    return checked.some(g=>!g.done)?handoverNotice:'';
  }
  recheck(t,c,running) {
    const group=this.open().find(g=>g.id===c.editId && g.peer===t.peer);
    check(group && c.confirmed===true,'请确认当前桌要核对的编辑记录。');
    check(!running.has(group.task) && !t.executions?.some(p=>p.messageId===group.task),'请先核对对应的原生回执。');
    this.release([group],true);
  }
}
