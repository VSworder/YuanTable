import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { desktopIndex } from './relay/index.mjs';
import { DesktopBridge, snapshot, readTurn, desktopEvidence, verified } from './relay/agy-desktop.mjs';
import { findCodex, codexIndex, pinCodex, resumeCodex, codexReceipt, codexHookTurn, queueCodex, checkQueueSupport } from './codex-session.mjs';
import {hookAdapters,promptProof,turnProof} from './task-hook.mjs';
import { check,quotaCode } from './errors.mjs';
import {armParticipant} from './participant.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const identity = s => digest([s.harness,s.source,s.id,s.cwd,s.originFile ?? s.file]);
export const problem = e => quotaCode(e.code)?'服务商报告额度耗尽，请核对原窗口。':
  e.code==='PLAN_STOP'?'协作已暂停或到期，未投递、未扣次。':e instanceof SyntaxError || (e.code && e.code!=='INVALID') ?
  '本机记录或接入文件不可用，请检查安装目录和会话状态。' : e.message;

function desktopPin({size,step,ino,birthtimeMs,anchor}) {
  return {size,step,ino,birthtimeMs,anchor:digest(anchor)};
}

// A failed bridge operation retains its original pending ticket. This read
// only refines the stop reason and can never accept a reply or grant a retry.
export function desktopQuota(cfg,{item,pin,prompt}) {
  const base=snapshot(cfg,item.id,{through:pin.size});
  if(digest(desktopPin(base))!==digest(pin))return false;
  const {rows}=desktopEvidence(base);
  const first=rows[0],last=rows.at(-1);
  return first?.source==='USER_EXPLICIT' && first.type==='USER_INPUT' && first.status==='DONE' &&
    first.content?.replace(/\r\n/g,'\n').split('\n<ADDITIONAL_METADATA>')[0]===
      '<USER_REQUEST>\n'+prompt.replace(/\r\n/g,'\n')+'\n</USER_REQUEST>' &&
    !rows.slice(1).some(r=>r.type==='USER_INPUT') &&
    last.source==='SYSTEM' && last.type==='ERROR_MESSAGE' && last.status==='DONE' &&
    [last.error_code,last.error?.code,last.error?.reason].some(quotaCode);
}

// Only adapters with a complete native send/recovery path are selectable.
const adapters = new Map([
  ['codex',{
    name:'Codex',list:w=>codexIndex(w.home,w.exe),
    route:pin=>pin.writer?'queue':'exec',
    verifyHook(job,proof) {
      const turn=codexHookTurn(job);
      return !!turn && turnProof(turn)===proof;
    },
    pin(w,s,allowBusy=false) {
      const pin=pinCodex(s,{allowBusy});
      if(pin===null) return null;
      check(!pin.writer || pin.held,'Codex 存在占用标记，无法确认原进程是否接收消息。请回原窗口核对。');
      return pin;
    },
    receipt(w,{item,pin,prompt,route,turn}) {
      return codexReceipt(item,pin,prompt,route==='queue',turn,{sealing:true});
    },
    async send(w,{item,pin,prompt,route},signal,activity,deliver) {
      const options={...w.options.codex,exe:w.exe,env:{...(w.options.codex?.env || process.env),CODEX_HOME:w.home}};
      const reply=route==='queue' ? await queueCodex(item,pin,prompt,signal,options,activity)
        : await resumeCodex(item,pin,prompt,signal,options);
      signal.throwIfAborted();
      deliver(reply);
    },
    recover(w,{item,pin,prompt,route,turn},signal,deliver) {
      const reply=codexReceipt(item,pin,prompt,route==='queue',turn);
      signal.throwIfAborted();
      deliver(reply);
    }
  }],
  ['agy',{
    name:'Antigravity App',route:()=>'sidecar',
    verifyHook:(job,proof)=>proof===promptProof(job.prompt),
    list(w) {
      const index=desktopIndex(w.cfg);
      check(index.size,'未读到 Antigravity App 会话索引。');
      return Array.from(index,([id,{cwd,title}])=>{
        const file=path.join(w.cfg.desktopBrainDir,id,'.system_generated','logs','transcript.jsonl');
        const stat=fs.statSync(file,{throwIfNoEntry:false});
        const issue=!cwd?'无法确认原工作区':!stat?'未找到桌面记录':null;
        return {id,harness:'agy',source:'desktop',title:title || '未命名会话',file,
          cwd,problem:issue,time:stat?.mtimeMs || 0};
      });
    },
    pin(w,s,allowBusy=false) {
      check(desktopIndex(w.cfg).get(s.id)?.cwd===s.cwd,'反重力工作区已变化。');
      const base=snapshot(w.cfg,s.id,{allowBusy});
      return base===null?null:desktopPin(base);
    },
    receipt(w,{item,pin,prompt,participant}) {
      const base=snapshot(w.cfg,item.id,{through:pin.size});
      check(digest(desktopPin(base))===digest(pin),'反重力原会话历史已变化，请核对。');
      return readTurn(base,prompt,participant?.expected);
    },
    blocked:(w,s)=>fs.existsSync(path.join(w.cfg.dataDir,'desktop-pending',s.id+'.json')),
    send:(w,job,signal,activity,deliver,reviews,ready)=>w.sendDesktop(job,signal,activity,deliver,reviews,ready),
    async recover(w,{item,peer,messageId,participant},signal,deliver) {
      const cfg=w.scoped(peer,item);
      check(w.bridge.reservation(cfg,peer,item)===digest([peer,messageId]),'没有匹配该发言的桌面回执。');
      const ok=await w.bridge.recover(cfg,peer,item,()=>!signal.aborted,deliver,w.options.timing?.stableMs,participant?.expected);
      check(ok,'该投递已经核对，未重发。');
    }
  }],
  ['cc',{name:'Claude Code'}],
  ['opencode',{name:'OpenCode'}],
  ['dsh',{name:'DSH'}]
]);
export const engines=Array.from(adapters,([id,a])=>({id,name:a.name,
  hooks:a.verifyHook && hookAdapters.has(id)?['PreToolUse',hookAdapters.get(id).checkpoint,'Stop',
    ...(id==='codex'?['PermissionRequest']:[])]:[],
  ready:['list','pin','route','send','recover'].every(k=>typeof a[k]==='function')}));
function adapter(s) {
  const info=engines.find(e=>e.id===s.harness);
  check(info?.ready,(info?.name || '该引擎')+' 暂未接入原会话圆桌。');
  return adapters.get(info.id);
}
export const routeFor=(s,pin)=>adapter(s).route(pin);
export const engineName=s=>adapter(s).name;
export const verifyHook=(job,proof)=>adapter(job.item).verifyHook?.(job,proof)===true;

export class SessionWire {
  bridge = new DesktopBridge();
  #dispatches = [];
  last = 0;
  constructor(dir, options={}) {
    this.options = options;
    this.participantDir=path.join(dir,'participant');
    this.cfg = { dataDir:dir, enabled:true, desktopBrainDir:options.brain ||
      path.join(os.homedir(),'.gemini','antigravity','brain') };
    this.home = options.home || process.env.CODEX_HOME || path.join(os.homedir(),'.codex');
    this.exe = options.exe || findCodex();
    this.descriptor = path.join(dir,'table-sidecar.json');
  }

  start() {
    if (this.server || this.sidecarAllowed===false) return;
    this.error = null;
    const server = this.server = createServer((req,res)=>{
      if (this.server!==server || req.url!=='/agy-desktop' || req.method!=='POST' || !this.token)
        return res.writeHead(404).end();
      if(this.binding) {
        const h=req.headers;
        const data=h['x-yuan-nonce']+'/'+h['x-yuan-action']+'\n'+this.binding;
        if(h['x-yuan-binding']!==this.binding || !verified(this.token,data,h['x-yuan-binding-proof']))
          return res.writeHead(403).end();
      }
      const slot=this.#dispatches[0];
      const action=req.headers['x-yuan-action'];
      // A delivery acknowledgement and the claim that produced it must use
      // the same token. Never let a later grant acknowledge an older request.
      if (action!=='claim' && (!slot?.requestId || slot.server!==server ||
          !['sent','rejected','unknown'].some(s=>action===s+'/'+slot.requestId)))
        return res.writeHead(403).end();
      const reply = this.bridge.poll(this.token,req.headers);
      if (!reply) return res.writeHead(403).end();
      if(action==='claim' && reply.payload!=='null') {
        const task=JSON.parse(reply.payload);
        if(!slot?.published || slot.server!==server || slot.requestId || task.peerId!==slot.grant.peer ||
          task.item.id!==slot.grant.sessionId || task.item.cwd!==slot.grant.workspace)
          return res.writeHead(403).end();
        slot.requestId=task.requestId;
        // Bound a lost acknowledgement beyond the Sidecar's 5 s claim,
        // 15 s invoke and 3.5 s response windows. Keep the per-session lock
        // and native receipt check intact even when we free the transport.
        slot.timer=setTimeout(()=>this.#release(slot),30000);
      }
      this.last = Date.now();
      res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(reply));
      if(action!=='claim') this.#release(slot);
    });
    server.on('error',()=>{if(this.server===server) {this.error='无法打开本机回环端口。';this.close();}});
    server.listen(0,'127.0.0.1',()=>{
      if (this.server!==server) return;
      try { this.publish(null); }
      catch { this.error='无法创建本机接入文件。';this.close(); }
    });
  }
  get connected() { return !!this.server && Date.now()-this.last<4500; }
  publish(grant) {
    const token = randomBytes(32).toString('hex');
    const data = {token,port:this.server.address().port,grant};
    const tmp = this.descriptor+'.tmp';
    try {
      fs.writeFileSync(tmp,JSON.stringify(data),{mode:0o600,flush:true});
      fs.renameSync(tmp,this.descriptor);
      this.token=token;
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  }
  close() {
    if (!this.server) return;
    this.server.close();
    this.server.closeAllConnections();
    this.server=null;
    this.last=0;
    if (this.token && fs.existsSync(this.descriptor)) fs.unlinkSync(this.descriptor);
    this.token=null;
  }

  list() {
    this.access?.configureWire(this);
    this.start();
    const errors=[],items=[];
    for (const e of engines.filter(e=>e.ready)) {
      try { items.push(...adapters.get(e.id).list(this)); }
      catch (err) { errors.push(e.name+' · '+(err.code==='INVALID'?err.message:'会话索引或记录不可读，请检查安装与配置。')); }
    }
    const ids=new Set(), duplicates=new Set();
    for (const s of items) {
      const key=s.harness+s.id;
      if (ids.has(key)) duplicates.add(key);
      ids.add(key);
    }
    for (const s of items) {
      if (duplicates.has(s.harness+s.id)) s.problem='检测到重复会话编号';
      s.title=String(s.title).replace(/\s+/g,' ').slice(0,140);
    }
    return {errors,items:items.sort((a,b)=>(b.time||0)-(a.time||0))};
  }

  pin(s) {
    check(!s.problem,s.problem);
    return adapter(s).pin(this,s);
  }
  probe(s) {
    check(!s.problem,s.problem);
    const pin=adapter(s).pin(this,s,true);
    return pin===null?{busy:true}:{busy:false,pin};
  }
  // A post-delivery pin can advance another desk's preview only if the entire
  // interval since the old pin contains this exact, single native turn.
  seal(job,reply) {
    const {item,pin,route}=job,a=adapter(item);
    check(route===a.route(pin) && typeof reply==='string' && reply.trim(),'无法核对本轮回执。');
    const next=this.pin(item);
    check(a.receipt(this,job)===reply && digest(next)===digest(this.pin(item)),
      '回执与原会话最新记录不一致，请重新核对。');
    return next;
  }
  checkQueue() {
    checkQueueSupport(this.exe,this.options.codex?.env || process.env);
  }
  grant(peer,s) {
    return {peer,sessionId:s.id,workspace:s.cwd};
  }
  scoped(peer,s) {
    return {...this.cfg, desktopRelay:{enabled:true,grants:[this.grant(peer,s)]}};
  }

  // The installed component has one grant field. Only its send-message
  // exchange needs exclusive access: model turns and approvals can overlap.
  #release(slot) {
    const i=this.#dispatches.indexOf(slot);
    if(i===-1) return; // Late completion of a turn cannot revoke a newer grant.
    this.#dispatches.splice(i,1);
    if(i!==0) return;
    clearTimeout(slot.timer);
    try {
      if(slot.published && this.server===slot.server) this.publish(null);
    } catch {
      this.error='反重力授权更新失败，已停止本机接入。';
      this.close();
    } finally {
      this.#dispatches[0]?.ready.resolve();
    }
  }
  async sendDesktop({item,pin,peer,prompt,messageId,participant},signal,activity,deliver,reviews,ready) {
    signal.throwIfAborted();
    check(this.connected,'反重力 Sidecar 离线，未发送。');
    const slot={grant:this.grant(peer,item),server:this.server,ready:Promise.withResolvers()};
    this.#dispatches.push(slot);
    try {
      if(this.#dispatches[0]!==slot) {
        signal.addEventListener('abort',slot.ready.resolve,{once:true});
        activity?.('等待反重力投递通道');
        await slot.ready.promise;
        signal.throwIfAborted();
      }
      check(this.server===slot.server && this.connected,'反重力 Sidecar 已断开，未发送。');
      check(digest(this.pin(item))===digest(pin),'等待投递时原会话已变化，请重新预览。');
      ready?.();
      this.publish(slot.grant);
      slot.published=true;
      await this.bridge.run(this.scoped(peer,item),peer,item,prompt,()=>!signal.aborted && slot.server===this.server,
        {...this.options.timing,messageId,activity,deliver,reviews,participantHash:participant?.expected,
          checkBase:base=>check(digest(desktopPin(base))===digest(pin),'桌面会话已变化，请核对后再发。')});
    } finally {
      signal.removeEventListener('abort',slot.ready.resolve);
      this.#release(slot);
    }
  }
  blocked(s) {
    return adapter(s).blocked?.(this,s) ?? false;
  }
  async send(job,signal,activity,deliver,reviews,ready) {
    const a=adapter(job.item);
    check(job.route===a.route(job.pin),'投递方式未经确认。');
    const finish=armParticipant(this.participantDir,job);
    let delivered=false;
    try {
      await a.send(this,job,signal,activity,deliver,reviews,ready);
      delivered=true;
    } catch(e) {
      if(!signal.aborted && e.code!=='PLAN_STOP' && job.item.harness==='agy' && (job.work?.coopId||job.kind==='meetingReply')) {
        let exhausted;
        try {exhausted=desktopQuota(this.cfg,job);}
        catch {throw new Error(problem(e)+' 无法核实原生额度状态，请核对原窗口。');}
        check(!exhausted,'反重力报告额度耗尽。','quota_exhausted');
      }
      throw e;
    } finally {finish?.(delivered);}
  }
  async recover(job,signal,deliver) {
    await adapter(job.item).recover(this,job,signal,deliver);
  }
}
