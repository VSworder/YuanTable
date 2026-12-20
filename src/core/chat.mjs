import { randomUUID, createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { mkdirSync, statSync } from 'node:fs';
import { check } from './errors.mjs';
import { runChat, findClaude } from './chat-engine.mjs';

const limits = { replies:4, calls:5, seconds:90 };
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function field(s, max, optional = false) {
  if (optional && s == null) return '';
  check(typeof s === 'string' && (optional || s.trim()) && !s.includes('\0') && s.length <= max,
    '请检查输入，必填项不能为空，最长 ' + max + ' 字符');
  return s.trim();
}
function validWorkspace(cwd) {
  if (!isAbsolute(cwd) || cwd.startsWith('\\\\') || cwd.startsWith('//')) return false;
  try { return statSync(cwd).isDirectory(); }
  catch { return false; }
}
function profile(c) {
  const name = field(c.name,20);
  check(/^[\p{L}\p{N}_-]+$/u.test(name) && !['我','全体','所有人','系统'].includes(name),
    '成员名请使用中英文、数字、下划线或短横，不可用保留称呼');
  const { engine = 'demo' } = c;
  const model = field(c.model,100,true), effort = field(c.effort,10,true);
  check(['demo','cc'].includes(engine), '尚未接入此引擎');
  check(!model || (engine === 'cc' && /^[\w][\w.:/-]*$/.test(model)), '请检查模型名称或留空使用引擎默认');
  check(!effort || (engine==='cc' && ['low','medium','high','xhigh','max'].includes(effort)), '不支持该档位');
  return { name, tags:field(c.tags,100,true), persona:field(c.persona,1000,true), engine, model, effort };
}

const schema = `
CREATE TABLE IF NOT EXISTS people(
 id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, tags TEXT, persona TEXT,
 engine TEXT, model TEXT, effort TEXT, guest INTEGER, origin TEXT);
CREATE TABLE IF NOT EXISTS rooms(
 id TEXT PRIMARY KEY, name TEXT, direct TEXT UNIQUE REFERENCES people(id));
CREATE TABLE IF NOT EXISTS seats(
 room TEXT REFERENCES rooms(id), member TEXT REFERENCES people(id), state TEXT,
 since INTEGER, synced INTEGER, session TEXT UNIQUE, source TEXT, cwd TEXT,
 PRIMARY KEY(room,member));
CREATE TABLE IF NOT EXISTS posts(
 id INTEGER PRIMARY KEY, room TEXT REFERENCES rooms(id), author TEXT REFERENCES people(id),
 body TEXT, quote INTEGER REFERENCES posts(id), at INTEGER, actual TEXT);
CREATE INDEX IF NOT EXISTS room_posts ON posts(room,id);
CREATE TABLE IF NOT EXISTS topics(
 id INTEGER PRIMARY KEY REFERENCES posts(id), room TEXT REFERENCES rooms(id),
 request TEXT UNIQUE, fingerprint TEXT, deadline INTEGER, calls INTEGER DEFAULT 0,
 replies INTEGER DEFAULT 0, natural INTEGER, reason TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS room_topics ON topics(room,id);
CREATE TABLE IF NOT EXISTS turns(
 id INTEGER PRIMARY KEY, topic INTEGER REFERENCES topics(id), member TEXT REFERENCES people(id),
 post INTEGER REFERENCES posts(id), session TEXT, state TEXT, detail TEXT DEFAULT '');
CREATE UNIQUE INDEX IF NOT EXISTS seat_owner ON turns(session) WHERE state='running';
CREATE INDEX IF NOT EXISTS chat_activity ON turns(topic,state);
`;

export class Chat {
  constructor(db, dir, notify, engine = runChat) {
    this.db = db;
    this.cwd = resolve(dir,'chat-workspace');
    this.engine = engine;
    this.notify = notify;
    this.live = new Map();
    mkdirSync(this.cwd,{recursive:true});
    db.exec(schema);
    this.atomic(() => {
      for (const topic of this.all("SELECT * FROM topics WHERE reason=''"))
        this.end(topic, '上次运行中断，未重发，请核对已发生的调用');
    });
  }

  one(sql,...args) { return this.db.prepare(sql).get(...args); }
  all(sql,...args) { return this.db.prepare(sql).all(...args); }
  write(sql,...args) { return this.db.prepare(sql).run(...args).lastInsertRowid; }
  atomic(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      this.db.exec('COMMIT');
      return value;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  room(id) {
    const room = this.one('SELECT * FROM rooms WHERE id=?',field(id,40));
    check(room,'找不到对话');
    return room;
  }
  members(room) {
    return this.all(`SELECT p.*,s.state,s.since,s.synced,s.session,s.source,s.cwd FROM seats s
      JOIN people p ON p.id=s.member WHERE s.room=? AND s.state<>'removed' ORDER BY s.rowid`, room);
  }
  latest(room) { return this.one('SELECT * FROM topics WHERE room=? ORDER BY id DESC LIMIT 1',room); }
  page(room,before=Number.MAX_SAFE_INTEGER) {
    check(Number.isSafeInteger(before) && before>0,'无效的历史消息游标');
    const rows=this.all(`SELECT x.*,coalesce(p.name,'我') name,q.body quoted,
      coalesce(a.name,'我') quotedName FROM posts x LEFT JOIN people p ON p.id=x.author
      LEFT JOIN posts q ON q.id=x.quote LEFT JOIN people a ON a.id=q.author
      WHERE x.room=? AND x.id<? ORDER BY x.id DESC LIMIT 101`,room,before);
    return {posts:rows.slice(0,100).reverse(),more:rows.length>100};
  }
  snapshot(c) {
    const rooms = this.all(`SELECT r.*,(SELECT max(id) FROM posts WHERE room=r.id) last,
      coalesce((SELECT at FROM posts WHERE room=r.id ORDER BY id DESC LIMIT 1),0) updated,
      (SELECT substr(body,1,80) FROM posts WHERE room=r.id ORDER BY id DESC LIMIT 1) snippet,
      EXISTS(SELECT 1 FROM topics WHERE room=r.id AND reason='') active
      FROM rooms r ORDER BY last DESC, r.rowid DESC`);
    const people = this.all('SELECT * FROM people WHERE guest=0 ORDER BY rowid');
    const room = c.room ? this.room(c.room).id : rooms[0]?.id ?? null;
    const topic = room ? this.latest(room) : null;
    const turns = topic ? this.all(`SELECT t.state,t.detail,p.name FROM turns t JOIN people p
      ON p.id=t.member WHERE topic=? ORDER BY t.id`,topic.id) : [];
    return { rooms, people, room, members:room ? this.members(room):[], ...this.page(room),
      topic, turns, limits, cc:!!findClaude() };
  }

  command(c) {
    if (c.op === 'chat.snapshot') return this.snapshot(c);
    if (c.op === 'chat.history') return this.page(this.room(c.room).id,c.before);
    if (c.op === 'chat.preview') return this.prepare(c).preview;
    const value = this.atomic(() => {
      if (c.op === 'chat.example') {
        check(!this.one('SELECT 1 FROM rooms LIMIT 1'),'示例仅供首次体验');
        const room = randomUUID();
        this.write('INSERT INTO rooms VALUES(?,?,NULL)',room,'圆桌设计讨论');
        for (const [name,tags] of [['林溪','设计 交互 界面'],['顾言','开发 代码 数据库']]) {
          const p = this.create(profile({name,tags}));
          this.seat(room,p.member);
        }
        return {room};
      }
      if (c.op === 'chat.person') return this.create(profile(c));
      if (c.op === 'chat.room') {
        const room = randomUUID(), name = field(c.name,40);
        check(!this.one('SELECT 1 FROM rooms WHERE direct IS NULL AND name=?',name),'请换一个桌名');
        this.write('INSERT INTO rooms VALUES(?,?,NULL)',room,name);
        return {room};
      }
      const room = this.room(c.room);
      if (c.op === 'chat.send') return this.send(room,c);
      const topic = this.latest(room.id);
      if (c.op === 'chat.stop') {
        check(topic && !topic.reason && topic.id===c.topic, '本次讨论已结束或已切换');
        this.end(topic,'用户叫停');
        return {room:room.id};
      }
      if (c.op === 'chat.reset') {
        const m = this.members(room.id).find(m => m.id===c.member);
        check(m?.state==='uncertain' && !m.guest && c.approved===true,'请确认新建隔离会话');
        this.seat(room.id,m.id);
        return {room:room.id};
      }
      check(!room.direct,'私聊不能增减成员');
      if (c.op === 'chat.guest') {
        const p = profile({...c,engine:'cc'});
        const source = field(c.source,36).toLowerCase(), cwd = field(c.cwd,1024);
        check(uuid.test(source) && validWorkspace(cwd),
          '请提供完整会话 UUID 和已存在的原工作目录');
        check(!this.one('SELECT 1 FROM seats WHERE session=?',source) &&
          !this.one('SELECT 1 FROM turns WHERE session=?',source),'不能复用圆桌管理的私聊或其他桌会话');
        check(c.approved===true,'临时邀请须明确授权原会话分支和本桌可见范围');
        return this.create(p,{room:room.id,source,cwd:resolve(cwd)});
      }
      const person = this.one('SELECT * FROM people WHERE id=?',field(c.member,40));
      check(person,'成员不存在');
      const m = this.members(room.id).find(m => m.id===person.id);
      if (c.op === 'chat.invite') {
        check(!person.guest && !m,'不可重复入桌或跨桌拉入临时成员');
        check(c.approved===true,'请先确认入桌资料范围');
        this.seat(room.id,person.id);
      } else if (c.op === 'chat.promote') {
        check(m?.guest && c.approved===true, '需选择临时成员并确认提炼内容');
        const p = profile({...c,engine:m.engine,model:m.model,effort:m.effort});
        const created = this.create(p,null,person.id);
        this.change(room,m,'removed',topic);
        this.seat(room.id,created.member);
        return {room:room.id,member:created.member};
      } else {
        check(c.op==='chat.seat' && m, '未找到席位或操作');
        const next = c.state;
        check(next==='removed' || (m.state==='active' && next==='paused') ||
          (m.state==='paused' && next==='active'), '席位状态不允许此操作');
        this.change(room,m,next,topic);
      }
      return {room:room.id};
    });
    this.dispatch();
    return value;
  }

  create(p, guest = null, origin = null) {
    check(!this.one('SELECT id FROM people WHERE name=?',p.name),'该名称已使用，请换名以免点名混淆');
    const member = randomUUID(), room = guest?.room ?? randomUUID();
    this.write('INSERT INTO people VALUES(?,?,?,?,?,?,?,?,?)',
      member,p.name,p.tags,p.persona,p.engine,p.model,p.effort,+!!guest,origin);
    if (!guest) this.write('INSERT INTO rooms VALUES(?,?,?)',room,p.name,member);
    this.seat(room,member,guest);
    return {member,room};
  }
  seat(room,member,guest) {
    const last = this.one('SELECT coalesce(max(id),0) n FROM posts WHERE room=?',room).n;
    this.write(`INSERT OR REPLACE INTO seats VALUES(?,?,'active',?,?,?,?,?)`,
      room,member,last,last,randomUUID(),guest?.source??null,guest?.cwd??this.cwd);
  }
  change(room,m,state,topic) {
    if (topic && !topic.reason) {
      this.cancel(topic.id,m.id);
      this.settle(topic);
    }
    if (state==='active') {
      this.write(`UPDATE seats SET since=(SELECT coalesce(max(id),0) FROM posts WHERE room=?)
        WHERE room=? AND member=?`,room.id,room.id,m.id);
    }
    this.write(`UPDATE seats SET state=? WHERE room=? AND member=? AND (state<>'uncertain' OR ?='removed')`,
      state,room.id,m.id,state);
  }

  prepare(c) {
    const room = this.room(c.room);
    const text = field(c.text,4000);
    const members = this.members(room.id);
    const active = members.filter(m => m.state==='active');
    check(c.natural===undefined || typeof c.natural==='boolean','接话策略需明确选择');
    const natural = c.natural !== false;
    const inFlight = new Set(this.all("SELECT session FROM turns WHERE state='running'").map(t=>t.session));
    const quote = c.quote==null ? null : this.one('SELECT * FROM posts WHERE room=? AND id=?',
      room.id,Number.isSafeInteger(c.quote) ? c.quote : -1);
    check(c.quote==null || quote,'只能引用本对话中的发言');
    const targets = new Set();
    const add = m => {
      check(m && m.state==='active','点名或引用的成员不在桌、已暂停或待核实，未改派');
      targets.add(m);
    };
    for (const match of text.matchAll(/(?:^|[^\p{L}\p{N}_])@([\p{L}\p{N}_-]+)/gu)) {
      if (['全体','所有人'].includes(match[1])) active.forEach(add);
      else add(members.find(m => m.name===match[1]));
    }
    if (c.to==='all') active.forEach(add);
    else if (c.to) add(members.find(m => m.id===c.to));
    if (!targets.size && quote?.author) add(members.find(m => m.id===quote.author));
    if (!targets.size) {
      check(active.length,'没有可接话的成员，请先邀请或恢复成员');
      check(natural || room.direct, '仅点名模式下请先选择接话者或使用 @名字');
      const recent = this.one('SELECT author FROM posts WHERE room=? AND author IS NOT NULL ORDER BY id DESC LIMIT 1',room.id);
      const score = m => m.tags.toLowerCase().split(/[\s,，、/]+/).filter(t=>t && text.toLowerCase().includes(t)).length*3
        - (recent?.author===m.id ? 1 : 0) - (m.guest ? 1 : 0) - (inFlight.has(m.session) ? 2 : 0);
      add(active.sort((a,b)=>score(b)-score(a))[0]);
    }
    check(targets.size<=limits.replies,'同时回答最多 4 人，请缩小点名范围');
    check(!quote || [...targets].every(m=>quote.id>m.since),'接话者看不到这条入桌前或暂停时的引文');
    const interrupted = active.filter(m=>m.engine==='cc' && inFlight.has(m.session));
    const renew = interrupted.filter(m=>targets.has(m));
    check(!renew.length || !quote,'插话将为正在回答的真实成员另开会话，请先取消历史引用');
    const allowed = active.filter(m=>targets.has(m) || (natural && !interrupted.includes(m)));
    const real = allowed.filter(m=>m.engine==='cc');
    const previous = this.latest(room.id);
    const names = [...targets].map(m=>m.name);
    const warnings = interrupted.map(m=>m.name+' 的在途会话将被隔离，可能已计费。'+
      (renew.includes(m) ? (m.guest?'本次从原会话另建临时分支。':'本次另开空白会话。'):'席位暂停，等待核实。'));
    const token = createHash('sha256').update(JSON.stringify([room, text, quote?.id, natural,
      names, warnings, members, previous?.id, previous?.replies, previous?.reason])).digest('hex');
    const preview = { token, names, real:real.map(m=>m.name+' · Claude Code / '+(m.model||'默认模型')+
      (m.effort?' / '+m.effort:'')+(m.guest?' · 原会话分支':'')), warnings,
      interrupt:!!previous && !previous.reason };
    return { room, text, quote, natural, targets, preview, previous, renew };
  }

  send(room,c) {
    const request = field(c.requestId,100);
    const fingerprint = JSON.stringify([room.id,c.text,c.quote??null,c.to??null,c.natural!==false]);
    const known = this.one('SELECT * FROM topics WHERE request=?',request);
    if (known) {
      check(known.fingerprint===fingerprint,'同一发送编号的内容发生变化','CONFLICT');
      return {room:room.id,topic:known.id,duplicate:true};
    }
    const {text,quote,natural,targets,preview,previous,renew} = this.prepare(c);
    check((!preview.real.length && !preview.warnings.length) || preview.token===c.approval,
      '请重新核对真实引擎接收者及发送范围','CONSENT');
    if (previous && !previous.reason) {
      this.end(previous,'用户插话，旧安排已停止');
      for (const m of renew) {
        this.seat(room.id,m.id,m.guest ? m : null);
        m.session=this.one('SELECT session FROM seats WHERE room=? AND member=?',room.id,m.id).session;
      }
    }
    const topic = this.write('INSERT INTO posts(room,body,quote,at) VALUES(?,?,?,?)',
      room.id,text,quote?.id??null,Date.now());
    this.write('INSERT INTO topics(id,room,request,fingerprint,deadline,natural) VALUES(?,?,?,?,?,?)',
      topic,room.id,request,fingerprint,Date.now()+limits.seconds*1000,+natural);
    for (const m of targets) this.queue(topic,m,topic);
    return {room:room.id,topic,duplicate:false};
  }

  queue(topic,m,post) {
    this.write("INSERT INTO turns(topic,member,post,session,state) VALUES(?,?,?,?,'queued')",topic,m.id,post,m.session);
  }
  cancel(topic,member=null) {
    const pending = this.all(`SELECT * FROM turns WHERE topic=? AND state IN ('running','queued')
      AND (? IS NULL OR member=?)`,topic,member,member);
    for (const t of pending) {
      const uncertain = t.state==='running' && this.one('SELECT engine FROM people WHERE id=?',t.member).engine==='cc';
      if (uncertain) this.write("UPDATE seats SET state='uncertain' WHERE session=?",t.session);
      this.write('UPDATE turns SET state=?,detail=? WHERE id=?',uncertain?'uncertain':'cancelled',
        uncertain?'外部调用结果待核实，已隔离原会话':'已停止',t.id);
    }
  }
  end(topic,reason) {
    this.cancel(topic.id);
    this.write('UPDATE topics SET reason=? WHERE id=?',reason,topic.id);
  }
  settle(topic) {
    if (Date.now() >= topic.deadline) return this.end(topic,'已达时间上限');
    if (topic.replies >= limits.replies) return this.end(topic,'已达发言上限');
    if (this.one("SELECT id FROM turns WHERE topic=? AND state='running'",topic.id)) return;
    if (topic.calls >= limits.calls) return this.end(topic,'已达调用上限');
    if (!this.one("SELECT id FROM turns WHERE topic=? AND state='queued'",topic.id))
      this.end(topic,'本次接话结束');
  }

  context(topic,t,m) {
    const room = this.room(topic.room);
    const start = Math.max(m.synced,m.since);
    const select = `SELECT coalesce(p.name,'我') name,x.id,x.body text,x.quote FROM posts x
      LEFT JOIN people p ON p.id=x.author WHERE x.room=? AND `;
    const message = this.one(select+'x.id=?',room.id,t.post);
    if (message.quote) message.quote = this.one(select+'x.id=? AND x.id>?',room.id,message.quote,m.since);
    const history = this.all(select+`x.id>? AND x.id<? AND (x.author IS NULL OR x.author<>?)
      ORDER BY x.id DESC LIMIT 8`,room.id,start,t.post,m.id).reverse()
      .map(({name,text})=>({name,text:text.slice(0,1200)}));
    const people = this.members(room.id).filter(p=>p.id!==m.id && p.state==='active' && p.since<topic.id)
      .map(p=>p.name);
    return { member:m, cwd:m.cwd, session:m.session, source:m.used ? null:m.source,
      resume:!!m.used, room:room.direct?'私聊':room.name, people, history, message };
  }

  dispatch() {
    for (const [id,run] of this.live) {
      if (this.one('SELECT state FROM turns WHERE id=?',id).state!=='running') {
        clearTimeout(run.timer);
        this.live.delete(id);
        run.controller.abort();
      }
    }
    for (const t of this.all("SELECT * FROM turns WHERE state='queued' ORDER BY id")) {
      const topic = this.one('SELECT * FROM topics WHERE id=?',t.topic);
      if (topic.reason) continue;
      if (Date.now()>=topic.deadline) { this.atomic(()=>this.end(topic,'已达时间上限')); continue; }
      const m = this.members(topic.room).find(m=>m.session===t.session);
      if (m?.state!=='active' || m.since>=topic.id) {
        this.atomic(()=>{this.cancel(topic.id,t.member); this.settle(topic);});
        continue;
      }
      const running = this.one("SELECT count(*) n FROM turns WHERE topic=? AND state='running'",t.topic).n;
      if (topic.calls>=limits.calls || topic.replies+running>=limits.replies ||
        this.one("SELECT id FROM turns WHERE session=? AND state='running'",t.session)) continue;
      m.used = !!this.one("SELECT id FROM turns WHERE session=? AND state='done'",t.session);
      const input = this.context(topic,t,m);
      this.atomic(() => {
        this.write("UPDATE turns SET state='running' WHERE id=?",t.id);
        this.write('UPDATE topics SET calls=calls+1 WHERE id=?',topic.id);
      });
      const controller = new AbortController();
      const timer = setTimeout(()=>this.finish(t,null,'超时'),Math.max(1,topic.deadline-Date.now()));
      this.live.set(t.id,{controller,timer});
      Promise.resolve().then(()=>{
        controller.signal.throwIfAborted();
        return this.engine(input,controller.signal);
      }).then(result=>this.finish(t,result),err=>this.finish(t,null,err.message));
    }
    this.notify();
  }

  finish(t,result,error) {
    if (!this.live.has(t.id)) return;
    this.atomic(()=>{
      const topic = this.one('SELECT * FROM topics WHERE id=?',t.topic);
      if (topic.reason) return;
      if (Date.now()>=topic.deadline || error==='超时') return this.end(topic,'已达时间上限');
      const m = this.members(topic.room).find(m=>m.session===t.session);
      if (result?.session!==t.session || typeof result.text!=='string' || result.text.length>16000) {
        const native = m.engine==='cc';
        this.write('UPDATE turns SET state=?,detail=? WHERE id=?',native?'uncertain':'failed',
          error || '会话身份不符或输出无效，请核对执行结果',t.id);
        if (native) this.write("UPDATE seats SET state='uncertain' WHERE session=?",m.session);
      } else {
        this.write("UPDATE turns SET state='done', detail=? WHERE id=?",result.text.trim()?'已回答':'跳过',t.id);
        this.write('UPDATE seats SET synced=? WHERE session=?',t.post,t.session);
        if (m.guest) this.write("UPDATE seats SET state='paused' WHERE session=?",m.session);
        const body = result.text.trim();
        if (body) {
          const post = this.write('INSERT INTO posts(room,author,body,at,actual) VALUES(?,?,?,?,?)',
            topic.room,m.id,body,Date.now(),result.actual??'未报告');
          this.write('UPDATE topics SET replies=replies+1 WHERE id=?',topic.id);
          topic.replies++;
          const next = topic.natural && body.match(/^@([\p{L}\p{N}_-]+)(?=$|[\s，。？！,!?：:])/u)?.[1];
          if (next && next!==m.name && topic.replies<limits.replies) {
            const target = this.members(topic.room).find(p=>p.name===next && p.state==='active' && p.since<topic.id);
            if (target && !this.one("SELECT id FROM turns WHERE topic=? AND member=? AND state IN ('running','queued')",
              topic.id,target.id)) this.queue(topic.id,target,post);
          }
        }
      }
      this.settle(topic);
    });
    this.dispatch();
  }

  close() {
    for (const run of this.live.values()) { clearTimeout(run.timer); run.controller.abort(); }
    this.live.clear();
  }
}
