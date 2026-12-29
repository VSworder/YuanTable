// Only live address-book bindings can exchange a direct message. Tables,
// aliases and task permissions never grant access to this channel.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {check} from './errors.mjs';
import {digest,identity} from './session-wire.mjs';
import {hookSeat,pipePath,consultMarker,markerLimit,turnProof,promptProof} from './task-hook.mjs';
import {inspectEdit} from './edit-hook.mjs';
import {seatLock} from './round-executions.mjs';
import {directMeeting} from './round-meeting.mjs';
import {directCodexTurn} from './codex-session.mjs';
import {openExchange,consultArgs,consultKey,consultRegistration,exchangeRootId} from './yt.mjs';

const unavailable='未核实当前私聊轮次或短讯绑定。请核对通讯录、原会话和钩子。';
const quote=value=>"'"+value.replaceAll("'","''")+"'";
const command='& '+quote(process.execPath)+' '+quote(path.join(import.meta.dirname,'yt.mjs'))+' --consult list';
const random=()=>randomBytes(32).toString('hex');
const routeLifetime=120000;
const replyLimit=98000;
const transcriptTail=1024*1024;
const plainReply=row=>row.type==='PLANNER_RESPONSE' && row.status==='DONE' && !row.tool_calls?.length;

// Both App transcript formats carry the original command. Only accept a
// single optional JSON string wrapper and an exact task description match.
function backgroundCommand(value,description) {
  if(typeof value!=='string') return;
  if(description==='Task Description: '+value) return value;
  try {
    const text=JSON.parse(value);
    if(typeof text==='string' && description==='Task Description: '+text) return text;
  } catch {return;}
}
// The App can post a plain progress reply after moving run_command into
// the background. Only a live consultation may claim this exact tail.
// A RUNNING row on its own is not proof: it can outlive task completion.
function waitingForConsult(s,call,task,note,stamp) {
  if(!Number.isSafeInteger(task.step_index) || task.step_index<1 ||
      call.step_index!==task.step_index-1 || note.step_index!==task.step_index+1 ||
      [call,task,note].some(r=>r.source!=='MODEL' || r.error || r.tool_call) ||
      call.type!=='PLANNER_RESPONSE' || call.status!=='DONE' || !Array.isArray(call.tool_calls) ||
      call.tool_calls.length!==1 || call.tool_calls[0]?.name!=='run_command' ||
      task.type!=='GENERIC' || task.status!=='RUNNING' || task.tool_calls?.length ||
      typeof task.content!=='string' || typeof note.content!=='string' || !note.content.trim()) return false;
  const [,id,description]=task.content.replaceAll('\r\n','\n').split('\n',3);
  if(id!=='Tool is running as a background task with task id: '+s.id+'/task-'+task.step_index) return false;
  const args=call.tool_calls[0].args;
  const command=backgroundCommand(args?.CommandLine,description);
  if(!command) return false;
  const edit=inspectEdit('agy',{cwd:s.cwd,toolCall:{name:'run_command',args:{...args,CommandLine:command}}});
  return edit?.op==='consult' && edit.stamp===stamp;
}
function agyTurn(s,proof,inFlight) {
  // Match the latest complete user envelope, without saving or sending it.
  const fd=fs.openSync(s.file,'r');
  try {
    const {size}=fs.fstatSync(fd),buf=Buffer.alloc(Math.min(size,transcriptTail));
    check(fs.readSync(fd,buf,0,buf.length,size-buf.length)===buf.length && buf.at(-1)===10,unavailable);
    const rows=buf.toString('utf8').trimEnd().split('\n');
    if(size>buf.length) rows.shift();
    for(let i=rows.length-1;i>=0;i--) {
      const row=JSON.parse(rows[i]);
      if(plainReply(row)) {
        if(!inFlight || i!==rows.length-1 || i<2 ||
            !waitingForConsult(s,JSON.parse(rows[i-2]),JSON.parse(rows[i-1]),row,inFlight)) return;
        i-=2;
        continue;
      }
      if(row.type!=='USER_INPUT') continue;
      if(row.source!=='USER_EXPLICIT' || row.status!=='DONE' || !Number.isSafeInteger(row.step_index)) return;
      const msg=row.content?.replaceAll('\r\n','\n').split('\n<ADDITIONAL_METADATA>')[0]
        .match(/^<USER_REQUEST>\n([\s\S]+)\n<\/USER_REQUEST>$/)?.[1];
      if(msg && !/^\s*【(?:圆桌|YuanTable)/.test(msg) && promptProof(msg)===proof)
        return digest([seatLock(s),row.step_index,proof]);
      return;
    }
  } finally {fs.closeSync(fd);}
}
function currentTurn(manager,s,proof,inFlight) {
  const h=manager.wire.access?.hook?.(s.harness);
  check(h?.installed && h.guarded && !h.problem,'未核实本机写前钩子，请在本机接入核对。');
  check(!manager.closed && !manager.turns.owner(s) && !manager.unresolved.has(seatLock(s)) && !manager.wire.blocked(s),
    '原会话正被占用或有待核对回执，请先回圆桌核对。');
  if(s.harness==='codex') {
    const id=directCodexTurn(s);
    if(id && turnProof(id)===proof) return digest([seatLock(s),proof]);
  } else if(s.harness==='agy') return agyTurn(s,proof,inFlight);
}
// A binding's generation changes even on A -> B -> A. Never expose the
// profile, former sessions or native identifiers in the CLI directory.
const bindings=`SELECT binding AS key,data->>'$.id' AS card,data->>'$.name' AS name,
  json_array_length(data,'$.prior') AS generation FROM round_contacts
  WHERE binding=data->>'$.key' AND binding=data->>'$.session.key'
    AND json_type(data,'$.prior')='array' ORDER BY rowid`;
function liveContacts(cards,items) {
  const sessions=new Map();
  for(const s of items) {
    const key=identity(s);
    sessions.set(key,s.problem || sessions.has(key)?null:s);
  }
  const contacts=[];
  for(const {key,card,name,generation} of cards) {
    const session=sessions.get(key);
    if(!session || !card || !name) continue;
    contacts.push({key,name,session,binding:digest([card,key,generation,name,session.file])});
  }
  return contacts;
}
export class Consultations {
  pending=new Map();
  routes=new Map();
  sockets=new Set();
  transfers=new Set();
  constructor(manager,makeDesk) {
    this.manager=manager;
    this.makeDesk=makeDesk;
    this.file=path.join(manager.dir,consultMarker);
    this.bindings=manager.db.prepare(bindings);
    this.refresh();
  }
  info() {
    return {command,problem:this.problem};
  }
  refresh() {
    this.enabled=this.bindings.all().length>=2;
    if(!this.enabled) {
      this.problem=null;
      // A removed card must invalidate the reply, but closing a live pipe
      // here would drop the error itself. Wait for the caller to receive it.
      if(!this.transfers.size) this.close();
      return {enabled:false};
    }
    if(this.server) return this.ready;
    this.problem=null;
    const token=random(),secret=random();
    const server=this.server=net.createServer(s=>this.accept(s));
    server.maxConnections=12;
    server.on('error',()=>{
      if(this.server===server) {
        this.problem='短讯登记失败，请核对通讯录和本机接入。';
        console.error(this.problem);
        this.close();
      }
    });
    this.ready=once(server,'listening').then(()=>{
      if(this.server!==server) return {enabled:false,problem:'协作设置已改变。'};
      // Accept legacy registrations on startup, never inherit their grants.
      consultRegistration(this.file);
      this.registration={token,secret};
      this.publish();
      return {enabled:true};
    }).catch(()=>{
      if(this.server===server) {
        this.problem='短讯通道未就绪，请核对日用版和本机接入。';
        console.error(this.problem);
        this.close();
      }
      return {enabled:false,problem:'短讯通道未就绪，请核对日用版和本机接入。'};
    });
    server.listen(pipePath(token));
    return this.ready;
  }
  publish() {
    // Only an opaque command key and a single-use transport ticket are visible
    // to the CLI. Native identity, turn proof and the command stay out of this file.
    if(this.record) {
      const live=consultRegistration(this.file);
      check(live && JSON.stringify(live)===this.record,'短会登记已变更，请核对当前圆桌。');
    }
    const routes=Object.fromEntries(Array.from(this.routes,([key,slot])=>[key,slot.ticket]));
    const tempId=Object.values(routes).some(r=>r.via==='temp')?exchangeRootId():undefined;
    const record=JSON.stringify({...this.registration,routes,tempId});
    check(Buffer.byteLength(record)<=markerLimit,'短会登记已满，请稍后核对。');
    const temp=this.file+'.'+random()+'.tmp';
    fs.writeFileSync(temp,record,{flag:'wx',mode:0o600});
    try {fs.renameSync(temp,this.file);}
    catch(e) {fs.unlinkSync(temp);throw e;}
    this.record=record;
  }
  close() {
    this.server?.close();
    this.server=null;
    for(const s of this.sockets) s.destroy();
    this.routes.clear();
    for(const channel of this.pending.values()) channel.close();
    this.pending.clear();
    if(this.record) try {
      const info=fs.lstatSync(this.file,{throwIfNoEntry:false});
      if(info?.isFile() && info.nlink===1 && info.size<=markerLimit && fs.readFileSync(this.file,'utf8')===this.record)
        fs.unlinkSync(this.file);
    } catch {console.error('私聊短会登记清理失败，旧登记已失效。');}
    this.record=null;
    this.registration=null;
  }
  find(event,inFlight) {
    check(this.enabled,unavailable);
    const contacts=liveContacts(this.bindings.all(),this.manager.sessions().items);
    const senders=contacts.filter(({session:s})=>hookSeat(s.harness,s.id,s.cwd,s.file)===event.seat);
    check(senders.length===1,'当前原会话没有唯一有效的通讯录身份牌。请先在通讯录核对绑定。');
    const [sender]=senders,speaker=sender.session;
    const turn=currentTurn(this.manager,speaker,event.proof,inFlight);
    check(turn,'无法核实当前私聊轮次，请核对原窗口的最新输入和运行状态。');
    const entries=contacts.filter(c=>seatLock(c.session)!==seatLock(speaker)).map(c=>({
      ...c,code:digest([turn,sender.binding,c.binding]).slice(0,12)
    }));
    return {sender,entries,turn,harness:speaker.harness};
  }
  invoke(event,firstTurn,argv,signal) {
    const {turn,sender,entries}=this.find(event);
    check(turn===firstTurn.turn && sender.binding===firstTurn.binding && argv[0]==='--consult',unavailable);
    if(argv.length===2 && argv[1]==='list') return {contacts:entries.map(({code,name})=>({code,name})),
      usage:entries.length?'本轮最多向一人发一次短讯。把 list 换成联系人码和单行问题，等一次答复。只写可共享的文字，不要附私聊、任务原文、文件或凭据。':
        '暂无其他可用的正式联系人。请核对通讯录绑定与原会话状态。'};
    const matches=entries.filter(e=>e.code===argv[1]);
    check(matches.length===1 && argv.length===3,'短讯联系人码不唯一或已失效，请重新核对通讯录。');
    const [recipient]=matches;
    check(!this.manager.db.prepare("SELECT 1 FROM session_tables WHERE json_extract(data,'$.meeting.consultTurn')=?").get(turn),
      '本次私聊已请教过一位成员。若有待核对回执，请前往工作台，不要重试。');
    // Registration and initial invocation must always see an active native turn.
    // Only revalidation of this already accepted command knows its digest.
    const inFlight=digest(argv);
    const validate=()=>{
      const latest=this.find(event,inFlight);
      check(latest.turn===turn && latest.sender.binding===sender.binding &&
        latest.entries.some(e=>e.binding===recipient.binding),unavailable);
    };
    // Supply only the selected pair to the receipt machinery. No parent
    // peer, shared membership or table selection is required or persisted.
    const pair={seats:[sender.session,recipient.session],names:{[sender.key]:sender.name,[recipient.key]:recipient.name}};
    return directMeeting(this.makeDesk(pair),sender.key,recipient.key,argv[2],turn,validate,signal);
  }
  register(event,stamp) {
    const {turn,harness,sender}=this.find(event);
    const origin={turn,binding:sender.binding};
    check(this.registration && ['codex','agy'].includes(harness),unavailable);
    const key=consultKey(this.registration.secret,stamp);
    const old=this.pending.get(event.seat);
    check(!old?.busy,'已有一次短会在等待答复。');
    // Two identical commands (notably list) cannot share a ticket.
    check(!this.routes.has(key),'相同短会命令仍在等待执行，无法区分来源。请回原窗口核对。');
    old?.close();
    const ticket={id:random(),via:harness==='agy'?'pipe':'temp',until:Date.now()+routeLifetime};
    const slot={ticket,busy:false};
    let timer,stop;
    const retire=()=>{
      if(this.routes.get(key)!==slot) return;
      clearTimeout(timer);
      this.routes.delete(key);
      this.publish();
    };
    slot.close=()=>{
      clearTimeout(timer);
      stop?.();
      if(this.pending.get(event.seat)===slot) this.pending.delete(event.seat);
      try {retire();} catch {console.error('短会登记清理失败，原登记已失效。');}
    };
    slot.run=async(argv,signal)=>{
      check(this.routes.get(key)===slot && this.pending.get(event.seat)===slot &&
        ticket.until>Date.now() && consultArgs(argv) && digest(argv)===stamp,'短会写前登记已失效或命令不匹配，请回原窗口核对。');
      signal.throwIfAborted();
      this.transfers.add(signal);
      signal.addEventListener('abort',()=>{
        this.transfers.delete(signal);
        if(this.pending.get(event.seat)===slot) this.pending.delete(event.seat);
        if(this.server && !this.enabled && !this.transfers.size) this.close();
      },{once:true});
      slot.busy=true;
      try {
        retire();
        return await this.invoke(event,origin,argv,signal);
      } finally {slot.busy=false;}
    };
    try {
      if(ticket.via==='temp') stop=openExchange(ticket.id,stamp,ticket.until,slot.run);
      this.pending.set(event.seat,slot);
      this.routes.set(key,slot);
      timer=setTimeout(slot.close,Math.max(0,ticket.until-Date.now()));
      this.publish();
    } catch {
      this.routes.delete(key);
      slot.close();
      check(false,ticket.via==='temp'?'无法登记 Codex 加密短会通道，请核对临时目录和圆桌数据目录。':
        '无法登记反重力短会管道，请核对圆桌数据目录。');
    }
  }
  async answer(socket,{consult,argv}) {
    let slot;
    try {
      check(this.registration && consultArgs(argv),'短会命令格式错误。');
      const match=this.routes.get(consultKey(this.registration.secret,digest(argv)));
      check(match?.ticket.via==='pipe' && match.ticket.id===consult,
        '反重力短会未匹配到本条命令的写前钩子登记，请回圆桌核对。');
      slot=match;
      const controller=new AbortController();
      socket.setTimeout(replyLimit);
      socket.once('close',()=>controller.abort());
      const result=await slot.run(argv,controller.signal);
      socket.end(JSON.stringify({ok:true,...result}));
    } catch(e) {
      socket.end(JSON.stringify({ok:false,error:e.code==='INVALID'?e.message:'短会管道核验异常，请回圆桌核对，勿重复邀请。'}));
    } finally {slot?.close();}
  }
  accept(socket) {
    this.sockets.add(socket);
    socket.on('close',()=>this.sockets.delete(socket));
    socket.on('error',()=>socket.destroy());
    socket.setTimeout(5000,()=>socket.destroy());
    let line='';
    socket.setEncoding('utf8');
    socket.on('data',chunk=>{
      line+=chunk;
      if(line.length>8192) return socket.destroy();
      if(!line.includes('\n')) return;
      socket.removeAllListeners('data');
      try {
        const e=JSON.parse(line),stamp=e.edit?.stamp;
        if(Object.hasOwn(e,'consult')) return this.answer(socket,e);
        check(line.length<=1024 && e.edit?.op==='consult' &&
          [stamp,e.seat,e.proof].every(k=>typeof k==='string' && /^[0-9a-f]{64}$/.test(k)),unavailable);
        this.register({seat:e.seat,proof:e.proof},stamp);
        socket.end('ok');
      } catch(e) {socket.end(e.code==='INVALID'?e.message:unavailable);}
    });
  }
}
