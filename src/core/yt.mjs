// A task grant dies with its desktop pipe registration. Meetings have their
// own opt-in and a per-command proof, even if the task can also edit files.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import {createHash,createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';

// An exchange is opened by a verified PreToolUse, never by a CLI request.
// Only two fixed-size-bounded, authenticated messages cross the temp dir.
// Keep this CLI self-contained for standalone deployments.
export const cliDigest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const location=(secret,stamp,root=os.tmpdir())=>path.join(root,'YuanTable-'+cliDigest(['ask',secret,stamp]));
const expired='本次短会通道未就绪或已失效。请核对原会话、钩子和系统临时目录，不要重试。';
const uncertain='短会通道中断，结果未确认。请回圆桌核对，不要重复投递。';
const missingHook='没有本条命令对应的有效写前钩子登记。请核对原会话的 PreToolUse、命令参数和圆桌安装路径，勿自动重试。';
const badRegistry='私聊短会登记无法读取或格式不符。请核对正在运行的圆桌和本机接入。';
const hex=v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
// A packaged Windows client can have a private TEMP while its desktop
// host uses the same user's ordinary Temp. The marker never supplies a
// filesystem path. Match the directory before opening any exchange.
export function exchangeRootId(root=os.tmpdir()) {
  const dir=fs.realpathSync.native(root);
  const s=fs.statSync(dir,{bigint:true});
  if(!s.isDirectory()) throw Error('圆桌临时目录不可用。');
  return cliDigest(['temp-v1',process.platform==='win32'?dir.toLowerCase():dir,
    String(s.dev),String(s.ino),String(s.birthtimeNs)]);
}
function exchangeRoot(id) {
  if(!hex(id)) throw Error('缺少有效的 Codex 临时目录登记，本条命令未送达。请核对圆桌版本，勿重试。');
  const roots=new Set([os.tmpdir()]);
  if(process.platform==='win32') roots.add(path.join(os.homedir(),'AppData','Local','Temp'));
  for(const root of roots) {
    if(!path.isAbsolute(root)) continue;
    try {
      const dir=fs.realpathSync.native(root);
      if(exchangeRootId(dir)===id) return dir;
    } catch { /* A missing or inaccessible candidate cannot match. */ }
  }
  throw Error('Codex 无法匹配圆桌登记的临时目录，本条命令未送达。请核对启动环境，勿重试。');
}
export const consultKey=(secret,stamp)=>cliDigest(['consult',secret,stamp]);
export const consultArgs=args=>Array.isArray(args) && args[0]==='--consult' &&
  (args.length===2 && args[1]==='list' || args.length===3 && typeof args[1]==='string' &&
   /^[a-f0-9]{12}$/.test(args[1]) && typeof args[2]==='string' && !!args[2].trim() && args[2].length<=800 &&
   !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(args[2]));
export function consultRegistration(file) {
  try {
    const s=stat(file);
    if(!s) return;
    if(s.isFile() && s.nlink===1 && s.size<=65536) {
      const r=JSON.parse(fs.readFileSync(file,'utf8'));
      if(hex(r.token) && hex(r.secret) && Object.keys(r).every(k=>['token','secret','routes','tempId'].includes(k)) &&
         (r.tempId===undefined || hex(r.tempId)) &&
         (r.routes===undefined || r.routes && typeof r.routes==='object' && !Array.isArray(r.routes) &&
          Object.entries(r.routes).every(([k,v])=>hex(k) && hex(v?.id) && Number.isSafeInteger(v.until) &&
            ['pipe','temp'].includes(v.via) && Object.keys(v).length===3))) return r;
    }
  } catch {throw Error(badRegistry);}
  throw Error(badRegistry);
}
const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false});
const fileId=s=>s&&[s.dev,s.ino,s.birthtimeMs].join('/');
function channel(folder,key,challenge) {
  const root=stat(folder);
  const file=name=>{
    const live=stat(folder);
    if(!live?.isDirectory() || fileId(root)!==fileId(live)) throw Error(uncertain);
    return path.join(folder,name);
  };
  const exists=name=>!!stat(file(name));
  function write(name,data) {
    fs.writeFileSync(file(name),data,{flag:'wx',mode:0o600});
  }
  function read(name,limit) {
    const f=file(name),s=stat(f);
    if(!s?.isFile() || s.nlink!==1 || s.size>limit) throw Error(uncertain);
    const fd=fs.openSync(f,'r');
    try {
      const current=fs.fstatSync(fd),buf=Buffer.alloc(s.size);
      if(fileId(s)!==fileId(current) || current.size!==s.size || current.nlink!==1 ||
          fs.readSync(fd,buf,0,s.size,0)!==s.size) throw Error(uncertain);
      return buf;
    } finally {fs.closeSync(fd);}
  }
  const nonce=challenge??read('nonce',32);
  if(nonce.length!==32) throw Error(uncertain);
  if(challenge) write('nonce',nonce);
  const secret=Buffer.from(cliDigest(['meeting-v1',key,nonce.toString('hex')]),'hex');
  function send(name,value) {
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',secret,iv);
    cipher.setAAD(Buffer.from(name));
    const data=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
    if(data.length>(name==='ask'?32768:262144)) throw Error('短会内容过长。');
    write(name,Buffer.concat([iv,cipher.getAuthTag(),data]));
    write(name+'.ready','');
  }
  function receive(name) {
    const data=read(name,(name==='ask'?32768:262144)+28);
    const cipher=createDecipheriv('aes-256-gcm',secret,data.subarray(0,12));
    cipher.setAAD(Buffer.from(name));
    cipher.setAuthTag(data.subarray(12,28));
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString('utf8'));
  }
  function clean() {
    // Never recursively delete or follow a supplied path.
    for(const name of ['ask.ready','ask','reply.ready','reply','seen','nonce']) {
      const f=file(name),s=stat(f);
      if(s?.isFile() && s.nlink===1) fs.unlinkSync(f);
    }
    file('nonce');
    fs.rmdirSync(folder);
  }
  return {send,receive,exists,clean,ack:()=>write('seen','')};
}

export function openExchange(secret,stamp,until,accept,task=false,failure='无法核实本次短会，请回圆桌检查。') {
  const folder=location(secret,stamp),controller=new AbortController();
  let timer,watcher,box,processing=false,closed=false;
  function close() {
    if(closed) return;
    closed=true;
    clearTimeout(timer);
    watcher?.close();
    controller.abort();
    try {box?.clean();} catch {console.error('圆桌临时通道清理失败，请核对临时目录。');}
  }
  // Adjust a live preflight only. Never recreate a consumed or expired channel.
  close.reschedule=end=>{
    const now=Date.now();
    if(closed || processing || now>=until || !Number.isSafeInteger(end) || end<=now) return false;
    clearTimeout(timer);
    until=end;
    timer=setTimeout(close,until-now);
    return true;
  };
  async function changed() {
    if(closed) return;
    try {
      if(box.exists('seen')) return close();
      if(processing || !box.exists('ask.ready')) return;
      processing=true;
      const argv=box.receive('ask');
      if(Date.now()>=until || !Array.isArray(argv) || !argv.every(x=>typeof x==='string') ||
         cliDigest(task?[secret,...argv]:argv)!==stamp) return close();
      let response;
      try {response={ok:true,...await accept(argv,controller.signal)};}
      catch(e) {response={ok:false,error:e.code==='INVALID'?e.message:failure};}
      if(closed) return;
      box.send('reply',response);
      clearTimeout(timer);
      timer=setTimeout(close,10000);
    } catch {close();}
  }
  try {
    fs.mkdirSync(folder,{mode:0o700});
    box=channel(folder,secret,randomBytes(32));
    watcher=fs.watch(folder,changed);
    watcher.on('error',close);
    timer=setTimeout(close,Math.max(1,until-Date.now()));
    return close;
  } catch {close();throw Error(expired);}
}

export async function shortExchange(secret,argv,wait=false,task=false,root=os.tmpdir()) {
  const folder=location(secret,cliDigest(task?[secret,...argv]:argv),root);
  let box,watcher,timer,sent=false;
  try {
    box=channel(folder,secret);
    if(box.exists('ask')) throw Error(expired);
    const result=await new Promise((resolve,reject)=>{
      const take=()=>{
        try {
          if(!box.exists('reply.ready')) return;
          const answer=box.receive('reply');
          watcher.close();
          box.ack();
          resolve(answer);
        } catch {reject(Error(uncertain));}
      };
      watcher=fs.watch(folder,take);
      watcher.on('error',reject);
      timer=setTimeout(()=>reject(Error(uncertain)),wait?100000:30000);
      box.send('ask',argv);
      sent=true;
    });
    return result;
  } catch {throw Error(sent?uncertain:expired);}
  finally {watcher?.close();clearTimeout(timer);}
}

export async function editCommand(argv,dir=path.resolve(import.meta.dirname,'../simulation-data')) {
  if(argv[0]==='--consult') {
    if(!consultArgs(argv))
      throw Error('请用 --consult list 查看通讯录，再用 --consult 联系人码 单行问题。');
    const reg=consultRegistration(path.join(dir,'active-consult-hook.json'));
    if(!reg) throw Error('通讯录短讯未开启。请确认圆桌正在运行、通讯录已有两位正式联系人。');
    // The verified hook selects one transport. Never probe another one on failure.
    const route=reg.routes?.[consultKey(reg.secret,cliDigest(argv))];
    if(!route) throw Error(missingHook);
    if(route.until<=Date.now()) throw Error('本条命令的写前钩子登记已过期，请回圆桌核对。');
    if(route.via==='pipe') return pipeCommand(reg.token,{consult:route.id,argv},100000);
    const r=await shortExchange(route.id,argv,true,false,exchangeRoot(reg.tempId)).catch(e=>{
      if(e.message===expired) throw Error('写前钩子已登记，但 Codex 无法打开加密短会通道。请核对系统临时目录和访问权限，勿自动重试。');
      throw e;
    });
    if(!r?.ok) throw Error(r?.error || uncertain);
    return r;
  }
  const [flag,cli,op,...files]=argv;
  if(flag!=='--task' || !/^[a-f0-9]{64}$/.test(cli) ||
    !['edit','locks','commit','checkpoint','release','status','inspect','announce','request','submit','resolve','meet','result'].includes(op))
    throw Error('请使用本轮圆桌提供的协作命令和前缀。');
  const file=path.join(dir,'active-task-hook.json');
  const info=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!info?.isFile() || info.nlink!==1 || info.size>65536) throw Error('没有活动的圆桌协作任务。');
  const {token,until,localMeetings,editRoutes,tempId}=JSON.parse(fs.readFileSync(file,'utf8'));
  if(!/^[a-f0-9]{64}$/.test(token) || !(until>Date.now())) throw Error('任务登记已失效。');
  const request={cli,op,files};
  if(Buffer.byteLength(JSON.stringify(request))+1>32768) throw Error('协作命令过长，请缩短内容。');
  if(['meet','result'].includes(op)) {
    if(localMeetings?.includes(cliDigest(cli))) {
      const reply=await shortExchange(cli,[op,...files],op==='result' && files[0]==='wait',true,exchangeRoot(tempId));
      if(!reply?.ok) throw Error(reply?.error || '短会核对未通过。');
      return reply;
    }
  } else {
    const route=editRoutes?.[cliDigest(cli)];
    if(route==='temp') {
      const unconfirmed='协作编辑通道中断，结果未确认。请回圆桌核对，勿重试。';
      const reply=await shortExchange(cli,[op,...files],false,true,exchangeRoot(tempId)).catch(e=>{
        if(e.message===expired) throw Error('本条协作命令的加密通道未就绪或已使用，请核对写前钩子、参数和临时目录，勿重试。');
        throw Error(unconfirmed);
      });
      if(!reply?.ok) throw Error(reply?.error || unconfirmed);
      return reply;
    }
    // A missing registration must not switch a sandboxed command to a pipe.
    if(route!=='pipe') throw Error('本轮写前钩子未登记协作通道，或任务已结束。请回圆桌核对，勿重试。');
  }
  return pipeCommand(token,request,op==='result' && files[0]==='wait'?100000:30000);
}

async function pipeCommand(token,request,timeout) {
  const {op,cli,consult}=request;
  const line=JSON.stringify(request)+'\n';
  const reply=await new Promise((resolve,reject)=>{
    let answer='';
    const socket=net.createConnection('\\\\.\\pipe\\YuanTable-'+token);
    socket.setEncoding('utf8');
    socket.on('connect',()=>socket.write(line));
    socket.on('data',chunk=>{
      answer+=chunk;
      if(answer.length>256*1024) socket.destroy(Error('响应过长'));
    });
    socket.once('end',()=>resolve(answer));
    socket.once('error',reject);
    socket.setTimeout(timeout,()=>socket.destroy(Error('等待圆桌超时，未自动重试')));
  }).catch(e=>{
    // System errors can contain the private pipe name. Only a failed
    // connect proves this particular command never reached the listener.
    const code=/^E[A-Z0-9_]{1,28}$/.test(e.code)?'（'+e.code+'）':'';
    if(consult) {
      if(e.syscall==='connect') throw Error('写前钩子已登记，但无法连接圆桌本机管道'+code+'，本条命令未送达。请核对圆桌和原生权限，勿自动重试。');
      throw Error(uncertain);
    }
    if(e.syscall==='connect' && ['EPERM','EACCES'].includes(e.code)) {
      const hint=['meet','result'].includes(op)?'请核对短会接入和原生权限。':'请核对本次命令的执行权限。';
      throw Error('连接圆桌本机管道被拒绝'+code+'，本条命令未送达。'+hint+'不要自动重试。');
    }
    if(e.code) throw Error('圆桌连接异常'+code+'，请回工作台核对，勿重复投递。');
    throw Error(e.message.replaceAll(token,'〔已隐藏〕').replaceAll(cli,'〔已隐藏〕'));
  });
  if(!reply) throw Error('圆桌已断开，结果未确认，请回工作台核对。');
  let result;
  try {result=JSON.parse(reply);} catch {throw Error(consult?uncertain:'圆桌响应格式异常，请回工作台核对。');}
  if(result?.ok!==true) throw Error(result?.error || '核对未通过。');
  return result;
}

if(import.meta.main) {
  editCommand(process.argv.slice(2)).then(data=>console.log(JSON.stringify(data))).catch(e=>{
    console.error((process.argv[2]==='--consult' || ['meet','result'].includes(process.argv[4])?'短会命令失败　':'协作编辑失败　')+e.message);
    process.exitCode=1;
  });
}
