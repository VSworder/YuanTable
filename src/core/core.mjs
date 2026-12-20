import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Journal, terminal } from './journal.mjs';
import { SimulatedFleet, scenarios } from './simulator.mjs';
import { Chat } from './chat.mjs';
import { Rounds } from './rounds.mjs';
import { LocalAccess } from './access.mjs';
import { CommandError, check } from './errors.mjs';
export { CommandError };
function string(value, limit = 100) {
  check(typeof value === 'string' && value.trim() && !value.includes('\0') && value.length <= limit,
    '字符串为空、超长或含非法字符');
  return value;
}
function integer(value, min, max) {
  check(Number.isSafeInteger(value) && value >= min && value <= max, '数字超出范围');
  return value;
}
function input(cmd) {
  const { meetingId, sessionId, text, scenario = 'normal', durationMs = 3000, ttlMs = 300000 } = cmd;
  check(['A', 'B'].includes(meetingId), '未知会场');
  check(['01', '02'].includes(sessionId), '未知模拟会话');
  check(scenarios.includes(scenario), '未知运行场景');
  return { meetingId, sessionId, text: string(text, 500), scenario,
    durationMs: integer(durationMs, 50, 60000), ttlMs: integer(ttlMs, 100, 86400000) };
}

// The stdio channel has a single local principal. "phone" is a test label,
// never an external identity, credential or source of authority.
export class Core {
  constructor(dir, notify = () => {}, chatEngine) {
    mkdirSync(dir, { recursive: true });
    this.log = new Journal(dir);
    this.fleet = new SimulatedFleet(dir, packet => this.receive(packet));
    this.notify = notify;
    this.chat = new Chat(this.log.db, dir, () => notify({ channel: 'chat' }), chatEngine);
    this.rounds = new Rounds(this.log.db,dir,peer=>notify({channel:'round',peer}));
    this.access = new LocalAccess(dir);
    this.rounds.wire.access=this.access;
    this.expire();
    for (const run of this.log.active()) {
      if (['running', 'cancel_requested', 'uncertain'].includes(run.state)) this.reconcile(run);
    }
    this.pump();
    this.expiry = setInterval(() => this.expire(), 500);
    this.expiry.unref();
  }

  record(run, type, detail) {
    this.notify(this.log.save(run, type, detail));
  }

  command(cmd) {
    check(cmd && typeof cmd === 'object' && !Array.isArray(cmd), '需要命令对象');
    if (typeof cmd.op === 'string' && cmd.op.startsWith('chat.')) return this.chat.command(cmd);
    if (typeof cmd.op === 'string' && cmd.op.startsWith('round.')) return this.rounds.command(cmd);
    if (typeof cmd.op === 'string' && cmd.op.startsWith('access.')) return this.access.command(cmd,this.rounds);
    switch (cmd.op) {
      case 'hello':
        return { version: 1, mode: 'simulation', sessions: ['01','02'], scenarios,
          chat: { engines:['demo','cc'], nativeSend:'preview-required' } };
      case 'snapshot':
        this.expire();
        return { ...this.log.snapshot(), ...this.fleet.totals() };
      case 'replay':
        return this.log.events(integer(cmd.after, 0, Number.MAX_SAFE_INTEGER));
      case 'search':
        return this.log.search(string(cmd.query));
      case 'submit':
        return this.submit(cmd);
      case 'inspect':
      case 'cancel':
      case 'decide':
      case 'verify': {
        const run = this.log.get(string(cmd.runId));
        check(run, '运行不存在', 'NOT_FOUND');
        if (cmd.op === 'inspect') return { run, evidence: this.fleet.history(run.runId) };
        if (cmd.op === 'cancel') return this.cancel(run);
        if (cmd.op === 'decide') return this.decide(run, cmd);
        check(run.state === 'uncertain', '当前运行无需核对', 'STATE');
        this.reconcile(run, true);
        this.pump();
        return this.log.get(run.runId);
      }
      default:
        throw new CommandError('UNKNOWN_OP', '未知命令');
    }
  }

  submit(cmd) {
    const allowed = ['id','v','op','requestId','meetingId','sessionId','text','scenario','durationMs','ttlMs'];
    check(Object.keys(cmd).every(k => allowed.includes(k)), '存在未支持的任务参数');
    const args = input(cmd);
    const requestId = string(cmd.requestId);
    const previous = this.log.byRequest(requestId);
    if (previous) {
      check(Object.keys(args).every(key => args[key] === previous[key]),
        '同一请求编号的内容发生了变化', 'CONFLICT');
      return { run: previous, duplicate: true };
    }
    check(this.log.active().length < 32, '模拟队列已满，请先处理未完成任务', 'QUEUE_FULL');
    const waiting = args.scenario === 'approval';
    const run = {
      ...args, requestId, taskId: randomUUID(), runId: randomUUID(), seq: 0, sourceSeq: 0,
      sessionKey: JSON.stringify(['simulator', 'local', args.sessionId]),
      state: waiting ? 'waiting_approval' : 'queued', createdAt: new Date().toISOString(),
      approval: waiting ? { id: randomUUID(), expiresAt: Date.now() + args.ttlMs } : null,
      gap: null, result: null, reason: '', received: 0
    };
    this.record(run, run.state, waiting ? '等待确认本次模拟执行' : '已提交到会话 ' + run.sessionId);
    this.pump();
    return { run: this.log.get(run.runId), duplicate: false };
  }

  pump() {
    const active = this.log.active();
    const holders = new Map(active.filter(r => ['running','cancel_requested','uncertain'].includes(r.state))
      .map(r => [r.sessionKey, r]));
    const queues = new Map();
    for (const run of active) {
      if (run.state !== 'queued') continue;
      const owner = holders.get(run.sessionKey);
      if (owner) {
        const place = (queues.get(run.sessionKey) ?? 0) + 1;
        queues.set(run.sessionKey, place);
        const reason = '会话 ' + run.sessionId + ' 由' + (owner.meetingId === 'A' ? '甲' : '乙') +
          '桌占用，排队第 ' + place + ' 位';
        if (run.reason !== reason) {
          run.reason = reason;
          this.record(run, 'blocked', reason);
        }
        continue;
      }
      run.reason = '';
      run.state = 'running';
      this.record(run, 'running', '已取得会话 ' + run.sessionId + ' 的执行权');
      holders.set(run.sessionKey, run);
      this.fleet.workers.get(run.sessionId).start(run);
    }
  }

  decide(run, cmd) {
    const a = run.approval;
    check(a && a.id === cmd.approvalId && run.meetingId === cmd.meetingId,
      '审批编号、运行与会场不匹配', 'MISMATCH');
    check(['approve','reject'].includes(cmd.choice) && ['desktop','phone'].includes(cmd.via),
      '未知决定或模拟入口');
    if (a.choice) return { duplicate: true, run };
    if (run.state === 'waiting_approval' && Date.now() >= a.expiresAt) this.expireOne(run);
    check(run.state === 'waiting_approval', '审批已失效', 'EXPIRED');
    Object.assign(a, { choice: cmd.choice, via: cmd.via, at: Date.now() });
    const approved = cmd.choice === 'approve';
    run.state = approved ? 'queued' : 'cancelled';
    this.record(run, 'decision', (cmd.via === 'desktop' ? '桌面' : '模拟手机') + (approved ? '已批准' : '已拒绝'));
    this.pump();
    return { duplicate: false, run: this.log.get(run.runId) };
  }

  expireOne(run) {
    run.state = 'cancelled';
    this.record(run, 'expired', '审批已过期，未执行');
  }

  expire() {
    for (const r of this.log.active()) {
      if (r.state === 'waiting_approval' && Date.now() >= r.approval.expiresAt) this.expireOne(r);
    }
  }

  cancel(run) {
    if (terminal(run.state) || run.state === 'cancel_requested') return run;
    check(run.state !== 'uncertain', '请先核对原执行结果', 'STATE');
    if (run.state === 'running') {
      run.state = 'cancel_requested';
      this.record(run, 'cancel_requested', '已请求取消，等待执行器停止');
      if (!this.fleet.workers.get(run.sessionId).cancel(run.runId)) this.reconcile(run);
    } else {
      run.state = 'cancelled';
      this.record(run, 'cancelled', '已取消，未调用执行器');
    }
    this.pump();
    return this.log.get(run.runId);
  }

  receive(packet) {
    const run = this.log.get(packet.runId);
    if (!run || terminal(run.state)) return;
    if (packet.type === 'receipt_missing') {
      run.state = 'uncertain';
      this.record(run, 'uncertain', '执行连接中断，需核对回执');
      return;
    }
    if (packet.sourceSeq <= run.sourceSeq) return;
    if (packet.sourceSeq !== run.sourceSeq + 1) {
      run.gap = packet.sourceSeq;
      this.record(run, 'gap', '缺少源事件 ' + (run.sourceSeq + 1) + '，从执行器回读');
      this.reconcile(run);
    } else {
      this.accept(run, packet);
    }
    if (terminal(run.state)) this.pump();
  }

  accept(run, packet) {
    const { type, detail, sourceSeq } = packet;
    if (terminal(run.state) || packet.runId !== run.runId || sourceSeq !== run.sourceSeq + 1) return;
    run.sourceSeq = sourceSeq;
    if (sourceSeq === run.gap) run.gap = null;
    if (terminal(type)) {
      run.state = type;
      run.result = detail;
      run.received++;
    }
    this.record(run, type, detail);
  }

  reconcile(run, manual = false) {
    const evidence = this.fleet.history(run.runId);
    for (const packet of evidence?.packets ?? []) this.accept(run, packet);
    if (terminal(run.state)) return;
    const worker = this.fleet.workers.get(run.sessionId);
    if (run.gap === null && worker.current?.runId === run.runId) return;
    if (manual && !worker.current && run.gap === null) {
      // Only these in-process simulators cease to exist with the old core.
      // Never apply this inference to an external Harness.
      run.state = 'failed';
      run.result = '原模拟进程已停止，无完成回执，未重新投递';
      this.record(run, 'verified_stopped', run.result);
    } else if (run.state !== 'uncertain') {
      run.state = 'uncertain';
      this.record(run, 'uncertain', '缺少完整回执，保持会话占用，等待核对');
    }
  }

  close() {
    clearInterval(this.expiry);
    this.chat.close();
    this.rounds.close();
    this.fleet.close();
    this.log.close();
  }
}
