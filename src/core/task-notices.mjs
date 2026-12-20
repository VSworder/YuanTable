import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {check} from './errors.mjs';
import {marker,markerLimit,hookSeat,hookTranscript,pipePath,approvalDetails} from './task-hook.mjs';
import {inspectEdit} from './edit-hook.mjs';
import {writerRoot} from './round-executions.mjs';

const advisoryKinds=['board','cycle','reading'];
const advisoryGap=15000,advisoryLimit=3;

// The core exclusively owns its data directory. A single short-lived pipe
// keeps the installed hook's seat/aliases protocol unchanged. Aliases in the
// file are only a prefilter. Dispatch and proof checks are per execution.
const listeners=new Map();
class TaskListener {
  owners=new Set();
  seats=new Map();
  sockets=new Set();
  token=randomBytes(32).toString('hex');
  constructor(file) {
    this.file=file;
    this.server=net.createServer(socket=>this.accept(socket));
    this.server.maxConnections=32;
    this.ready=once(this.server,'listening');
    this.server.listen(pipePath(this.token));
    this.server.on('error',()=>{
      for(const task of this.owners) {
        task.problem='执行提醒连接异常。';
        task.close();
        task.notify();
      }
    });
  }
  publish() {
    const st=fs.lstatSync(this.file,{throwIfNoEntry:false});
    if(st && (!st.isFile() || st.nlink!==1)) throw Error('unexpected marker');
    // The first registration replaces any dead pipe left after a crash.
    // Once live, never overwrite or remove another owner's marker.
    if(this.registration && (st?.size!==this.registration.length ||
      fs.readFileSync(this.file,'utf8')!==this.registration)) throw Error('marker changed');
    if(!this.seats.size) {
      if(this.registration) fs.unlinkSync(this.file);
      this.registration=null;
      return;
    }
    const [seat,...aliases]=this.seats.keys();
    let until=0;
    for(const task of this.seats.values()) until=Math.max(until,task.until);
    const guarded=[...this.seats].filter(([,task])=>task.edit).map(([key])=>key);
    const approvals=Object.fromEntries([...this.seats].filter(([key,task])=>task.approval && task.approvalSeats.has(key))
      .map(([key,task])=>[key,task.approval]));
    // A fresh nonce only while a correction is pending. Never put the
    // message, its digest or the native turn proof in the shared marker.
    const steering=Object.fromEntries([...this.seats].filter(([,task])=>task.steerKey)
      .map(([key,task])=>[key,task.steerKey]));
    const registration=JSON.stringify({seat,aliases:aliases.length?aliases:undefined,token:this.token,until,
      guarded:guarded.length?guarded:undefined,approvals:Object.keys(approvals).length?approvals:undefined,
      steering:Object.keys(steering).length?steering:undefined});
    if(registration.length>markerLimit) throw Error('registration too large');
    const tmp=this.file+'.'+this.token+'.tmp';
    try {
      fs.writeFileSync(tmp,registration,{flag:'wx',mode:0o600});
      fs.renameSync(tmp,this.file);
      this.registration=registration;
    } finally { if(fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  }
  bind(task) {
    for(const seat of task.seats) if(this.seats.has(seat)) throw Error('seat busy');
    for(const seat of task.seats) this.seats.set(seat,task);
    try { this.publish(); }
    catch(e) {
      for(const seat of task.seats) this.seats.delete(seat);
      throw e;
    }
  }
  release(task) {
    this.owners.delete(task);
    if(this.seats.get(task.seat)===task) {
      for(const seat of task.seats) this.seats.delete(seat);
      try { this.publish(); }
      catch {
        task.problem='已关闭提醒连接，未能清理临时登记。';
        for(const other of this.owners) {
          other.problem='执行提醒登记异常，请人工核对回报。';
          other.notify();
        }
      }
    }
    if(this.owners.size) return;
    listeners.delete(this.file);
    if(this.server.listening) this.server.close();
    for(const socket of this.sockets) socket.destroy();
  }
  accept(socket) {
    this.sockets.add(socket);
    socket.on('error',()=>socket.destroy());
    socket.on('close',()=>this.sockets.delete(socket));
    socket.setTimeout(10000,()=>socket.destroy());
    socket.setEncoding('utf8');
    let line='';
    const request=part=>{
      line+=part;
      if(Buffer.byteLength(line)>32*1024) return socket.destroy();
      if(!line.includes('\n')) return;
      socket.pause();
      socket.off('data',request);
      let event;
      try { event=JSON.parse(line); }
      catch { return socket.end(); }
      if(event?.cli) {
        // A separate, single-task capability is in the approved prompt.
        // The shared marker alone grants no edit operations.
        const task=[...this.owners].find(h=>h.edit && h.edit.token===event.cli);
        try {
          check(task?.active && task.edit.bound && !task.problem,
            '本轮写前钩子尚未就绪，或任务已结束。请核对接入与轮次，勿直接写入。');
          const result=task.edit.command(event.op,event.files);
          return socket.end(JSON.stringify({ok:true,...result}));
        } catch(e) {
          return socket.end(JSON.stringify({ok:false,error:e.code==='INVALID'?e.message:'编辑权核对失败，请检查圆桌和工作区。'}));
        }
      }
      const task=this.seats.get(event?.seat);
      if(!task) return socket.end();
      if(event.approval) return task.requestApproval(event,socket);
      if(event.steer) return task.requestSteer(event,socket);
      if(event.edit?.op==='read') {
        // Observations cannot establish a task binding, acquire editing
        // rights, or deny a read, even when verification is unavailable.
        try {
          const {op,files,cwd}=event.edit;
          if(task.active && !task.problem && task.edit?.read && event.stop===false &&
            typeof cwd==='string' && path.isAbsolute(cwd) && Array.isArray(files) &&
            files.length===1 && typeof files[0]==='string' && files[0] &&
            (!task.edit.proof || task.edit.proof===event.proof) && task.verify(task.job,event.proof))
            task.edit.read({op,files,cwd});
        } catch {task.advisoryFailed();}
        return socket.end('ok');
      }
      if(event.edit) {
        try {
          if(!task.edit) return socket.end('ok');
          check(task.active && !task.problem,'协作编辑登记已失效，请核对圆桌。');
          // A different native turn is private. Before the first Codex
          // checkpoint its queued input may not be visible in the log yet.
          if(task.edit.proof && task.edit.proof!==event.proof) return socket.end('ok');
          if(!task.edit.proof) {
            if(!task.verify(task.job,event.proof)) {
              if(task.job.item.harness==='agy') return socket.end('ok');
              return socket.end('未能核对排队轮次，请先确认原窗口已收到圆桌任务。');
            }
            task.edit.proof=event.proof;
          }
          // The hook may have read the marker just before a redirect.
          // Stop verified writes that raced the update, even if this older
          // pre-tool callback cannot carry the correction itself.
          check(task.steerStatus!=='pending' && !task.steerUncertain,
            '本任务转向尚未确认，请核对原窗口的新指令后再操作。');
          task.edit.guard(event.edit);
          if(event.edit.op==='cli' && !task.edit.bound) {
            task.edit.bound=true;
            task.notify();
          }
          return socket.end('ok');
        } catch(e) {
          return socket.end(e.code==='INVALID'?e.message:'无法核对本次工具调用，请先检查圆桌。');
        }
      }
      let result='';
      try { result=task.consume(event); }
      catch { task.problem='未能核对执行钩子，未派发新任务。'; task.notify(); }
      socket.end(result);
    };
    socket.on('data',request);
  }
}

// No listener for normal chat, consultations or receipt recovery. Nothing
// here can run a tool, debit a budget, or count as a native reply.
export class TaskNotices {
  advisoryCount=0;
  nextAdvisory=0;
  #steering;
  constructor(dir,job,until,signal,verify,notify,edit,reviews) {
    this.edit=edit;
    if(reviews && job.item.harness==='codex' && job.route==='queue') {
      this.reviews=reviews;
      this.approval=randomBytes(16).toString('hex');
      this.reviewLife=new AbortController();
    }
    this.file=path.join(dir,marker);
    this.job=job;
    this.until=until;
    this.signal=signal;
    this.verify=verify;
    this.notify=notify;
    const s=job.item;
    this.seat=hookSeat(s.harness,s.id,s.cwd,s.file);
    this.seats=new Set([this.seat]);
    this.kind=job.work.kind;
    this.waiting=this.kind==='dispatch';
  }
  get active() {
    return this.listening && !this.signal.aborted && !this.stopped && Date.now()<this.until;
  }
  get steerKey() {
    const s=this.#steering;
    return s && !s.sent && !s.failed?s.key:undefined;
  }
  get steerStatus() {
    const s=this.#steering;
    if(s && !s.failed) return s.sent?'sent':'pending';
  }
  get steerUncertain() {return !!this.#steering?.failed;}
  // A claimed command may have left the pipe even if its ack never arrived.
  get steerClaimed() {return !!this.#steering?.claimed;}
  get canSteer() {
    return !!(this.active && !this.problem && (!this.#steering || this.#steering.sent) &&
      ['codex','agy'].includes(this.job.item.harness));
  }
  steer(text) {
    check(this.canSteer,'已有待转向指令或当前任务无法接收指令。请核对原窗口。');
    // The App records a PreToolUse denial on a single line. Preserve that
    // envelope so a denial cannot turn into a second, unrecognized input.
    check(typeof text==='string' && text.trim() && text.length<=800 &&
      !/[\p{C}\p{Zl}\p{Zp}]|--task\b/iu.test(text) &&
      !(this.edit?.token && text.includes(this.edit.token)),
      '转向指令限 1 到 800 个字符的单行文字，不能包含任务凭据或隐藏字符。');
    const previous=this.#steering,oldApproval=this.approval;
    this.#steering={key:randomBytes(16).toString('hex'),text:text.trim()};
    if(oldApproval) this.approval=randomBytes(16).toString('hex');
    try { this.listener.publish(); }
    catch {
      this.#steering=previous;
      this.approval=oldApproval;
      check(false,'未能登记转向指令，请核对原窗口与钩子连接。');
    }
    // Invalidate any in-flight PermissionRequest. A later request needs a
    // fresh card and cannot reuse an earlier allow result.
    if(this.reviewLife) {
      this.reviewLife.abort();
      this.reviewLife=new AbortController();
    }
    this.notify();
  }
  requestSteer(event,socket) {
    const s=this.#steering;
    if(!s || s.key!==event.steer || !this.seats.has(event.seat) ||
       typeof event.proof!=='string' || !/^[a-f0-9]{64}$/.test(event.proof)) return socket.end();
    const live=()=>{
      try { return this.active && !this.problem && this.#steering===s &&
        (!this.edit?.proof || this.edit.proof===event.proof) && this.verify(this.job,event.proof)===true; }
      catch { return false; }
    };
    if(!live()) return socket.end();
    // Exactly one verified callback can take this command. Concurrent tool
    // calls that saw the same pending marker must not run stale operations.
    if(s.claimed) return socket.end('hold');
    s.claimed=true;
    const finish=received=>{
      if(s.sent || s.failed) return;
      s.text=undefined;
      s.sent=received;
      s.failed=!received;
      if(this.active) {
        try { this.listener.publish(); }
        catch { this.problem='无法更新执行钩子登记，请核对原窗口。'; }
        this.notify();
      }
    };
    // An acknowledgement only proves that the hook received the text.
    // Interrupted exchanges never replay user instructions on another hook.
    socket.setTimeout(1500);
    socket.once('close',()=>finish(false));
    let ack='';
    socket.on('data',part=>{
      ack+=part;
      if(!'received\n'.startsWith(ack)) return socket.destroy();
      if(ack==='received\n') {
        if(!live() || s.failed || s.sent) return socket.destroy();
        socket.end('ok');
        finish(true);
      }
    });
    socket.write('steer:'+s.text+'\n');
    socket.resume();
  }
  setDeadline(until) {
    check(this.active && Number.isSafeInteger(until) && until>Date.now(),'执行登记已失效，不能调整等待期限。');
    const previous=this.until;
    this.until=until;
    try { this.listener.publish(); }
    catch {
      this.until=previous;
      this.problem='无法更新执行提醒期限，已停止等待，请核对原会话。';
      this.notify();
      throw Error(this.problem);
    }
  }
  // Verify the queue turn before requesting any command text. A decision
  // only flows back on the same socket. Nothing is persisted or replayed.
  requestApproval(event,socket) {
    if(!this.reviews || event.approval!==this.approval || !this.approvalSeats.has(event.seat) ||
      typeof event.proof!=='string' || !/^[a-f0-9]{64}$/.test(event.proof)) return socket.end();
    const peer=new AbortController();
    const signal=AbortSignal.any([peer.signal,this.reviewLife.signal]);
    const live=()=>{
      try {
        return !signal.aborted && !socket.destroyed && !socket.readableEnded && this.active &&
          this.steerStatus!=='pending' && !this.steerUncertain &&
          !this.problem && (!this.edit?.proof || this.edit.proof===event.proof) &&
          this.verify(this.job,event.proof)===true;
      } catch { return false; }
    };
    if(!live()) return socket.end();
    const cancel=()=>peer.abort();
    const finish=(answer='')=>{
      signal.removeEventListener('abort',finishOnAbort);
      if(!socket.destroyed && !socket.writableEnded) socket.end(answer);
    };
    const finishOnAbort=()=>finish();
    signal.addEventListener('abort',finishOnAbort,{once:true});
    socket.once('close',cancel);
    socket.once('end',cancel);
    let text='';
    socket.on('data',chunk=>{
      if(text===null) return socket.destroy();
      text+=chunk;
      if(Buffer.byteLength(text)>32*1024) return socket.destroy();
      if(!text.includes('\n')) return;
      let data;
      try { data=JSON.parse(text); }
      catch { return socket.destroy(); }
      text=null;
      if(!live()) return finish();
      const details=approvalDetails(data);
      if(!details || !this.approvalFiles.some(file=>hookSeat('codex',this.job.item.id,details.cwd,file)===event.seat)) {
        this.reviews.manual?.('无法完整核对命令或目录，请在 Codex 原窗口处理。');
        return finish();
      }
      const op=this.edit && inspectEdit('codex',{tool_name:'Bash',tool_input:{command:details.command},cwd:details.cwd});
      const guard=()=>{
        if(this.targetSeats?.has(event.seat))
          check(writerRoot({cwd:details.cwd}).stamp===this.job.writer.stamp,'目标仓库身份已变化。');
        if(op && op.op!=='read') this.edit.guard({...op,cwd:details.cwd});
      };
      const valid=()=>{
        if(!live()) return false;
        try { guard(); return true; } catch { return false; }
      };
      try { guard(); }
      catch {
        this.reviews.manual?.('命令未通过协作编辑检查，已拒绝。');
        return finish('deny');
      }
      socket.setTimeout(124000);
      Promise.resolve().then(()=>signal.aborted?null:this.reviews.offer(details,{signal,valid})).then(choice=>{
        if(!live() || (choice!=='allow' && choice!=='deny')) return finish();
        if(choice==='allow') {
          try { guard(); }
          catch {
            this.reviews.manual?.('协作编辑权限已变化，已拒绝本次命令。');
            return finish('deny');
          }
        }
        finish(choice);
      }).catch(()=>{
        finish();
        if(this.active) this.reviews.manual?.('审批连接异常，请在 Codex 原窗口核对。');
      });
    });
    socket.write('details\n');
    socket.resume();
  }
  get canRemind() {return !!(this.active && !this.sent && !this.waiting);}
  remind() {
    check(this.canRemind,'本次提醒已登记或执行已结束。');
    this.waiting=true;
    this.notify();
  }
  advisoryFailed() {
    if(this.advisoryIssue) return;
    this.advisoryIssue=true;
    this.notify();
  }
  status(done=false) {
    const s=this.#steering;
    const steering=!s?'':s.failed?' · 转向指令送达不明，未重发，请核对原窗口':
      !done && this.active?'':s.sent?' · 转向指令已交给钩子，模型是否采纳请看回报':
      ' · 转向指令未确认送达，未追加调用';
    return this.reminderStatus(done)+steering+(this.advisoryIssue?' · 同桌协作提醒异常，请用本轮 status 核对':'');
  }
  reminderStatus(done) {
    if(this.problem) return this.problem;
    if(this.stopped) return this.sent?'已返回提醒，已收到收尾信号':'已收到收尾信号，未发送提醒';
    if(done) return (this.sent?'已返回提醒。':'')+'未核实收尾钩子，请检查引擎版本、信任与加载状态。';
    if(this.sent) return '已向钩子返回提醒，等待原生回执';
    if(this.waiting) return '提醒待送达，等待下一次工具完成或推理';
    return this.observed?'钩子已响应':'等待执行钩子';
  }
  async start() {
    if(this.started || this.closed) return;
    this.started=true;
    if(!this.seat || !['task','dispatch'].includes(this.kind) || this.signal.aborted || !(this.until>Date.now())) {
      this.problem='无法绑定执行提醒。';
      return;
    }
    try {
      const file=path.join(fs.realpathSync.native(path.dirname(this.file)),marker);
      const listener=listeners.get(file)??new TaskListener(file);
      listeners.set(file,listener);
      // Reserve ownership synchronously so a neighbour finishing while we
      // wait for 'listening' cannot close the shared pipe underneath us.
      listener.owners.add(this);
      try { await listener.ready; }
      finally { this.listener=listener; }
      if(this.closed || !(this.until>Date.now())) return this.close();
      this.signal.throwIfAborted();
      // Resolve only pinned, locally discovered paths, never callback data.
      // An App profile may point to the data drive via an NTFS junction.
      const s=this.job.item;
      const variants=p=>fs.existsSync(p)?[p,fs.realpathSync.native(p)]:[p];
      const files=variants(s.file);
      for(const cwd of variants(s.cwd)) for(const file of files)
        this.seats.add(hookSeat(s.harness,s.id,cwd,file));
      // A transcript-only alias can receive write checks, never approval.
      // Bind only the exact checkout the user confirmed for this task.
      if(this.approval) {
        this.approvalFiles=files;
        if(this.edit && this.job.editMode && this.job.writer?.root) {
          const target=this.job.writer;
          check(writerRoot({cwd:target.root}).stamp===target.stamp,'无法核对目标仓库。');
          this.targetSeats=new Set(files.map(file=>hookSeat('codex',s.id,target.root,file)));
          for(const key of this.targetSeats) this.seats.add(key);
        }
        this.approvalSeats=new Set(this.seats);
      }
      if(this.edit) for(const file of files) this.seats.add(hookTranscript(s.harness,s.id,file));
      listener.bind(this);
      this.listening=true;
      this.onAbort=()=>this.close();
      this.signal.addEventListener('abort',this.onAbort,{once:true});
    } catch {
      this.problem='执行提醒未能启动，请人工核对回报。';
      this.close();
    }
  }
  consume(event) {
    if(!this.active || !this.seats.has(event?.seat) || typeof event.stop!=='boolean') return '';
    if(this.edit?.proof && this.edit.proof!==event.proof) return '';
    const soon=this.until-Date.now()<=60000;
    const due=!this.sent && !event.initial && (this.waiting || soon);
    // Poll only at existing, verified checkpoints. Leave a pending notice
    // untouched while throttled or when an ordinary reminder has priority.
    const advisory=!event.initial && !event.stop && !due && !this.problem && this.edit?.pollNotice &&
      this.advisoryCount<advisoryLimit && Date.now()>=this.nextAdvisory;
    // The first checkpoint, every actual reminder and Stop require fresh
    // evidence. Other callbacks need not parse the growing native log.
    if(this.observed && !event.stop && !due && !advisory) return '';
    try {
      if(!this.verify(this.job,event.proof)) return '';
    } catch(e) {
      // Failure of a purely advisory poll mustn't disable the write gate.
      if(!this.observed || !advisory) throw e;
      this.advisoryFailed();
      return '';
    }
    const first=!this.observed;
    this.observed=true;
    if(event.stop) {
      this.stopped=true;
      this.reviewLife?.abort();
      this.notify();
      return '';
    }
    if(due) {
      this.sent=soon && !this.waiting?'deadline':this.kind;
      this.nextAdvisory=Date.now()+advisoryGap;
      this.notify();
      return this.sent;
    }
    if(first) this.notify();
    if(advisory) {
      let kind;
      try {kind=this.edit.pollNotice();}
      catch {this.advisoryFailed();return '';}
      if(advisoryKinds.includes(kind)) {
        this.advisoryCount++;
        this.nextAdvisory=Date.now()+advisoryGap;
        return kind;
      }
    }
    return '';
  }
  close() {
    this.closed=true;
    if(this.#steering) this.#steering.text=undefined;
    this.reviewLife?.abort();
    if(this.onAbort) this.signal.removeEventListener('abort',this.onAbort);
    this.listening=false;
    this.listener?.release(this);
    this.listener=null;
  }
}
