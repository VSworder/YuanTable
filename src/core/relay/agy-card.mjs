// Adapted from YuanRelay (ProjectYuan).
/*
MIT License

Copyright (c) 2026 ProjectYuan contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const script = fileURLToPath(new URL('./agy-card.ps1', import.meta.url));

function decode(buf) {
  if (!Buffer.isBuffer(buf) || buf.length > 524288) throw Error('Unsupported summary');
  const fields = [];
  let pos = 0;
  function readInt() {
    let n = 0n;
    for (let shift = 0n; shift < 70n && pos < buf.length; shift += 7n) {
      const b = buf[pos++];
      n |= BigInt(b & 127) << shift;
      if (!(b & 128)) {
        if (n > 0xffffffffffffffffn) throw Error('Integer overflow');
        return n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
      }
    }
    throw Error('Invalid integer');
  }
  while (pos < buf.length) {
    const tag = readInt();
    if (typeof tag !== 'number' || tag < 8 || tag > 0xffffffff || fields.length >= 4096)
      throw Error('Invalid tag');
    const id = Math.floor(tag / 8), wire = tag % 8;
    if (wire === 0) fields.push([id, readInt()]);
    else {
      const len = wire === 2 ? readInt() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (typeof len !== 'number' || len < 0 || len > buf.length - pos) throw Error('Invalid length');
      fields.push([id, buf.subarray(pos, pos + len)]);
      pos += len;
    }
  }
  return fields;
}

function field(buf, key) {
  const values = decode(buf).filter(([id]) => id === key);
  if (values.length !== 1) throw Error('Unknown App field');
  return values[0][1];
}

// Read the live WAL. A transcript alone does not establish an approval prompt.
function pendingDetail(file, item, call) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100');
    const rows = db.prepare('SELECT status,step_count,last_user_input_step_index,workspace_uris,raw_summary FROM conversation_summaries WHERE conversation_id=? LIMIT 2').all(item.id);
    const row = rows.length === 1 && rows[0];
    if (!row || row.status !== 'CASCADE_RUN_STATUS_RUNNING' || row.step_count !== call.step + 1 ||
        row.last_user_input_step_index !== call.user) return false;
    const dirs = JSON.parse(row.workspace_uris);
    if (!Array.isArray(dirs) || dirs.length !== 1 || !/^file:\/\/\//i.test(dirs[0]) ||
        path.relative(item.cwd, fileURLToPath(dirs[0].replace(/%3a/ig, ':')))) return false;
    if (!(row.raw_summary instanceof Uint8Array)) throw Error('Unsupported summary');
    const raw = Buffer.from(row.raw_summary);
    if (!decode(raw).some(([k]) => k === 8)) return false;
    const wait = field(raw, 8), detail = field(wait, 1);
    // The App can wrap the command in a longer description. This match is
    // necessary but not sufficient: the native card must match in full.
    return field(wait, 2) === call.step && detail;
  } finally { db.close(); }
}

export function waiting(file, item, call) {
  const detail = pendingDetail(file, item, call);
  return !!detail && field(detail, 4) === 9 && detail.includes(Buffer.from(call.command));
}

const keyPattern = /^[\d.-]+(?:\/[\d.-]+){8}$/;
let windowOwner;

function worker() {
  if (!fs.lstatSync(script).isFile()) throw Error('Missing review helper');
  const exe = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const child = spawn(exe, ['-NoProfile','-NonInteractive','-File',script],
    { windowsHide:true, stdio:['pipe','pipe','pipe'] });
  let diagnostic;
  createInterface({input:child.stderr}).on('line', line => {
    if (/^review-[a-z]{1,16}$/.test(line)) {
      diagnostic=line.slice(7);
      console.warn('[desktop]', line);
    }
  });
  const done = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  child.stdin.on('error', () => child.kill());
  return {child,done,diagnostic:()=>diagnostic};
}

// The only navigation request carries a conversation id and no decision.
async function locateDesktop({id}, signal) {
  if (signal.aborted) return false;
  const {child,done} = worker();
  const stop = () => child.kill();
  const timeout = setTimeout(stop, 14000);
  signal.addEventListener('abort', stop, {once:true});
  try {
    const lines = createInterface({input:child.stdout});
    child.stdin.end(JSON.stringify({action:'locate',id})+'\n');
    const {value} = await lines[Symbol.asyncIterator]().next();
    return value === 'located' && await done && !signal.aborted;
  } finally {
    signal.removeEventListener('abort',stop);
    clearTimeout(timeout);
    if (child.exitCode == null) child.kill();
  }
}

// Observing and deciding must never bring a window forward.
async function openDesktop(req, signal) {
  const {child,done,diagnostic} = worker();
  const timeout = setTimeout(() => child.kill(), 18000);
  let released;
  const abort = () => { void release(); };
  const release = () => released ??= (async () => {
    signal.removeEventListener('abort', abort);
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 10000);
    const ok = await done;
    clearTimeout(timer);
    return ok;
  })();
  try {
    signal.addEventListener('abort', abort, {once:true});
    const lines = createInterface({input:child.stdout});
    child.stdin.write(JSON.stringify({id:req.id, command:req.command, action:'probe'})+'\n');
    const {value:key} = await lines[Symbol.asyncIterator]().next();
    if (!key || !keyPattern.test(key)) throw Error('No verified desktop prompt');
    signal.removeEventListener('abort', abort);
    return {key,release,alive:()=>!released && child.exitCode === null && child.signalCode === null};
  } catch (error) {
    // stderr and stdout are independent pipes. Read the reason only after
    // close, never put raw UI text or exception details on a desk card.
    await release();
    if (diagnostic()) throw Object.assign(Error('Desktop probe failed'),{reviewCode:diagnostic()});
    throw error;
  } finally { clearTimeout(timeout); }
}

// No model, shell interpolation, clipboard, coordinates or keyboard input.
async function desktopCard(req, valid) {
  if (!['allow', 'deny'].includes(req.action) || !valid()) throw Error('No live decision');
  const {child,done} = worker();
  // Declining also selects "No" and fills its reason in isolated UIA clients.
  const timer = setTimeout(() => child.kill(), req.action === 'deny' ? 22000 : 12000);
  let result, phase = 0;
  try {
    child.stdin.write(JSON.stringify(req) + '\n');
    for await (const line of createInterface({ input: child.stdout })) {
      if (phase < 2 && line === ['ready','prepared'][phase] && valid()) {
        child.stdin.write(['prepare\n','commit\n'][phase++]);
      } else if (line === 'submitted' && phase === 2) { result = line; phase++; }
      else throw Error('Stale card');
    }
    if (!await done || !result) throw Error('No verified card');
    return result;
  } finally { clearTimeout(timer); child.kill(); }
}

const desktop = {open:openDesktop, submit:desktopCard, locate:locateDesktop};
const manual = '反重力审批卡无法核实，请在原窗口处理。';
const uncertain = '无法核实审批是否提交，已作废本次决定。请在反重力原窗口核对，圆桌不会重试。';

// Keep the original command private to the live task. The desk is responsible
// for masking its own task token and refusing unrenderable or sensitive text.
const supportedArgs = new Set(['CommandLine','Cwd','BypassSandbox','WaitMsBeforeAsync','toolSummary']);
function candidate(item, call) {
  if (typeof call.args?.CommandLine !== 'string' ||
      ('Cwd' in call.args && typeof call.args.Cwd !== 'string') ||
      ('BypassSandbox' in call.args && !['true','false'].includes(call.args.BypassSandbox)) ||
      Object.keys(call.args).some(k => !supportedArgs.has(k)))
    throw Error('Unsupported arguments');
  const command = JSON.parse(call.args.CommandLine);
  const cwd = call.args.Cwd == null ? item.cwd : JSON.parse(call.args.Cwd);
  if (typeof command !== 'string' || !command || command.length > 600 || command !== command.trim() ||
      /[\p{C}\p{Zl}\p{Zp}\x60]|\[CQ:/u.test(command) || typeof cwd !== 'string' ||
      !path.isAbsolute(cwd) || path.relative(cwd,item.cwd) || cwd.length > 260 ||
      /[\p{C}\p{Zl}\p{Zp}\x60]/u.test(cwd)) throw Error('Unsupported command');
  return {step:call.step, user:call.user, command, cwd};
}

// File requests never borrow the command decision path. The path is only a
// display hint and is omitted if native evidence does not corroborate it.
function pendingOperation(item, call, detail) {
  const tool = call.name ?? 'run_command';
  // The brief native log uses JSON-encoded arguments. Bind the requested
  // scope to both the decision and the locate-only card. matches() pins all args.
  const scope = tool === 'run_command' && call.args?.BypassSandbox === 'true' ? {escalated:true} : {};
  if (tool === 'run_command' && field(detail,4) === 9) {
    try {
      const cmd = candidate(item,call);
      if (detail.includes(Buffer.from(cmd.command))) return {...cmd,tool,...scope};
    } catch { /* Unsupported commands are native-only. */ }
  }
  let filePath;
  if (['read_file','write_file','edit_file','view_file'].includes(tool)) {
    const key = tool === 'view_file' ? 'AbsolutePath' : 'Path';
    try {
      const value = JSON.parse(call.args?.[key]);
      if (typeof value === 'string' && path.isAbsolute(value) && value.length <= 1024 &&
          !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) && detail.includes(Buffer.from(value))) filePath = value;
    } catch { /* No trustworthy path to display. */ }
  }
  return {step:call.step,user:call.user,tool,filePath,...scope};
}

// One explicit decision per native step. The bridge keeps reading turn
// progress independently; a native answer or cancellation invalidates the
// pending desk card even while the user is reading it.
export class DesktopReview {
  consumed = -1;
  constructor({item, file, reviews, read, ui = desktop}) {
    if (ui === desktop && !fs.lstatSync(script).isFile()) throw Error('Missing review helper');
    Object.assign(this, {item, file, reviews, read, ui});
  }

  matches(card, call) {
    if (this.closed || this.card !== card || card.ctrl.signal.aborted ||
        (card.lease && !card.lease.alive()) || call?.step !== card.step || call.user !== card.user) return false;
    if (call.name !== card.name || JSON.stringify(call.args) !== card.args) return false;
    const detail = pendingDetail(this.file, this.item, call);
    return !!detail && card.detail.equals(detail);
  }

  update(call) {
    if (this.closed) return;
    const current = this.card;
    if (current) {
      if (current.ctrl.signal.aborted) return;
      try {
        if (this.matches(current, call)) return;
      } catch { /* Invalidate instead of keeping a stale approval alive. */ }
      current.ctrl.abort();
      if (call?.step === current.step && !current.submitting) this.reviews.manual(manual);
      return;
    }
    if (!call || call.step <= this.consumed || (this.last === call.step && this.next > Date.now())) return;
    this.last = call.step;
    this.next = Date.now() + 1500;
    let live;
    try {
      const detail = pendingDetail(this.file, this.item, call);
      if (!detail) return;
      live = {...pendingOperation(this.item,call,detail), detail, name:call.name, args:JSON.stringify(call.args)};
    } catch {
      this.consumed = call.step;
      this.reviews.manual('无法核对反重力工具状态，如需审批请在原窗口处理。');
      return;
    }
    if (live.command && windowOwner) {
      if (this.deferred !== call.step) {
        this.deferred = call.step;
        this.reviews.report('另一席正在核对反重力窗口，本席稍后重新核对。');
      }
      return;
    }
    // Reserve only for actual UI operations. A manual prompt must not
    // monopolise the desktop while the user is working in another seat.
    this.consumed = call.step;
    const card = this.card = {...live, ctrl:new AbortController()};
    if (live.command) windowOwner = card;
    this.work = this.process(card).finally(() => {
      if (windowOwner === card) windowOwner = null;
      if (this.card === card) this.card = null;
    });
  }

  async locate(card,reviewCode) {
    if (windowOwner === card) windowOwner = null;
    if (!this.ui.locate || !this.reviews.native) {
      this.reviews.manual(manual);
      return false;
    }
    const valid = () => {
      try { return this.matches(card,this.read()); }
      catch { return false; }
    };
    if (!valid()) return false;
    const {signal} = card.ctrl;
    const action = await this.reviews.native({tool:card.tool,filePath:card.filePath,
      escalated:card.escalated,reviewCode},{valid,signal});
    if (action !== 'locate' || !valid()) return false;
    if (windowOwner) {
      this.reviews.manual('另一席正在核对窗口，请在反重力原窗口处理。');
      return false;
    }
    windowOwner = card;
    if (!await this.ui.locate({id:this.item.id},signal) || !valid()) {
      if (!signal.aborted) this.reviews.manual('定位未确认或操作已变化，请在反重力原窗口核对。');
      return false;
    }
    this.reviews.report('已定位反重力原窗口，尚未批准操作。');
    return true;
  }

  async process(card) {
    const {command,cwd,ctrl} = card;
    const req = {id:this.item.id,command};
    const permitted = () => !this.reviews.canReview || this.reviews.canReview(command,cwd);
    const valid = () => {
      try { return !!card.lease && this.matches(card, this.read()) && permitted(); }
      catch { return false; }
    };
    try {
      if (!command) {
        await this.locate(card);
        return;
      }
      if (!permitted()) {
        this.reviews.manual('本次命令未通过圆桌协作检查，未提交决定。请核对任务与文件占用。');
        return;
      }
      try { card.lease = await this.ui.open(req, ctrl.signal); }
      catch (error) {
        if (!await this.locate(card,error?.reviewCode ?? 'probe') || !permitted()) return;
        // User-initiated navigation is not consent. Recheck the same
        // operation, acquire a new lease, then offer a fresh decision.
        card.lease = await this.ui.open(req, ctrl.signal);
      }
      if (!valid()) throw Error('Stale prompt');
      const action = await this.reviews.offer({command,cwd,tool:'run_command',
        ...(card.escalated?{escalated:true}:{})}, {valid,signal:ctrl.signal});
      if (action == null) return;
      if (!['allow','deny'].includes(action) || !valid()) throw Error('Stale decision');
      card.submitting = true;
      const result = await this.ui.submit({...req, key:card.lease.key, action, reason:action==='deny'?'取消':''}, valid);
      if (result !== 'submitted') throw Error('Unverified submission');
      this.reviews.report(action === 'allow' ? '上次命令审批已提交（仅本次允许）' : '上次命令审批已提交（拒绝）');
    } catch {
      if (card.submitting) this.reviews.report(uncertain);
      else if (!ctrl.signal.aborted) this.reviews.manual(manual);
    } finally {
      ctrl.abort();
      if (card.lease) {
        let restored = false;
        try { restored = await card.lease.release(); } catch { /* Report separately below. */ }
        if (!restored) this.reviews.report('无法核实反重力审批组件是否已退出，请检查原窗口。');
      }
    }
  }

  close() {
    this.closed = true;
    this.card?.ctrl.abort();
    return this.work;
  }
}
