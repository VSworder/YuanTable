import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { check } from './errors.mjs';
import { digest, engineName, identity } from './session-wire.mjs';
import { seatLock } from './round-executions.mjs';
import { publicSource } from './round-context.mjs';

// A card follows a job. A native identity, not a card ID or label, always owns
// its own receipts, requests, reading position and past statements.
const short = s => s.id.slice(-6);
const title = t => t.title || '原会话圆桌 · '+t.peer.slice(-6);
const inDesk = (t,key) => t?.seats.find(s=>identity(s)===key);
const describe = s => ({key:identity(s),id:s.id,harness:s.harness,engine:engineName(s),
  title:s.title,cwd:s.cwd,source:s.source,time:s.time??0});
function plain(text,limit) {
  check(typeof text==='string' && text.length<=limit && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text),
    '请使用不超过 '+limit+' 字的单行文字。');
  return text.trim();
}
function nickname(value) {
  const label=plain(value,24);
  check(label && !/^[0-9]|[@＠【】「」<>｜|、,，:：#]/u.test(label) &&
    !['用户','用户决定','系统','你'].includes(label),'请填写 1–24 字的昵称，不以数字开头，不能使用保留称呼、点名或分隔符。');
  return label;
}
function uniqueNames(t) {
  const labels=t.seats.map(s=>t.names[identity(s)].normalize('NFKC').toLowerCase());
  check(new Set(labels).size===labels.length,'「'+title(t)+'」存在同名成员，请先设置不同的本桌备注。');
}
function defaultName(t,item) {
  const stem=engineName(item);
  const current=new Set(t.seats.map(s=>t.names[identity(s)].normalize('NFKC').toLowerCase()));
  let label=stem;
  for(let index=2;current.has(label.toLowerCase());index++) label=stem+' '+index;
  return label;
}

// Inspect only user-selected, catalogued local transcripts. Do not search tool
// output, reasoning, system text or metadata. Never return any matching text.
function publicText(s,row) {
  if(s.harness==='codex') {
    const p=row?.payload;
    if(row?.type==='event_msg') {
      if(p?.type==='user_message') return p.message;
      if(p?.type==='item_completed' && p.item?.type==='UserMessage' && p.thread_id===s.id &&
         Array.isArray(p.item.content)) return p.item.content.map(c=>c?.text).join('\n');
      if(p?.type==='task_complete') return p.last_agent_message;
      if(p?.type==='agent_message' && p.phase==='final_answer') return p.message;
    }
    if(row?.type==='response_item' && p?.type==='message' &&
       p.role==='assistant' && p.phase==='final_answer' && Array.isArray(p.content))
      return p.content.filter(c=>c?.type==='output_text')
        .map(c=>c.text).join('\n');
  } else if(s.harness==='agy' && row?.status==='DONE' && typeof row.content==='string') {
    if(row.type==='USER_INPUT' && row.source==='USER_EXPLICIT') return row.content.split('<ADDITIONAL_METADATA>')[0];
    if(row.type==='PLANNER_RESPONSE' && row.source==='MODEL' && !row.tool_call &&
       (row.tool_calls==null || Array.isArray(row.tool_calls) && !row.tool_calls.length))
      return row.content;
  }
}
function locate(s,phrase) {
  if(!s || s.problem || !s.file || !path.isAbsolute(s.file) || /^[\\/]{2}/.test(s.file) ||
    !/\.jsonl$/i.test(s.file)) return 'unavailable';
  try {
    const st=fs.lstatSync(s.file);
    if(!st.isFile() || st.isSymbolicLink() || /^[\\/]{2}/.test(fs.realpathSync.native(s.file))) return 'unavailable';
    const size=Math.min(st.size,2*1024*1024),bytes=Buffer.alloc(size),fd=fs.openSync(s.file,'r');
    try {
      if(fs.readSync(fd,bytes,0,size,st.size-size)!==size) return 'unavailable';
    } finally { fs.closeSync(fd); }
    let partial=size<st.size || !!s.state;
    const lines=bytes.toString('utf8').split('\n');
    if(size<st.size) lines.shift();
    for(const line of lines) {
      if(!line.trim()) continue;
      let row;
      try {row=JSON.parse(line);} catch {partial=true;continue;}
      const text=publicText(s,row);
      if(typeof text==='string' && text.includes(phrase)) return 'matched';
    }
    return partial?'partial':'missed';
  } catch { return 'unavailable'; }
}

function checkDesk(r,t,changingSeats) {
  const label='「'+title(t)+'」';
  check(!t.pending && !t.executions?.length && !t.card,label+'有未决回执或待答卡片，请先处理。');
  if(!changingSeats) return;
  check(!t.coop,label+'已有协作计划，先结束计划再更换成员。');
  check(!t.budget?.paused,label+'有暂停中的讨论，请先结束本轮。');
  check(!r.edits.open().some(e=>e.peer===t.peer) && !r.batches.live().some(e=>e.peer===t.peer),
    label+'有未结清的编辑权或 Git 批次。');
}
function available(r,key) {
  const item=r.items.get(key);
  check(item && !item.problem,'请刷新并选择可用的本机原会话。');
  check(!r.unresolved.has(seatLock(item)) && !r.wire.blocked(item),'该会话仍有待核对的回执。');
  return item;
}
function remember(t,key,retired=false) {
  const label=t.names[key];
  for(const post of t.posts) {
    if(post.author===key) {
      post.originalSpeaker??=label;
      if(retired && !post.originalSpeaker.endsWith('（原席）')) post.originalSpeaker+='（原席）';
    }
    if(post.to===key) {
      post.originalTarget??=label;
      if(retired && !post.originalTarget.endsWith('（原席）')) post.originalTarget+='（原席）';
    }
  }
  if(retired) {
    const before=inDesk(t,key);
    (t.formerSeats??={})[key]=describe(before);
    t.names[key]=label+'（原席 '+short(before)+'）';
    delete t.members[key];
  }
}

// A history choice changes future unread eligibility, never receipt proof.
// The user can still explicitly quote older public posts in a send preview.
function handover(t,key,history,numbers) {
  check(['none','decisions','minutes','selected','all'].includes(history),'请核对新席的补收范围。');
  if(history==='selected') check(Array.isArray(numbers) && numbers.length>0 && numbers.length<=8 &&
    numbers.every(n=>publicSource(t,n)) && new Set(numbers).size===numbers.length,
    '请指定 1 至 8 条不同的本桌公开原话编号。');
  const ignored=new Set(t.ignored?.[key]??[]),chosen=[];
  const received=new Set(t.received?.[key]??[]);
  for(let i=Math.max(t.read[key]??0,t.skipped[key]??0);i<t.posts.length;i++) {
    const p=t.posts[i],n=i+1;
    if(!publicSource(t,n) || p.author===key || received.has(n)) continue;
    if(history==='all' || history==='selected' && numbers.includes(n) ||
       history==='decisions' && p.kind==='decision' ||
       history==='minutes' && ['decision','closing'].includes(p.kind)) {
      ignored.delete(n);
      chosen.push(n);
    } else ignored.add(n);
  }
  (t.ignored??={})[key]=[...ignored];
  t.read[key]??=0;
  delete t.seenModes[key];
  return chosen;
}

export class RoundMembers {
  constructor(db) {
    this.db=db;
    db.exec('CREATE TABLE IF NOT EXISTS round_contacts (binding TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)))');
  }
  cards() {
    return this.db.prepare('SELECT data FROM round_contacts ORDER BY rowid').all().map(row=>JSON.parse(row.data));
  }
  catalog(items) {
    const labels=new Map(this.cards().map(card=>[card.key,card.name]));
    return items.map(s=>labels.has(s.key)?{...s,label:labels.get(s.key)}:s);
  }
  setup(t,source,aliases) {
    if(source) {
      for(const key of Object.keys(t.names)) t.names[key]=source.names[key];
      if(source.members) t.members=structuredClone(source.members);
      return;
    }
    const byKey=new Map(this.cards().map(card=>[card.key,card]));
    if(aliases!=null) check(typeof aliases==='object' && !Array.isArray(aliases) &&
      Object.keys(aliases).every(key=>inDesk(t,key)),'备注和建桌名单不一致。');
    for(const key of Object.keys(t.names)) {
      const card=byKey.get(key),alias=aliases?.[key]?nickname(aliases[key]):null;
      if(!card && !alias) continue;
      (t.members??={})[key]={id:card?.id,alias};
      t.names[key]=alias||card.name;
    }
    uniqueNames(t);
  }
  command(r,c) {
    const t=r.table;
    check(!r.closed && !r.busy && r.items && (c.peer??null)===(t?.peer??null),'请刷新并核对当前圆桌。');
    if(c.op==='round.members.list') {
      return {cards:this.cards(),seats:t?.members??{},former:t?.formerSeats??{},direct:r.manager.consult.info()};
    }
    if(c.op==='round.members.find') {
      const text=plain(c.text,256);
      check(text.length>=2 && Array.isArray(c.keys) && c.keys.length>0 && c.keys.length<=12 &&
        new Set(c.keys).size===c.keys.length && c.keys.every(key=>r.items.has(key)),
        '请选择 1 至 12 条本机候选会话，并提供至少两个字的原话。');
      const fresh=new Map(r.manager.sessions().items.map(s=>[identity(s),s]));
      return c.keys.map(key=>{
        const current=fresh.get(key);
        return {key,result:current && current.file===r.items.get(key).file?locate(current,text):'unavailable'};
      });
    }
    const prior=this.review;
    this.review=null;
    r.review=null;
    const apply=c.op==='round.members.apply';
    check(apply || c.op==='round.members.preview','未知的成员操作。');
    if(apply) check(prior && prior.token===c.token && prior.expires>Date.now() &&
       c.confirmed===true && (prior.input.peer??null)===(t?.peer??null),'成员预览已失效，请重新核对。');
    const data=apply?prior.input:structuredClone(c);
    const {action,key,target}=data;
    const cards=this.cards(),card=cards.find(card=>card.key===key);
    const deleting=action==='delete';
    const global=deleting || action==='profile' || action==='replace' && data.global===true;
    const switching=action==='replace',joining=action==='join',leaving=action==='remove';
    const structural=switching||joining||leaving;
    check(['register','attach','alias','profile','replace','join','remove','delete'].includes(action),'未知的名片操作。');
    const touched=new Map();
    if(global) {
      check(card,'该联系人绑定已变化，请刷新。');
      if(deleting) check(card.id===data.cardId,'身份牌已变化，请刷新后重新核对。');
      for(const row of this.db.prepare('SELECT peer,data FROM session_tables WHERE instr(data,?)>0').iterate(card.id)) {
        const desk=row.peer===t?.peer?structuredClone(t):JSON.parse(row.data);
        if(desk.members?.[key]?.id!==card.id) continue;
        check(inDesk(desk,key),'关联席位已变化，请刷新后重新核对。');
        touched.set(row.peer,desk);
      }
    } else if(action!=='register' || inDesk(t,key)) {
      check(t && (joining || inDesk(t,key)),'该席已离开本桌，不能自动绑定替代会话。');
      touched.set(t.peer,structuredClone(t));
    }
    const pick=switching?target:key;
    const candidate=switching||joining||action==='register'||action==='attach'?available(r,pick):null;
    if(candidate) {
      const fresh=r.manager.sessions().items.filter(s=>identity(s)===pick);
      check(fresh.length===1 && !fresh[0].problem && fresh[0].file===candidate.file,'会话目录或分段已变，请刷新后核对。');
    }
    const alias=!deleting && data.alias?nickname(data.alias):null;
    let after;
    if(action==='register' || action==='profile') {
      check(action==='profile'||!cards.some(x=>seatLock(x.session)===seatLock(candidate)),
        '本机已有该原会话的联系人，请关联原名片或核对换绑。');
      const name=nickname(data.name);
      check(!cards.some(x=>x.key!==key && x.name.normalize('NFKC').toLowerCase()===name.normalize('NFKC').toLowerCase()),
        '通讯录已有相同昵称，请换个名字。');
      after={...(card??{id:randomUUID(),key,session:describe(candidate),prior:[]}),
        name,role:plain(data.role??'',80),avatar:plain(data.avatar??'',4)};
    }
    if(switching) {
      check(target!==key,'请选另一条原会话。');
      if(global) {
        check(!cards.some(x=>x.key!==key && seatLock(x.session)===seatLock(candidate)),'新会话已持有另一张正式身份牌。');
        after={...card,key:target,session:describe(candidate),prior:[...card.prior,card.session]};
      } else check(!t.members?.[key]?.id,'正式成员换绑必须核对所有关联圆桌。');
    }
    if(action==='attach') check(card && !t.members?.[key]?.id,'请核对要关联的名片。');
    const effects=[];
    for(const desk of touched.values()) {
      check(!r.manager.active(desk.peer),'「'+title(desk)+'」正在运行或排队，请先处理。');
      checkDesk(r,desk,structural);
      desk.members??={};
      const old=inDesk(desk,key);
      const priorLabel=desk.names[key];
      if(switching||leaving) {
        check(!r.unresolved.has(seatLock(old)) && !r.wire.blocked(old),'原席有待核对回执。');
        check(!desk.requests?.some(q=>[q.from,q.to].includes(key) && !['accepted','cancelled'].includes(q.status)),
          '原席仍有未结束的编号请求，请先验收或取消。');
        check(!desk.dependencies?.some(d=>d.state!=='resolved' &&
          [d.from,d.to].some(n=>desk.posts[n-1]?.to===key || desk.boardBindings?.[n]?.to===key)),
          '原席仍有未结束的协作依赖，请先核对交付并结束等待。');
      }
      let selected=[];
      if(deleting) {
        // The seat stays in place. Freeze its displayed name as a local alias,
        // without touching past statements, receipts or the active round.
        desk.members[key]={alias:priorLabel};
      } else if(structural) {
        if(desk.budget) {desk.budget.ended=true;delete desk.budget.again;}
        const slot=joining?desk.seats.length:desk.seats.indexOf(old);
        const bind=joining?{id:card?.id,alias}:desk.members[key]??{};
        const label=joining?alias||card?.name||defaultName(desk,candidate):desk.names[key];
        if(!joining) remember(desk,key,true);
        if(leaving) {
          check(desk.seats.length>2,'每桌至少保留两席。可先邀请替代成员。');
          desk.seats.splice(slot,1);
        } else {
          check(!desk.seats.some(s=>(joining || s!==old) && seatLock(s)===seatLock(candidate)),'「'+title(desk)+'」中该原会话已在席。');
          desk.seats[slot]=candidate;
          desk.members[pick]=bind;
          desk.names[pick]=label;
          selected=handover(desk,pick,t?.peer===desk.peer?data.history??'none':'none',data.numbers);
        }
      } else {
        const binding=desk.members[key]??={};
        remember(desk,key);
        if(action==='alias') {
          binding.alias=alias;
          check(alias || binding.id && binding.id===card?.id,'请填写本桌临时昵称。');
          desk.names[key]=alias||card.name;
        } else if(action==='register'||action==='attach') {
          binding.id=(after??card).id;
          binding.alias=alias;
          desk.names[key]=alias||(after??card).name;
        } else if(!binding.alias) desk.names[key]=after.name;
      }
      uniqueNames(desk);
      if(structural || deleting || priorLabel!==desk.names[key]) delete desk.consultations;
      // Tell each returning member exactly once on their next approved
      // discussion turn. Renaming must not reset or forge a read receipt.
      if(structural || priorLabel!==desk.names[key])
        desk.rosterChanged=Object.fromEntries(desk.seats.filter(s=>desk.read[identity(s)]).map(s=>[identity(s),true]));
      effects.push({peer:desk.peer,title:title(desk),before:old?old.id:null,
        label:leaving?desk.names[key]:desk.names[pick],selected});
    }
    const fingerprint=digest([card,Array.from(touched,([id])=>this.db.prepare('SELECT data FROM session_tables WHERE peer=?').get(id)?.data),
      effects,candidate?describe(candidate):null]);
    if(!apply) {
      const token=randomUUID();
      this.review={token,input:data,expires:Date.now()+120000,fingerprint};
      return {token,effects};
    }
    check(fingerprint===prior.fingerprint,'受影响的圆桌或会话已改变，请重新核对。');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if(deleting) {
        // Only unlink the reviewed card. Do not bump table activity or
        // serialize the live session snapshot over an older stored record.
        const unlink=this.db.prepare(`UPDATE session_tables SET data=json_remove(json_set(data,?,json(?)),'$.consultations')
          WHERE peer=? AND json_extract(data,?)=?`);
        const memberPath='$.members."'+key+'"';
        for(const desk of touched.values()) {
          check(unlink.run(memberPath,JSON.stringify(desk.members[key]),desk.peer,memberPath+'.id',card.id).changes===1,
            '关联席位已变化，请重新核对。');
        }
        check(this.db.prepare("DELETE FROM round_contacts WHERE binding=? AND json_extract(data,'$.id')=?")
          .run(key,card.id).changes===1,'身份牌已变化，请重新核对。');
      } else if(after) {
        if(card) this.db.prepare('DELETE FROM round_contacts WHERE binding=?').run(key);
        this.db.prepare('INSERT INTO round_contacts(binding,data) VALUES(?,?)').run(after.key,JSON.stringify(after));
      }
      if(!deleting) for(const desk of touched.values()) r.write(desk);
      this.db.exec('COMMIT');
    } catch(e) {this.db.exec('ROLLBACK');throw e;}
    // Registration and rebinding also work with no open or linked desks.
    if(after || deleting) r.manager.consult.refresh();
    if(deleting && t && touched.has(t.peer)) {
      t.members[key]=touched.get(t.peer).members[key];
      delete t.consultations;
    } else if(t && touched.has(t.peer)) {
      const changed=touched.get(t.peer);
      changed.seats=changed.seats.map(s=>r.items.get(identity(s))??{...s,problem:'原会话缺席或工作区已变化'});
      r.select(changed);
    }
    r.notify();
    return this.command(r,{op:'round.members.list',peer:t?.peer});
  }
}
