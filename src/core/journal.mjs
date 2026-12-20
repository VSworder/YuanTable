import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

export const terminal = state => ['completed', 'failed', 'cancelled'].includes(state);

// This process is the only writer. Keep SQLite's OS lock for its lifetime,
// including the interval between recording an intent and calling the executor.
export class Journal {
  constructor(dir) {
    const db = this.db = new DatabaseSync(join(dir, 'tables.sqlite'));
    try {
      db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE;');
      const { user_version } = db.prepare('PRAGMA user_version').get();
      if (user_version !== 0 && user_version !== 1) throw new Error('无法读取该版本的圆桌数据库');
      db.exec(`
        CREATE TABLE IF NOT EXISTS runs (
          position INTEGER PRIMARY KEY, runId TEXT UNIQUE NOT NULL,
          requestId TEXT UNIQUE NOT NULL, sessionKey TEXT NOT NULL,
          state TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS session_owner ON runs(sessionKey)
          WHERE state IN ('running','cancel_requested','uncertain');
        CREATE INDEX IF NOT EXISTS scheduling ON runs(state,position);
        CREATE TABLE IF NOT EXISTS events (
          cursor INTEGER PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(runId),
          seq INTEGER NOT NULL, at TEXT NOT NULL, type TEXT NOT NULL,
          detail TEXT NOT NULL, state TEXT NOT NULL, UNIQUE(runId,seq)
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS transcript USING fts5(
          runId UNINDEXED, body, tokenize='trigram'
        );
        PRAGMA user_version=1;
        COMMIT;
      `);
    } catch (e) {
      db.close();
      if (/locked/.test(e.message)) throw new Error('此数据目录已由另一个核心占用', { cause: e });
      throw e;
    }
  }

  get(runId) {
    return JSON.parse(this.db.prepare('SELECT data FROM runs WHERE runId=?').get(runId)?.data ?? 'null');
  }

  byRequest(id) {
    return JSON.parse(this.db.prepare('SELECT data FROM runs WHERE requestId=?').get(id)?.data ?? 'null');
  }

  active() {
    return this.db.prepare(`SELECT data FROM runs WHERE state NOT IN ('completed','failed','cancelled')
      ORDER BY position`).all().map(row => JSON.parse(row.data));
  }

  // Every transition, including consumption of an approval, commits with its event.
  save(run, type, detail) {
    const db = this.db;
    const { runId, state, requestId, sessionKey } = run;
    run.seq++;
    const at = run.updatedAt = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO runs (runId,requestId,sessionKey,state,data)
        VALUES(?,?,?,?,?) ON CONFLICT(runId) DO UPDATE SET
        state=excluded.state, data=excluded.data`)
        .run(runId, requestId, sessionKey, state, JSON.stringify(run));
      const { lastInsertRowid: cursor } = db.prepare(`INSERT INTO events
        (runId,seq,at,type,detail,state) VALUES(?,?,?,?,?,?)`)
        .run(runId, run.seq, at, type, detail, state);
      if (run.seq === 1 || type === 'completed') {
        db.prepare('INSERT INTO transcript(runId,body) VALUES(?,?)')
          .run(runId, run.seq === 1 ? run.text : run.result);
      }
      db.exec('COMMIT');
      return { cursor, runId, meetingId: run.meetingId, seq: run.seq, at, type, detail, state };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  search(query) {
    // Trigram cannot match one or two Chinese characters. Use an exact scan for those.
    const long = Array.from(query).length >= 3;
    return this.db.prepare(`SELECT DISTINCT runId,body FROM transcript WHERE
      ${long ? 'transcript MATCH ?' : 'instr(body,?)>0'} LIMIT 20`)
      .all(long ? '"' + query.replaceAll('"','""') + '"' : query);
  }

  events(after) {
    const sql = `SELECT cursor,e.runId,json_extract(r.data,'$.meetingId') meetingId,
      seq,at,type,detail,e.state FROM events e JOIN runs r USING(runId)`;
    if (after == null) return this.db.prepare(sql + ' ORDER BY cursor DESC LIMIT 60').all().reverse();
    return this.db.prepare(sql + ' WHERE cursor>? ORDER BY cursor LIMIT 100').all(after);
  }

  snapshot() {
    const events = this.events(null);
    // Keep the last result of *each* meeting when only the other desk is busy.
    const last = this.db.prepare(`SELECT data FROM runs WHERE state IN ('completed','failed','cancelled')
      AND json_extract(data,'$.meetingId')=? ORDER BY position DESC LIMIT 1`);
    const recent = ['A', 'B'].map(id => last.get(id)).filter(Boolean);
    return {
      cursor: events.at(-1)?.cursor ?? 0, events,
      runs: [...this.active(), ...recent.map(r => JSON.parse(r.data))]
    };
  }

  close() { this.db.close(); }
}
