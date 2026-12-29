// Translate only known, literal tool inputs. Never send patch bodies, command
// lines, commit messages or tokens to the desk. This is a coordination hook,
// not a shell interpreter or a replacement for a filesystem sandbox.
import path from 'node:path';
import {createHash} from 'node:crypto';

const action=(op,files=[])=>({op,files});
const forbidden=()=>action('forbidden');
const unknown=()=>action('unknown');
const target=s=>typeof s==='string' && s.trim()===s && !!s && !/[\p{Cc}\p{Cf}*?"]/u.test(s);
function paths(op,files) {
  if(!files.length || !files.every(target)) return forbidden();
  const result=action(op,[...new Set(files)]);
  return Buffer.byteLength(JSON.stringify(result))<=30*1024?result:forbidden();
}

// A read is advisory. If a path isn't a single literal, send nothing and
// leave the original read alone. The desk never needs its contents.
function read(file) {
  if(!target(file) || /^[@~]|[<>|%$]/.test(file) || file.replace(/^[a-z]:[\\/]/i,'').includes(':')) return null;
  const result=paths('read',[file]);
  return result.op==='read'?result:null;
}

function getContent(args) {
  let file,literal=false;
  for(let i=0;i<args.length;i++) {
    const arg=args[i].toLowerCase();
    if(arg==='-raw' || arg==='-force') continue;
    if(['-encoding','-totalcount','-first','-head','-tail','-last','-readcount','-erroraction'].includes(arg)) {
      if(!/^[a-z0-9]+$/i.test(args[++i]??'')) return null;
      continue;
    }
    if(file!==undefined) return null;
    literal=arg==='-literalpath';
    file=literal || arg==='-path'?args[++i]:args[i];
    if(!file || file.startsWith('-') || /,/.test(file) || !literal && /[\[\]]/.test(file)) return null;
  }
  return read(file);
}

function patch(command) {
  if(typeof command!=='string') return forbidden();
  const lines=command.trim().split(/\r?\n/);
  if(lines[0]!=='*** Begin Patch' || lines.at(-1)!=='*** End Patch') return forbidden();
  const files=[];
  for(const line of lines.slice(1,-1)) {
    if(!line.startsWith('***')) continue;
    const entry=/^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/.exec(line);
    if(entry) files.push(entry[1]);
    else if(line!=='*** End of File') return forbidden();
  }
  return paths('write',files);
}

// Permit a single literal command. Quoted arguments may contain spaces. No
// variable expansion, script expressions, pipelines, redirects or chaining.
function words(line) {
  if(line.length>32768 || /[\r\n]/.test(line)) return;
  const input=line.replace(/^&\s+/,'');
  const token=/'((?:[^']|'')*)'|"([^"$\x60]*)"|([^\s'"$;\x60&|<>(){}#]+)/y;
  const result=[];
  let at=0;
  while(at<input.length) {
    token.lastIndex=at;
    const match=token.exec(input);
    if(!match || token.lastIndex<input.length && !/\s/.test(input[token.lastIndex])) return;
    result.push(match[1]?.replaceAll("''","'")??match[2]??match[3]);
    at=token.lastIndex;
    while(at<input.length && /\s/.test(input[at])) at++;
  }
  return result.length?result:undefined;
}

function git(args) {
  if(args[0]!=='-C') return gitAction(args);
  // One literal change of directory only. The desk resolves the argument
  // against the native tool cwd and compares the result with its pinned root.
  const dir=args[1];
  if(!target(dir) || /^[-@~]|^[\\/]{2}|^[a-z]:(?![\\/])|[<>|%$]/i.test(dir) ||
    dir.replace(/^[a-z]:[\\/]/i,'').includes(':')) return forbidden();
  const result=gitAction(args.slice(2));
  if(result?.op==='git' || result?.op==='commit') result.gitDir=dir;
  return result;
}

function gitAction(args) {
  const [verb,...rest]=args;
  if(['diff','status','show','log','ls-files','ls-tree','rev-parse','grep','blame','check-ignore'].includes(verb))
    return rest.some(s=>/^--(?:out|ext-diff|textconv|exec|open-files-in-pager)/.test(s))?forbidden():null;
  if(verb==='branch' && rest.length===1 && rest[0]==='--show-current') return null;
  const literal=list=>list.length && list.every(s=>!s.startsWith('-') && !s.startsWith(':') &&
    !/(?:^|[\\/])\.\.?$|[\\/]$|[\[\]]/.test(s));
  if(verb==='add' && rest[0]==='--' && literal(rest.slice(1))) return paths('git',rest.slice(1));
  if(verb!=='commit') return forbidden();
  let only=false,message=false;
  for(let i=0;i<rest.length;i++) {
    const arg=rest[i];
    if(arg==='--only') only=true;
    else if(arg==='-m' || arg==='--message') {
      if(!rest[++i]) return forbidden();
      message=true;
    } else if(arg==='--' && message && only && literal(rest.slice(i+1))) {
      return paths('commit',rest.slice(i+1));
    } else return forbidden();
  }
  return message && !only?action('commit'):forbidden();
}

// Only extract literal destinations for simple commands. Otherwise request a
// native file operation, where the destination and content are separate.
const writeCmd=/^(set-content|add-content|out-file|remove-item|new-item|move-item|copy-item|rename-item)$/;
function powershell(cmd,args) {
  const source=/^-(?:literalpath|path|filepath)$/i.test(args[0])?1:0;
  const file=args[source],rest=args.slice(source+1);
  if(!file || /^[-@]/.test(file) || /[,\[\]]/.test(file)) return forbidden();
  if(cmd==='remove-item' && !rest.length) return paths('write',[file]);
  if((cmd==='add-content' || cmd==='set-content' || cmd==='out-file') &&
    (rest.length===1 || rest.length===2 && /^-(?:value|inputobject)$/i.test(rest[0]))) return paths('write',[file]);
  if(cmd==='new-item' && rest.length===2 && /^-itemtype$/i.test(rest[0]) && /^file$/i.test(rest[1]))
    return paths('write',[file]);
  if(cmd==='move-item' || cmd==='copy-item' || cmd==='rename-item') {
    const rename=cmd==='rename-item';
    if(rest.length===2 && rest[0].toLowerCase()===(rename?'-newname':'-destination')) rest.shift();
    if(rest.length!==1 || /^[-@]/.test(rest[0]) || /[,\[\]]/.test(rest[0])) return forbidden();
    if(rename && /[\\/:]/.test(rest[0])) return forbidden();
    const dest=rename?path.join(path.dirname(file),rest[0]):rest[0];
    return paths('write',cmd==='copy-item'?[dest]:[file,dest]);
  }
  return forbidden();
}

const basename=s=>path.win32.basename(s).toLowerCase().replace(/\.exe$/,'');
const sameFile=(actual,expected)=>typeof actual==='string' && path.isAbsolute(actual) && !path.relative(expected,actual);
const cliFile=path.join(import.meta.dirname,'yt.mjs');
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const containsWrite=/(?:^|[^\w-])(?:git|add-content|set-content|out-file|remove-item|copy-item|move-item|rename-item|new-item|apply_patch|rm|mv|cp|del|tee|touch|sc|ac|ni|rd|ren|copy|move|erase)(?=[^\w-]|$)|[>]/i;
function shell(command,codex=false) {
  if(typeof command!=='string' || !command.trim()) return forbidden();
  const line=command.trim(),tokens=words(line);
  // A variable or malformed path isn't evidence of a write. Compound
  // commands and expressions still require the usual script checks.
  if(!tokens && /^(?:get-content|gc|cat|type|head|tail)\s/i.test(line) &&
    !/[\r\n;\x60&|<>(){}]/.test(line)) return null;
  if(!tokens) return containsWrite.test(line)?forbidden():unknown();
  const [executable,...args]=tokens,cmd=basename(executable);
  if(cmd==='node' && args[1]==='--consult') {
    if(!sameFile(executable,process.execPath) || !sameFile(args[0],cliFile) ||
       !(args.length===3 && args[2]==='list' || args.length===4 && /^[a-f0-9]{12}$/.test(args[2]))) return forbidden();
    return {op:'consult',stamp:digest(args.slice(1))};
  }
  if(cmd==='node' && basename(args[0]??'')==='yt.mjs' && args[1]==='--task') {
    // The desktop emits the full paths of the engine and CLI. An unrelated
    // script called yt.mjs must never count as the task's first handshake.
    if(!sameFile(executable,process.execPath) || !sameFile(args[0],cliFile) || !/^[a-f0-9]{64}$/.test(args[2])) return forbidden();
    if(args[3]==='meet' || args[3]==='result') {
      // Bind exactly the command arguments without forwarding them to a
      // hook listener. Only the short-lived task CLI may present the text.
      return {...action('cli'),meeting:digest(args.slice(2))};
    }
    if(!['edit','locks','commit','checkpoint','release',
        'status','inspect','announce','request','submit','resolve'].includes(args[3])) return forbidden();
    // The native hook names the task and exact argv without sending the
    // capability, operation arguments or command text over its pipe.
    return codex?{...action('cli'),editKey:digest(args[2]),stamp:digest(args.slice(2))}:action('cli');
  }
  if(cmd==='git') return git(args);
  if(executable.toLowerCase()==='start-sleep' && args.length===2 &&
    args[0].toLowerCase()==='-seconds' && /^\d+$/.test(args[1])) return null;
  if(writeCmd.test(cmd)) return powershell(cmd,args);
  if(['rm','mv','cp','del','tee','tee-object','touch','rd','rmdir','sc','ac','ni','mi','ri','ren','rni',
      'copy','move','erase','apply_patch','clear-content','clear-item','set-item'].includes(cmd)) return forbidden();
  if(!args.some(s=>/^(--pre|-{1,2}exec|-(?:ov|outvariable|pipelinevariable))/.test(s))) {
    if(['get-content','gc','cat','type'].includes(cmd)) return getContent(args);
    if(['head','tail'].includes(cmd)) return args.length===1 && !args[0].startsWith('-')?read(args[0]):null;
    if(['get-childitem','get-location','get-item','get-command','test-path','resolve-path','select-string',
      'pwd','ls','dir','findstr','grep','rg'].includes(cmd)) return null;
  }
  return containsWrite.test(line)?forbidden():unknown();
}

function checkToolCwd(cwd,args,edit) {
  if(!edit || edit.op==='forbidden') return edit;
  // Antigravity documents the top-level cwd as the default for commands.
  // Do not substitute a second, conflicting directory supplied by a tool.
  for(const [key,dir] of Object.entries(args??{})) {
    if(!/^(?:cwd|work_?dir|working_?directory)$/i.test(key)) continue;
    if(!target(cwd) || !path.isAbsolute(cwd) || !target(dir) || !sameFile(dir,cwd))
      return edit.op==='read'?null:forbidden();
  }
  return edit;
}

export function inspectEdit(engine,input) {
  if(engine==='codex') {
    const {tool_name:name,tool_input:args}=input;
    if(name==='apply_patch') return patch(args?.command);
    if(name==='Bash' || name==='exec_command') return checkToolCwd(input.cwd,args,shell(args?.command??args?.cmd,true));
    if(name==='Read' || name==='read_file') return checkToolCwd(input.cwd,args,read(args?.file_path??args?.path));
    if(name==='Edit' || name==='Write') return paths('write',[args?.file_path]);
    if(['update_plan','list_mcp_resources','list_mcp_resource_templates','read_mcp_resource','view_image',
       'request_user_input'].includes(name)) return null;
  }
  if(engine==='agy') {
    const {name,args}=input.toolCall??{};
    // Native progress label only. An extra argument or a namespaced tool
    // still goes through the unknown-operation policy.
    if(name==='update_focus' && typeof args?.focus==='string' && Object.keys(args).length===1) return null;
    if(name==='write_file' || name==='edit_file') return paths('write',[args?.Path]);
    if(name==='run_command') return checkToolCwd(input.cwd,args,shell(args?.CommandLine));
    if(name==='read_file') return checkToolCwd(input.cwd,args,read(args?.Path));
    if(name==='view_file') return checkToolCwd(input.cwd,args,read(args?.AbsolutePath));
    if(['search_web','list_resources','read_resource','ask_question'].includes(name)) return null;
    if(['write_to_file','replace_file_content','multi_replace_file_content'].includes(name)) return forbidden();
  }
  return unknown();
}
