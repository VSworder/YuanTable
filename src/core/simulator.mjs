import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

export const scenarios = ['normal', 'failure', 'approval', 'gap', 'disconnect', 'lost_receipt'];

// A separate durable log represents the executor's view. Replaying it must
// never invoke start(), even if the core has no completion receipt.
export class SimulatedFleet {
  constructor(dir, receive) {
    this.db = new DatabaseSync(join(dir, 'simulator.sqlite'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS calls (
        runId TEXT PRIMARY KEY, worker TEXT NOT NULL, attempts INTEGER DEFAULT 1,
        delivered INTEGER DEFAULT 0, packets TEXT DEFAULT '[]'
      );
    `);
    this.workers = new Map(['01', '02'].map(id => [id, new Worker(id, this.db, receive)]));
  }

  history(runId) {
    const row = this.db.prepare('SELECT * FROM calls WHERE runId=?').get(runId);
    if (!row) return null;
    return { ...row, packets: JSON.parse(row.packets) };
  }

  totals() {
    return this.db.prepare(`SELECT coalesce(sum(attempts),0) calls,
      coalesce(sum(delivered),0) delivered FROM calls`).get();
  }

  close() {
    for (const worker of this.workers.values()) worker.stop();
    this.db.close();
  }
}

class Worker {
  timers = new Set();
  current = null;

  constructor(id, db, receive) {
    this.id = id;
    this.db = db;
    this.receive = receive;
  }

  later(delay, fn) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, delay);
    this.timers.add(timer);
  }

  stop() {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.current = null;
  }

  start({ runId, text, scenario, durationMs }) {
    const { attempts } = this.db.prepare(`INSERT INTO calls(runId,worker) VALUES(?,?)
      ON CONFLICT(runId) DO UPDATE SET attempts=attempts+1 RETURNING attempts`).get(runId, this.id);
    if (attempts !== 1 || this.current) throw new Error('模拟执行器重复调用或占用冲突');

    const packets = [];
    const make = (type, detail) => {
      const packet = { runId, sourceSeq: packets.length + 1, type, detail };
      packets.push(packet);
      this.db.prepare('UPDATE calls SET packets=? WHERE runId=?').run(JSON.stringify(packets), runId);
      return packet;
    };
    const send = packet => {
      this.db.prepare('UPDATE calls SET delivered=delivered+1 WHERE runId=?').run(runId);
      this.receive(packet);
    };
    const job = this.current = { runId, make, send };
    const later = (fraction, fn) => this.later(durationMs * fraction, () => {
      if (this.current === job && !job.cancelling) fn();
    });

    const first = make('activity', '模拟执行器 ' + this.id + ' 已接收');
    if (scenario === 'gap') {
      const second = make('text.delta', '已处理前半段');
      send(second);
      send(second);
      later(0.45, () => send(first));
    } else {
      send(first);
      later(0.45, () => {
        const part = make('text.delta', '已处理前半段');
        if (scenario !== 'disconnect') send(part);
      });
    }
    later(1, () => {
      const receipt = scenario === 'failure'
        ? make('failed', '模拟执行器按测试条件返回失败')
        : make('completed', '已处理「' + text + '」');
      this.current = null;
      if (scenario === 'lost_receipt') {
        this.receive({ runId, type: 'receipt_missing' });
      } else {
        send(receipt);
      }
    });
  }

  cancel(runId) {
    const job = this.current;
    if (!job || job.runId !== runId || job.cancelling) return false;
    job.cancelling = true;
    this.later(180, () => {
      this.current = null;
      job.send(job.make('cancelled', '执行器已确认停止'));
      // Deliberately emit a late packet after another task can acquire this slot.
      this.later(30, () => job.send(job.make('text.delta', '迟到的模拟输出')));
    });
    return true;
  }
}
