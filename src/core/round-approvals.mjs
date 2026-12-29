import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {check} from './errors.mjs';

const lifetime=120000;
const manual='请回原窗口核对，本次不在圆桌审批。';
const plain=(s,n)=>typeof s==='string' && s.length<=n && !!s && s.trim()===s &&
  s.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);
const sensitive=(s,edit)=>edit?.token && s.includes(edit.token) ||
  /[a-f\d]{64}|\b(?:bearer\s+|sk-[\w-]{12,}|gh[pousr]_[\w-]+)|(?:password|token|api[-_]?key|secret)\s*(?:=|:|\s)\s*\S/i.test(s);

// A navigation request has no decision capability. Never copy the native
// tool arguments, file contents, paths containing secrets or rejected commands.
function locateReason(code) {
  switch(code) {
    case 'hidden': return '反重力窗口已最小化，或审批控件未完整显示。';
    case 'window': return '未找到唯一的反重力主窗口。';
    case 'route': return '未能确认反重力当前显示的是本席会话。';
    case 'busy': return '另一项审批正在核对反重力窗口。';
    case 'options': return '原窗口的审批选项与本次命令未能完整匹配。';
    case 'panel': case 'edit': return '未能核实审批选项、输入框与提交按钮属于同一张卡。';
    case 'edited': return '原审批的选项或输入已有变化，或提交按钮不可用。';
    case 'changed': case 'unstable': return '核对期间反重力窗口或审批卡发生了变化。';
    case 'uia': case 'probe': return '未能读取或核实反重力原生审批控件。';
    default: return '未能核实完整命令、工作目录或权限范围。';
  }
}
function nativeDisplay(input,job,edit) {
  const {tool,filePath}=input,cwd=job.item.cwd;
  if(job.item.harness!=='agy' || !plain(cwd,1024) || !path.isAbsolute(cwd) || sensitive(cwd,edit)) return;
  const row={nativeOnly:true,canLocate:true,cwd};
  if(['read_file','view_file','write_file','edit_file'].includes(tool) &&
      plain(filePath,1024) && path.isAbsolute(filePath) && !sensitive(filePath,edit))
    return {...row,tool,filePath,command:''};
  if(tool==='run_command') return {...row,tool:'native_tool',command:locateReason(input.reviewCode),
    ...(input.escalated===true?{escalated:true}:{})};
  return {...row,tool:'native_tool',command:'请在反重力原窗口核对操作内容和权限范围。'};
}

// Approval is an ephemeral desktop interaction. Only the exact credential
// position in our own command prefix can be masked without changing what the
// user is authorizing. Unrecognized credentials stay with the native prompt.
function display(input,job,edit) {
  const {command,cwd,tool,reason}=input;
  if(!plain(command,4096) || !plain(cwd,1024) || !path.isAbsolute(cwd) ||
      tool!==(job.item.harness==='codex'?'Bash':'run_command')) return;
  let shown=command;
  if(/--task\b/i.test(command)) {
    const prefix=edit?.rule?.split('\n').find(s=>s.startsWith('& '));
    if(!prefix || !edit.token || !prefix.endsWith('--task '+edit.token) || !command.startsWith(prefix+' ')) return;
    shown=command.replace(edit.token,'〔本轮凭据已隐藏〕');
  }
  if(sensitive(shown,edit) || sensitive(cwd,edit)) return;
  return {tool,command:shown,cwd,reason:plain(reason,512) && !sensitive(reason,edit)?reason:undefined,
    ...(input.escalated===true?{escalated:true}:{})};
}

// Preserve the original shared budget for work inside a paused discussion.
// Independent tasks can pause their own timer for at most two minutes total,
// even with overlapping cards. No other seat's clock is touched.
export function taskTimer(run,deadline,independent) {
  let start,remaining=independent?lifetime:0,timer;
  function schedule(end) {
    clearTimeout(timer);
    timer=setTimeout(()=>run.controller.abort(),Math.max(0,end-Date.now()));
    if(run.hooks?.active) {
      try { run.hooks.setDeadline(end); }
      catch { run.controller.abort(); }
    }
  }
  schedule(deadline);
  return {
    get until() {return deadline+(start===undefined?0:remaining);},
    waiting(on) {
      if(!remaining || run.controller.signal.aborted || on===(start!==undefined)) return;
      if(on) {
        start=Date.now();
        schedule(deadline+remaining);
      } else {
        const delay=Math.max(0,Math.min(Date.now()-start,remaining));
        start=undefined;
        deadline+=delay;
        remaining-=delay;
        schedule(deadline);
      }
    },
    close(){clearTimeout(timer);}
  };
}

// The only decision path is round.approvalDecide on the local desktop IPC.
// The hook, desktop adapter and task CLI have no reference to that command.
export class RoundApprovals {
  #pending=new Map();
  #closed=false;
  constructor(job,label,edit,clock,signal,notify,checkCommand) {
    this.job=job;
    this.label=label;
    this.edit=edit;
    this.clock=clock;
    this.notify=notify;
    this.signal=signal;
    this.stop=()=>this.close();
    signal.addEventListener('abort',this.stop,{once:true});
    this.channel=Object.freeze({
      offer:(input,guard)=>this.offer(input,guard),
      native:(input,guard)=>this.offer(input,guard,true),
      canReview:(command,cwd)=>{
        if(!this.active) return false;
        try { checkCommand?.(command,cwd);return true; }
        catch { return false; }
      },
      report:message=>this.report(message),
      manual:message=>this.report(message || manual)
    });
  }
  get active() {
    return !this.#closed && !this.signal.aborted && Date.now()<this.clock.until;
  }
  get phase() {
    return this.#pending.size?'待你审批 '+this.#pending.size+' 项':this.note || '本任务已选圆桌审批';
  }
  rows() {
    return this.active?Array.from(this.#pending.values(),p=>({...p.row})):[];
  }
  report(message) {
    if(!this.active) return;
    this.note=message;
    this.notify();
  }
  async offer(input,{valid,signal}={},native=false) {
    if(!this.active || !signal || signal.aborted) return null;
    const details=native?nativeDisplay(input,this.job,this.edit):display(input,this.job,this.edit);
    if(!details || this.#pending.size>=4) {
      this.report(manual);
      return null;
    }
    const live=()=>{
      try {return this.active && !signal.aborted && valid()===true;}
      catch {return false;}
    };
    if(!live()) return null;
    const start=Date.now(), id=randomUUID(), gate=Promise.withResolvers();
    const {item,inputNumber,messageId,writer}=this.job;
    const row={...details,id,messageId,inputNumber,label:this.label,harness:item.harness,
      sessionId:item.id,targetRepo:this.edit?writer?.root:undefined,expiresAt:start+lifetime};
    const abort=()=>this.#finish(id,null,'原请求已失效，请核对原窗口。');
    const timeout=setTimeout(()=>this.#finish(id,null,'审批已过期，请回原窗口核对。'),lifetime);
    this.#pending.set(id,{row,start,live,signal,abort,timeout,resolve:gate.resolve});
    signal.addEventListener('abort',abort,{once:true});
    this.clock.waiting(true);
    row.expiresAt=Math.min(row.expiresAt,this.clock.until);
    this.notify();
    return gate.promise;
  }
  #finish(id,decision,message) {
    const c=this.#pending.get(id);
    if(!c) return;
    this.#pending.delete(id);
    clearTimeout(c.timeout);
    c.signal.removeEventListener('abort',c.abort);
    if(!this.#pending.size) this.clock.waiting(false);
    c.resolve(decision);
    this.report(message);
  }
  decide(c,locate=false) {
    const p=this.#pending.get(c.approvalId);
    check(p && c.confirmed===true && c.peer===this.job.peer && c.messageId===this.job.messageId &&
      (locate?p.row.nativeOnly && p.row.canLocate && c.choice===undefined:
        !p.row.nativeOnly && (c.choice==='allow'||c.choice==='deny')),'请核对圆桌、任务和本次审批，不能重复处理。');
    if(!p.live() || !this.#pending.has(c.approvalId) ||
        Date.now()>=p.row.expiresAt || Date.now()<p.start) {
      this.#finish(c.approvalId,null,manual);
      check(false,'审批已过期或原请求变化，未提交决定。');
    }
    if(locate) this.#finish(c.approvalId,'locate','正在定位原窗口，尚未批准操作。');
    else this.#finish(c.approvalId,c.choice,'已记录本次决定，等待原窗口核对。');
  }
  redirect() {
    for(const id of this.#pending.keys())
      this.#finish(id,null,'转向已登记，旧卡片失效。原窗口若仍在等待，请核对并拒绝旧操作。');
  }
  close() {
    this.#closed=true;
    this.signal.removeEventListener('abort',this.stop);
    for(const id of this.#pending.keys()) this.#finish(id,null);
  }
}
