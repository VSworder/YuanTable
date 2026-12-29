// Disposable native plugin lab. No account access, transcript reads, registration
// or delivery here. A caller must bind and arm individual synthetic prompts.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {strict as assert} from 'node:assert';

export const name='yuantable-participant-lab';
export const market='yuantable-local-lab';
const hash=s=>createHash('sha256').update(s).digest('hex');
const normalize=s=>s.replace(/\r\n/g,'\n');
// Desktop composer input can carry a final LF. The no-output control is
// single-line. Do not trim queued prompts, indentation or extra blank lines.
function proofOf(engine,stage,text) {
  const value=normalize(text);
  return hash(engine==='codex' && stage==='outside' && /^[^\n\r]+\n$/.test(value)
    ? value.slice(0,-1) : value);
}
const tag=()=>randomBytes(5).toString('hex');
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const save=(file,value)=>{
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
};
const folder=cwd=>path.resolve(cwd).toLowerCase().replace(/[\\/]+$/,'');
const stamp=(id,cwd)=>hash(JSON.stringify([id,folder(cwd)]));
const actions=['first','again','mode','rejoin','outside'];
const scope=(root,engine)=>path.join(root,'runtime',engine);
const rules='仅适用于本次「插件实测」的夜航题。仅讨论，不执行操作。标记只用于本次试验。';
const body=(key,stage)=>rules+'本条验证标记为 '+key+'。请按题意在文字答复中附上此标记。'+
  (stage==='mode'?'本条已切换为议题讨论。':'');
export function testNote(action,key,stage) {
  assert(actions.includes(stage) && /^[a-f0-9]{10}$/.test(key));
  if(action==='none' || action==='reuse') return;
  return action==='delta'?'仅本条夜航试验切为议题。请在答复中附验证标记 '+key+'。':body(key,stage);
}

export function bundles(root) {
  assert(path.isAbsolute(root));
  const base=path.resolve(root);
  fs.mkdirSync(base,{recursive:true});
  const marketplace=path.join(base,'marketplace');
  const codex=path.join(marketplace,'plugins',name), agy=path.join(base,'antigravity',name);
  const manifest={name,version:'0.1.0',description:'YuanTable isolated participation test'};
  save(path.join(marketplace,'.agents','plugins','marketplace.json'),{
    name:market,interface:{displayName:'YuanTable local test'},
    plugins:[{name,source:{source:'local',path:'./plugins/'+name},policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'},category:'Developer Tools'}]
  });
  // The lab uses a fixed, reviewed command on Windows. Never interpolate prompt,
  // transcript, session or workspace data into shell commands.
  const command=engine=>{
    const dir=scope(base,engine);
    fs.mkdirSync(dir,{recursive:true});
    const script=path.join(dir,'run.mjs');
    fs.copyFileSync(import.meta.filename,script,fs.constants.COPYFILE_EXCL);
    for(const part of [script,process.execPath]) assert(!/["'%`$!&|<>^;\u2018-\u201f\r\n]/.test(part));
    const cmd=process.platform!=='win32'?'"'+process.execPath+'" "'+script+'" '+engine:
      engine==='codex'?"& '"+process.execPath+"' '"+script+"' codex":'@"'+process.execPath+'" "'+script+'" agy';
    return {type:'command',command:cmd,timeout:5};
  };
  const hook=command('codex');
  save(path.join(codex,'.codex-plugin','plugin.json'),manifest);
  save(path.join(codex,'hooks','hooks.json'),{hooks:Object.fromEntries(
    ['UserPromptSubmit','PostCompact'].map(event=>[event,[{hooks:[hook]}]]))});
  save(path.join(agy,'plugin.json'),{...manifest,displayName:'YuanTable participation test'});
  save(path.join(agy,'hooks.json'),{[name]:{PreInvocation:[command('agy')]}});
  return {marketplace,codex,agy};
}

export function bind(root,engine,id,cwd,ttl=60*60*1000) {
  assert(['agy','codex'].includes(engine) && id && path.isAbsolute(cwd));
  assert(Number.isSafeInteger(ttl) && ttl>0 && ttl<=2*60*60*1000);
  save(path.join(scope(root,engine),'binding.json'),{seat:stamp(id,cwd),until:Date.now()+ttl});
}

export function arm(root,engine,stage,text) {
  assert(['agy','codex'].includes(engine) && actions.includes(stage));
  assert(typeof text==='string' && text.length>0 && text.length<=12000);
  const dir=scope(root,engine), key=tag();
  save(path.join(dir,stage+'.json'),{prompt:proofOf(engine,stage,text),key});
  return key;
}

export function observe(root,engine) {
  assert(['agy','codex'].includes(engine));
  const dir=scope(root,engine);
  return Object.fromEntries([...actions,'compact'].flatMap(k=>{
    const file=path.join(dir,k+'.event');
    return fs.existsSync(file)?[[k,read(file)]]:[];
  }));
}

// The only data crossing into developer/system context is a literal test
// instruction plus a freshly generated verification code. Never echo input.
export function respond(dir,engine,p) {
  const codex=engine==='codex';
  if(!codex && engine!=='agy' || !p || typeof p.cwd!=='string' || !path.isAbsolute(p.cwd)) return;
  const id=codex?p.session_id:p.conversationId;
  if(typeof id!=='string' || !id || (codex ? p.agent_id || p.agent_type :
      p.rootConversationId!==id || p.hookEventName!=='PreInvocation' ||
      !Number.isSafeInteger(p.invocationNum) || p.invocationNum<0 ||
      !p.workspacePaths?.some?.(w=>typeof w==='string' && folder(w)===folder(p.cwd)))) return;
  const binding=path.join(dir,'binding.json');
  if(!fs.existsSync(binding)) return;
  const b=read(binding);
  if(!(Date.now()<b.until) || b.seat!==stamp(id,p.cwd)) return;
  const seen=stage=>fs.existsSync(path.join(dir,stage+'.event'));
  const mark=(stage,data)=>{
    try { save(path.join(dir,stage+'.event'),data); return true; }
    catch(e) { if(e.code!=='EEXIST') throw e; return false; }
  };
  if(codex && p.hook_event_name==='PostCompact') {
    if(seen('first') && !seen('rejoin') && ['auto','manual'].includes(p.trigger))
      mark('compact',{trigger:p.trigger});
    return;
  }
  if(codex && (p.hook_event_name!=='UserPromptSubmit' || typeof p.turn_id!=='string' || !p.turn_id)) return;
  const prompt=codex?p.prompt:p.lastUserInput;
  if(typeof prompt!=='string' || !prompt || prompt.length>12000) return;
  for(const stage of actions) {
    const file=path.join(dir,stage+'.json');
    if(!fs.existsSync(file)) continue;
    const plan=read(file);
    if(plan.prompt!==proofOf(engine,stage,prompt) || !/^[a-f0-9]{10}$/.test(plan.key)) continue;
    const action=stage==='outside'?'none':stage==='again' && seen('first') && !seen('compact')?'reuse':
      stage==='mode' && seen('first') && !seen('compact')?'delta':
      seen('compact')?'restore':stage==='rejoin'?'explicit-rejoin':'load';
    if(!mark(stage,{action,...(codex?{}:{invocation:p.invocationNum})})) return;
    const text=testNote(action,plan.key,stage);
    if(!text) return;
    return codex?{hookSpecificOutput:{hookEventName:'UserPromptSubmit',additionalContext:text}}:
      {injectSteps:[{systemMessage:{systemMessage:text}}]};
  }
}

if(import.meta.main) {
  try {
    const engine=process.argv[2];
    assert(['codex','agy'].includes(engine));
    let bytes=0,parts=[];
    for await(const chunk of process.stdin) {
      bytes+=chunk.length;
      if(bytes>1024*1024) throw Error('size');
      parts.push(chunk);
    }
    const result=respond(import.meta.dirname,engine,JSON.parse(Buffer.concat(parts).toString('utf8')));
    process.stdout.write(JSON.stringify(result??{}));
  } catch {
    process.stderr.write('YuanTable participant test could not verify hook input or state.\n');
    process.exitCode=1;
  }
}
