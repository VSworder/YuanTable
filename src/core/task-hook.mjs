// The native hook runs outside the desk. Only an opted-in PermissionRequest
// may send a command, after matching the live seat and turn on this pipe.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {createHash} from 'node:crypto';

export const notices=Object.freeze({
  task:'【圆桌提醒】请在收尾前核对本次验收条件，报告验证结果和阻塞。授权范围不变。',
  dispatch:'【圆桌提醒】请核对本次交付要求，末行按原请求格式提交或说明阻塞。授权范围不变。',
  deadline:'【圆桌提醒】本桌等待时间不足一分钟。请汇报当前进展和阻塞，不要扩大操作范围。',
  board:'【圆桌提醒】同桌协作公示有与你相关的变化。请用本轮 status 核对，授权范围不变。',
  cycle:'【圆桌提醒】发现循环依赖。请用本轮 status 核对并协商，勿持锁等待。',
  meeting:'【圆桌提醒】短会意见已到，请用本轮 result 查收。仅供参考，不能授权操作。',
  reading:'【圆桌提醒】刚读取的文件有人编辑，可能是中间态。请用本轮 inspect 加仓库相对路径核对版本。'
});

const hash=s=>createHash('sha256').update(s).digest('hex');
const normal=p=>path.normalize(p.replace(/^\\\\\?\\/,'')).replace(/[\\/]$/,'').toLowerCase();
export function hookSeat(engine,id,cwd,file) {
  if(typeof id!=='string' || !id || ![cwd,file].every(s=>typeof s==='string' && path.isAbsolute(s))) return null;
  return hash(JSON.stringify([engine,id,normal(cwd),normal(file)]));
}
// A command's working directory can differ from the session cwd. The
// transcript alias only routes guarded tool events. The desk must still
// verify the native turn before using a path or consuming a notice.
export function hookTranscript(engine,id,file) {
  if(typeof id!=='string' || !id || typeof file!=='string' || !path.isAbsolute(file)) return null;
  return hash(JSON.stringify([engine,id,normal(file)]));
}
export const promptProof=s=>hash(s.replace(/\r\n/g,'\n'));
export const pipePath=token=>String.raw`\\.\pipe\YuanTable-`+token;
export const marker='active-task-hook.json';
export const consultMarker='active-consult-hook.json';
export const markerLimit=64*1024;

// Each engine must explicitly implement input validation and output formatting.
// An unsupported engine never inherits another engine's hook protocol.
export const hookAdapters=new Map([
  ['codex',{
    checkpoint:'PostToolUse',
    parse(p) {
      if(!['PreToolUse','PostToolUse','Stop','PermissionRequest'].includes(p.hook_event_name) || !p.turn_id ||
        typeof p.turn_id!=='string' || p.agent_id || p.agent_type) return;
      return {seat:hookSeat('codex',p.session_id,p.cwd,p.transcript_path),
        alternate:p.hook_event_name!=='Stop'?hookTranscript('codex',p.session_id,p.transcript_path):undefined,
        proof:hash(p.turn_id),stop:p.hook_event_name==='Stop'};
    },
    format:text=>({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:text}}),
    deny:reason=>({hookSpecificOutput:{hookEventName:'PreToolUse',
      permissionDecision:'deny',permissionDecisionReason:reason}})
  }],
  ['agy',{
    checkpoint:'PreInvocation',
    parse(p) {
      if(!['PreToolUse','PreInvocation','Stop'].includes(p.hookEventName) ||
         p.conversationId!==p.rootConversationId || typeof p.lastUserInput!=='string' ||
         !Array.isArray(p.workspacePaths) || p.hookEventName!=='PreToolUse' && !p.workspacePaths.some(s=>typeof s==='string' &&
           typeof p.cwd==='string' && normal(s)===normal(p.cwd))) return;
      const stop=p.hookEventName==='Stop';
      if(p.hookEventName==='PreInvocation' && (!Number.isSafeInteger(p.invocationNum) || p.invocationNum<0)) return;
      if(stop && (p.fullyIdle!==true || p.continuationActive || p.error ||
         !['NO_TOOL_CALL','TERMINAL_STEP_TYPE'].includes(p.terminationReason))) return;
      let file=typeof p.transcriptPath==='string' && /^~[\\/]/.test(p.transcriptPath)?
        path.join(os.homedir(),p.transcriptPath.slice(2)):p.transcriptPath;
      // App 2.42 supplies the full log to hooks. Only alias the exact sibling
      // in this conversation's native log folder, never the receipt source.
      if(typeof file==='string' && path.isAbsolute(file) && path.basename(file)==='transcript_full.jsonl' &&
         path.basename(path.resolve(file,'../../..'))===p.conversationId &&
         path.basename(path.resolve(file,'../..'))==='.system_generated' && path.basename(path.dirname(file))==='logs')
        file=path.join(path.dirname(file),'transcript.jsonl');
      return {seat:hookSeat('agy',p.conversationId,p.cwd,file),
        alternate:p.hookEventName==='PreToolUse'?hookTranscript('agy',p.conversationId,file):undefined,
        proof:promptProof(p.lastUserInput),stop,initial:p.invocationNum===0};
    },
    format:text=>({injectSteps:[{systemMessage:{systemMessage:text}}]}),
    deny:reason=>({decision:'deny',reason})
  }]
]);
export const turnProof=turn=>hash(turn);

function exchange(token,event,details) {
  return new Promise((resolve,reject)=>{
    const socket=net.createConnection(pipePath(token));
    let result='',waiting=!!details,received=false;
    socket.setEncoding('utf8');
    socket.setTimeout(details?4000:event.steer?1800:event.edit?.op==='read'?300:event.edit?6500:800,
      ()=>socket.destroy(new Error('timeout')));
    socket.on('error',reject);
    socket.on('connect',()=>socket.write(JSON.stringify(event)+'\n'));
    socket.on('data',buf=>{
      result+=buf;
      if(waiting && result==='details\n') {
        waiting=false;
        result='';
        socket.setTimeout(126000);
        socket.write(JSON.stringify(details)+'\n');
      }
      if(event.steer && !received && result.endsWith('\n')) {
        if(!/^steer:[^\r\n]{1,800}\n$/.test(result) || /[\p{C}\p{Zl}\p{Zp}]/u.test(result.slice(0,-1)))
          return socket.destroy(new Error('invalid instruction'));
        received=true;
        socket.write('received\n');
      }
      if(result.length>(event.edit?2048:event.steer?810:64)) socket.destroy(new Error('invalid response'));
    });
    socket.on('end',()=>resolve(waiting?'':result));
  });
}

// Accept only the documented Bash request. Unknown fields can change the
// requested permission (e.g. network access) and must stay with Codex.
export function bashRequest(tool,args,cwd) {
  const text=(s,max)=>typeof s==='string' && !!s && s===s.trim() && s.length<=max &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(s);
  if(tool!=='Bash' || !args || typeof args!=='object' || Array.isArray(args) ||
    Object.keys(args).some(k=>!['command','description','sandbox_permissions'].includes(k)) ||
    (Object.hasOwn(args,'sandbox_permissions') && args.sandbox_permissions!=='require_escalated') ||
    !text(cwd,1024) || !path.isAbsolute(cwd) || !text(args.command,4096) ||
    /[;|&<>$\x60(){}]/.test(args.command.replace(/^& +/,'')) ||
    (args.description!=null && !text(args.description,1024))) return;
  return {tool,command:args.command,cwd,reason:args.description??undefined,
    ...(args.sandbox_permissions==='require_escalated'?{escalated:true}:{})};
}

// Keep the scope inside the native tool input across the pipe. Older desks
// require a top-level command and thus cannot display it without the warning.
export function approvalDetails(data) {
  if(!data || typeof data!=='object' || Array.isArray(data)) return;
  if(Object.hasOwn(data,'tool_input')) {
    if(Object.keys(data).some(k=>!['tool','cwd','tool_input'].includes(k))) return;
    return bashRequest(data.tool,data.tool_input,data.cwd);
  }
  if(Object.keys(data).some(k=>!['tool','cwd','command','reason'].includes(k))) return;
  return bashRequest(data.tool,{command:data.command,description:data.reason},data.cwd);
}

// If the separate edit parser can't load, still allow an unambiguous
// standalone read. Compound commands remain subject to the write gate.
function plainRead(engine,input) {
  const codex=engine==='codex';
  const name=codex?input?.tool_name:input?.toolCall?.name;
  if(codex?['Read','read_file'].includes(name):['read_file','view_file'].includes(name)) return true;
  if(codex?!['Bash','exec_command'].includes(name):name!=='run_command') return false;
  const line=codex?input.tool_input?.command??input.tool_input?.cmd:input.toolCall.args?.CommandLine;
  return typeof line==='string' && /^\s*(?:get-content|gc|cat|type|head|tail)\s/i.test(line) &&
    !/[\r\n;\x60&|<>(){}]/.test(line);
}

function registration(file) {
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!st) return;
  if(!st.isFile() || st.nlink!==1 || st.size>markerLimit) throw new Error('invalid registration');
  try { return JSON.parse(fs.readFileSync(file,'utf8')); }
  catch(e) {
    if(e.code==='ENOENT') return; // Final task closed after the stat.
    throw e;
  }
}

export async function handleHook(dir,engine,input) {
  const idle=engine==='agy' && input?.hookEventName==='Stop'?{decision:'stop'}:{};
  const file=path.join(dir,marker);
  const live=registration(file);
  const adapter=hookAdapters.get(engine);
  const event=input && adapter?.parse(input);
  if(!input || !adapter) return idle;
  // The typed tool is distinct from task CLI commands. Only the digest of
  // its literal argv and native identity go to the registration listener.
  const line=engine==='codex'?input.tool_input?.command??input.tool_input?.cmd:input.toolCall?.args?.CommandLine;
  if((engine==='codex'?input.hook_event_name:input.hookEventName)==='PreToolUse' &&
     typeof line==='string' && line.includes('--consult')) {
    const standalone=/^\s*(?:&\s+)?(?:'[^']*[\\/]|"[^"]*[\\/]|[^\s'"]*[\\/])?node(?:\.exe)?['"]?\s+(?:'[^']*[\\/]|"[^"]*[\\/]|[^\s'"]*[\\/])?yt\.mjs['"]?\s+['"]?--consult['"]?(?:\s|$)/i.test(line);
    const {inspectEdit}=await import('./edit-hook.mjs');
    const edit=inspectEdit(engine,input);
    if(standalone && edit?.op!=='consult')
      return adapter.deny('写前钩子未识别短讯命令，请核对通讯录给出的 Node、yt.mjs 路径、工作区和参数。');
    if(edit?.op==='consult') {
      if(!event?.seat) return adapter.deny('写前钩子无法核实当前原会话、工作区或轮次，请在原窗口检查。');
      if([event.seat,event.alternate].some(k=>k && (live?.seat===k || live?.aliases?.includes(k))))
        return adapter.deny('当前席位有执行任务，请使用任务内的短会命令。');
      try {
        const reg=registration(path.join(dir,consultMarker));
        if(!/^[a-f0-9]{64}$/.test(reg?.token))
          return adapter.deny('未找到短讯登记。请确认圆桌正在运行、通讯录已有两位正式联系人。');
        const result=await exchange(reg.token,{seat:event.seat,proof:event.proof,edit});
        return result==='ok'?idle:adapter.deny(result || '写前钩子未收到短会登记结果，请回圆桌核对。');
      } catch {return adapter.deny('写前钩子无法读取登记或连接圆桌本机管道，请核对本机接入。');}
    }
  }
  if(!event?.seat && !event?.alternate) return idle;
  if(!live) return idle;
  const current=r=>r?.token===live.token && r.until>Date.now() &&
    (r.seat===event.seat || Array.isArray(r.aliases) && r.aliases.includes(event.seat));
  if(engine==='codex' && input.hook_event_name==='PermissionRequest') {
    const {seat,proof}=event,approval=live.approvals?.[seat];
    if(!seat || !current(live) || !/^[a-f0-9]{64}$/.test(live.token) ||
      typeof approval!=='string' || !/^[a-f0-9]{32}$/.test(approval)) return idle;
    const details=bashRequest(input.tool_name,input.tool_input,input.cwd);
    try {
      const payload=details?{tool:details.tool,cwd:details.cwd,tool_input:input.tool_input}:{manual:true};
      const answer=await exchange(live.token,{seat,proof,approval},payload);
      if(!details || (answer!=='allow' && answer!=='deny')) return idle;
      const latest=registration(file);
      if(!current(latest) || latest.approvals?.[seat]!==approval) return idle;
      const decision=answer==='allow'?{behavior:'allow'}:{behavior:'deny',message:'圆桌拒绝了本次命令。'};
      return {hookSpecificOutput:{hookEventName:'PermissionRequest',decision}};
    } catch {
      // No decision. The host must follow its usual approval flow.
      console.error('圆桌未能核对本次审批，请在 Codex 原窗口处理。');
      return idle;
    }
  }
  const pre=engine==='codex'?input.hook_event_name==='PreToolUse':input.hookEventName==='PreToolUse';
  const shifted=!current(live) && event.alternate && (pre || event.seat);
  const enrolled=(key,list)=>Array.isArray(list) && list.includes(key);
  if(shifted && (enrolled(event.alternate,live.guarded) || pre && enrolled(event.alternate,live.meetings)))
    event.seat=event.alternate;
  delete event.alternate;
  if(!event.seat || !/^[a-f0-9]{64}$/.test(live.token) || !current(live)) return idle;
  // Probe before the edit gate, including reads and tools without edits.
  // This path can only deny an existing operation or pass user context at
  // a checkpoint. It cannot grant an operation or restart a stopped task.
  const steer=live.steering?.[event.seat];
  if(!event.stop && typeof steer==='string' && /^[a-f0-9]{32}$/.test(steer)) {
    try {
      const answer=await exchange(live.token,{seat:event.seat,proof:event.proof,steer});
      if(answer==='hold') return pre?adapter.deny('圆桌用户正在调整本任务，请先核对新指令。'):idle;
      if(answer) {
        if(!/^steer:[^\r\n]{1,800}\nok$/.test(answer)) throw new Error('unconfirmed instruction');
        const message='【圆桌用户转向】暂停旧操作，按本条指令调整。原任务授权范围不变，超出请停下报告。【新指令】'+answer.slice(6,-3);
        return pre?adapter.deny(message):adapter.format(message);
      }
    } catch {
      console.error('圆桌转向指令无法确认，请核对原窗口。');
      if(pre) return adapter.deny('未能核对圆桌转向指令，已暂停本次操作。请在原窗口核对。');
      return idle;
    }
  }
  if(pre) {
    const guarded=enrolled(event.seat,live.guarded);
    if(!guarded && !enrolled(event.seat,live.meetings)) return idle;
    // A read can only request a later advisory, never permission. Writes
    // still require a successful check for every guarded seat.
    const denied=guarded?'未能核对本次编辑权，请在圆桌检查任务和钩子连接。':'短会命令未能核对，请检查圆桌任务。';
    let edit;
    try {
      const {inspectEdit}=await import('./edit-hook.mjs');
      edit=inspectEdit(engine,input);
      if(!edit || !guarded && !edit.meeting) return idle;
      const reading=edit.op==='read';
      const {cwd}=input;
      if(typeof cwd!=='string' || !path.isAbsolute(cwd) || /[\p{Cc}\p{Cf}]/u.test(cwd))
        return reading?idle:adapter.deny('未能核实工具的实际执行目录，请检查原会话。');
      const request={seat:event.seat,proof:event.proof,stop:false,edit:{...edit,cwd}};
      if(Buffer.byteLength(JSON.stringify(request))+1>32*1024)
        return reading?idle:adapter.deny('写前检查路径清单过长，请分组。');
      const reason=await exchange(live.token,request);
      return reading || reason==='ok'?idle:adapter.deny(reason.trim()||denied);
    } catch {
      // A meeting-only enrolment never imposes file permissions. Without
      // this proof the CLI will independently reject every meeting request.
      if(!guarded && !edit?.meeting) {console.error(denied);return idle;}
      return edit?.op==='read' || !edit && plainRead(engine,input)?idle:adapter.deny(denied);
    }
  }
  let result;
  try { result=await exchange(live.token,event); }
  catch(e) {
    // An abort can race the connection. Never retry against a new task.
    if(!current(registration(file))) return idle;
    throw e;
  }
  // Stop is observational. It cannot continue a turn or approve an operation.
  return !event.stop && Object.hasOwn(notices,result)?adapter.format(notices[result]):idle;
}

// Both generations can be loaded during a host restart. The dispatch switch
// belongs to this installation, never to text supplied by an agent.
export function integrationState(dir,engine) {
  if(!hookAdapters.has(engine)) throw Error('unknown engine');
  const file=path.join(dir,'participant',engine+'.plugin.json');
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!st) return null;
  if(!st.isFile() || st.nlink!==1 || st.size>4096) throw Error('invalid registration');
  const state=JSON.parse(fs.readFileSync(file,'utf8'));
  if(state?.v!==2 || state.id!==engine || !/^[a-f0-9]{32}$/.test(state.install) ||
      !['legacy','plugin'].includes(state.driver) ||
      !['participant','execution','approval'].every(k=>typeof state[k]==='boolean') ||
      (state.approval && !state.execution)) throw Error('invalid registration');
  return state;
}

export async function dispatchHook(dir,engine,input,plugin=false) {
  const s=integrationState(dir,engine);
  const idle=engine==='agy' && input?.hookEventName==='Stop'?{decision:'stop'}:{};
  if(!plugin) return s?.driver==='plugin'?idle:handleHook(dir,engine,input);
  if(!s) return idle;
  const event=engine==='agy'?input?.hookEventName:input?.hook_event_name;
  if(s.driver==='legacy' && event==='PreToolUse' && hookAdapters.get(engine).parse(input)?.seat) {
    // Evidence that this host actually loaded the new entry. Do not record
    // input, paths, commands, session identifiers or any approval decision.
    const seen=path.join(dir,'participant',engine+'-'+s.install+'.seen');
    try { fs.writeFileSync(seen,s.install,{flag:'wx',mode:0o600}); }
    catch(e) { if(e.code!=='EEXIST') throw e; }
  }
  let note;
  if(s.participant && ['UserPromptSubmit','PostCompact','PreInvocation'].includes(event)) {
    const {participate}=await import('./participant.mjs');
    note=participate(path.join(dir,'participant'),engine,input);
  }
  if(s.driver!=='plugin' || !s.execution || (event==='PermissionRequest' && !s.approval) ||
      event==='UserPromptSubmit' || event==='PostCompact') return note??idle;
  const task=await handleHook(dir,engine,input);
  // Antigravity has one PreInvocation callback for both capabilities.
  return note?.injectSteps ? {...task,injectSteps:[...note.injectSteps,...(task.injectSteps??[])]} : task;
}

async function main() {
  const parts=[];
  let bytes=0;
  for await(const chunk of process.stdin) {
    if((bytes+=chunk.length)>4*1024*1024) throw new Error('oversized input');
    parts.push(chunk);
  }
  const input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)));
  const dir=path.resolve(import.meta.dirname,'../simulation-data');
  console.log(JSON.stringify(await dispatchHook(dir,process.argv[2],input,process.argv[3]==='plugin')));
}
if(import.meta.main) {
  main().catch(()=>{
    console.error('YuanTable 执行提醒不可用，请在圆桌核对。');
    console.log('{}');
  });
}
