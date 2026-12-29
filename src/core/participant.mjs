// Native entry point and the desktop half of the same one-use rendezvous.
// No dependency on a model, a shell, an account or the transcript database.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

const hash=value=>createHash('sha256').update(value).digest('hex');
const normalize=text=>text.replace(/\r\n/g,'\n');
const version='a8bfada2f0b13b2c4dee3e4214b0ea8236b8a6b2ec4b4e2134e24d233fbad180';
const skill=path.join(import.meta.dirname,'participant','SKILL.md');
const modes=['闲聊','议题','短讯','短会'];
const strategies=['固定顺序','手动动态','自动接话','传达决定'];
const root=path.resolve(import.meta.dirname,'../simulation-data/participant');
const seat=(engine,id,cwd)=>hash(JSON.stringify([engine,id,path.resolve(cwd).toLowerCase().replace(/[\\/]+$/,'')]));
const read=file=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
function write(file,data,exclusive=false) {
  const tmp=exclusive?file:file+'.'+randomUUID();
  fs.writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600});
  if(!exclusive) fs.renameSync(tmp,file);
}
const revision=()=>hash(fs.readFileSync(import.meta.filename));
let sections;
function rules(mode,strategy,change) {
  if(!modes.includes(mode) || !strategies.includes(strategy) || !['load','reuse','delta'].includes(change))
    throw Error('参会规则类型无法核实。');
  if(change==='reuse') return '';
  if(!sections) {
    const text=normalize(fs.readFileSync(skill,'utf8'));
    if(hash(text)!==version) throw Error('参会 Skill 校验失败，请核对安装版本。');
    sections=new Map(text.split(/^## /m).slice(1).map(part=>{
      const [key,...lines]=part.trim().split('\n');
      return [key,lines.join('\n')];
    }));
  }
  const keys=change==='load'?['入桌',mode]:[mode];
  if(mode==='闲聊'||mode==='议题') {
    if(strategy!=='传达决定' && change==='load') keys.push('答题卡');
    keys.push(strategy);
  }
  if(keys.some(key=>!sections.has(key))) throw Error('参会 Skill 缺少当前模式。');
  return '【圆桌参会 · '+mode+'】\n'+keys.map(key=>sections.get(key)).join('\n');
}

// Installation is explicit. A missing or changed registration keeps inline
// instructions. Desk names, prompts, private IDs and paths never enter rules.
export function participantPlan(dir,item,peer,mode,strategy,join=false) {
  if(!dir || !['codex','agy'].includes(item.harness)) return;
  const registration=read(path.join(dir,item.harness+'.json'));
  if(!registration) return;
  const key=seat(item.harness,item.id,item.cwd);
  const binding=hash(JSON.stringify([peer,item.source,item.originFile??item.file]));
  const last=read(path.join(dir,key+'.state'));
  if(registration.script!==revision() || registration.skill!==version || last?.missed)
    return {warning:'参会插件未响应或版本不一致，已恢复随消息附带规则。请核对插件后重新接入。'};
  const change=join || last?.binding!==binding || last.skill!==version || last.strategy!==strategy ||
    Date.now()-last.time>12*60*60*1000?'load':last.mode!==mode?'delta':'reuse';
  const note=rules(mode,strategy,change);
  return {key,binding,mode,strategy,change,expected:note?hash(note):null};
}

export function armParticipant(dir,job) {
  const p=job.participant, {item,prompt}=job;
  if(!p || p.warning) return;
  if(!dir || p.key!==seat(item.harness,item.id,item.cwd)) throw Error('参会席位已改变，未发送。');
  const prefix=path.join(dir,p.key), stamp=hash(normalize(prompt)),nonce=randomUUID();
  const ticket=prefix+'.in',ack=prefix+'.ack';
  if(read(ticket)?.until>Date.now()) throw Error('该会话仍有一次参会待核实，未发送。');
  fs.rmSync(ticket,{force:true});
  fs.rmSync(ack,{force:true});
  write(ticket,{...p,stamp,nonce,until:Date.now()+600000},true);
  return delivered=>{
    const matched=read(ack)?.nonce===nonce;
    if(read(ticket)?.nonce===nonce) fs.rmSync(ticket,{force:true});
    if(matched) fs.rmSync(ack,{force:true});
    if(!delivered && matched) fs.rmSync(prefix+'.state',{force:true});
    if(delivered && !matched) write(prefix+'.state',{engine:item.harness,missed:true});
    if(delivered && !matched) throw Error('答复已收录，参会插件未确认。已停下后续接话，下次随消息附带规则，请核对插件。');
  };
}

export function participate(dir,engine,p) {
  const codex=engine==='codex';
  if(!p || (!codex && engine!=='agy') || typeof p.cwd!=='string' || !path.isAbsolute(p.cwd)) return;
  const id=codex?p.session_id:p.conversationId;
  if(typeof id!=='string' || !id || (codex?p.agent_id || p.agent_type:
    p.rootConversationId!==id || p.hookEventName!=='PreInvocation' || !Number.isSafeInteger(p.invocationNum) ||
    p.invocationNum<0 || !Array.isArray(p.workspacePaths) || !p.workspacePaths.some(w=>typeof w==='string' &&
      path.isAbsolute(w) && seat(engine,id,w)===seat(engine,id,p.cwd)))) return;
  const key=seat(engine,id,p.cwd), prefix=path.join(dir,key);
  if(codex && p.hook_event_name==='PostCompact') {
    if(fs.existsSync(prefix+'.state')) fs.rmSync(prefix+'.state',{force:true});
    return;
  }
  if(codex && (p.hook_event_name!=='UserPromptSubmit' || typeof p.turn_id!=='string' || !p.turn_id)) return;
  const prompt=codex?p.prompt:p.lastUserInput;
  if(typeof prompt!=='string' || !prompt || prompt.length>12000 || !prompt.startsWith('【圆桌')) return;
  const p0=read(prefix+'.in');
  if(!p0 || p0.key!==key || !(Date.now()<p0.until) || p0.stamp!==hash(normalize(prompt))) return;
  const reg=read(path.join(dir,engine+'.json'));
  if(reg?.script!==revision() || reg.skill!==version) return;
  const {mode,strategy,binding,nonce}=p0;
  const change=codex && !fs.existsSync(prefix+'.state')?'load':p0.change;
  const note=rules(mode,strategy,change);
  if(!codex && (note?hash(note):null)!==p0.expected) return;
  try { write(prefix+'.ack',{nonce},true); }
  catch(e) { if(e.code==='EEXIST') return; throw e; }
  write(prefix+'.state',{engine,mode,strategy,binding,skill:version,time:Date.now(),change});
  if(!note) return;
  return codex?{hookSpecificOutput:{hookEventName:'UserPromptSubmit',additionalContext:note}}:
    {injectSteps:[{systemMessage:{systemMessage:note}}]};
}

export function setParticipant(dir,engine,enabled) {
  if(!['codex','agy'].includes(engine)) throw Error('未知接入端。');
  const file=path.join(dir,engine+'.json');
  if(!enabled) return fs.rmSync(file,{force:true});
  rules('闲聊','自动接话','load');
  fs.mkdirSync(dir,{recursive:true});
  write(file,{script:revision(),skill:version});
}

// Generate the two local manifests without modifying either host. The skill
// is read by this entry point, never auto-discovered for unrelated chats.
export const plugin='yuantable-participant',market='yuantable-local';
export function bundles(target,node=process.execPath,script=import.meta.filename) {
  for(const f of [target,node,script])
    if(!path.isAbsolute(f) || /["'%`$!&|<>^;\u2018-\u201f\r\n]/.test(f)) throw Error('请使用普通本机绝对路径。');
  const marketplace=path.join(target,'marketplace'),codex=path.join(marketplace,'plugins',plugin);
  const agy=path.join(target,'antigravity',plugin);
  const manifest={name:plugin,version:'1.0.0',description:'YuanTable · 仅为核实过的本次投递加载参会规则'};
  const save=(file,value)=>{
    fs.mkdirSync(path.dirname(file),{recursive:true});
    write(file,value,true);
  };
  const handler=engine=>({type:'command',timeout:5,command:engine==='codex'?
    "& '"+node+"' '"+script+"' codex":'@"'+node+'" "'+script+'" agy'});
  save(path.join(marketplace,'.agents','plugins','marketplace.json'),{name:market,interface:{displayName:'YuanTable'},
    plugins:[{name:plugin,source:{source:'local',path:'./plugins/'+plugin},category:'Developer Tools',
      policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'}}]});
  save(path.join(codex,'.codex-plugin','plugin.json'),manifest);
  save(path.join(codex,'hooks','hooks.json'),{hooks:Object.fromEntries(
    ['UserPromptSubmit','PostCompact'].map(event=>[event,[{hooks:[handler('codex')]}]]))});
  save(path.join(agy,'plugin.json'),{...manifest,displayName:'YuanTable 参会'});
  save(path.join(agy,'hooks.json'),{[plugin]:{PreInvocation:[handler('agy')]}});
  return {marketplace,codex,agy};
}

if(import.meta.main) {
  try {
    const [engine,action,...extra]=process.argv.slice(2);
    if(engine==='prepare' && action && !extra.length) {
      console.log(JSON.stringify(bundles(action)));
    } else if(extra.length || !['codex','agy'].includes(engine)) throw Error();
    else if(action==='enable' || action==='disable') setParticipant(root,engine,action==='enable');
    else if(action==='refresh') {
      for(const file of fs.readdirSync(root)) {
        const name=path.join(root,file);
        if(/^[a-f0-9]{64}\.state$/.test(file) && read(name)?.engine===engine) fs.unlinkSync(name);
      }
    } else {
      if(action) throw Error();
      const chunks=[];
      let size=0;
      for await(const chunk of process.stdin) {
        if((size+=chunk.length)>1024*1024) throw Error();
        chunks.push(chunk);
      }
      const output=participate(root,engine,JSON.parse(Buffer.concat(chunks).toString('utf8')));
      process.stdout.write(JSON.stringify(output??{}));
    }
  } catch {
    process.stderr.write('YuanTable 参会插件无法核实输入或本机规则，请检查安装。\n');
    process.exitCode=1;
  }
}
