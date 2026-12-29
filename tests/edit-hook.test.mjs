import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {inspectEdit} from '../src/core/edit-hook.mjs';
import {cliDigest} from '../src/core/yt.mjs';
import {hookSeat,hookTranscript,handleHook,pipePath,promptProof,turnProof,marker} from '../src/core/task-hook.mjs';

const codex=(name,command)=>({tool_name:name,tool_input:{command}});
const agy=(name,args)=>({toolCall:{name,args}});
const command=(id,line)=>id==='codex'?codex('Bash',line):agy('run_command',{CommandLine:line});
const shell=line=>inspectEdit('codex',command('codex',line));
const deny={op:'forbidden',files:[]},unknown={op:'unknown',files:[]};
const token=randomBytes(32).toString('hex');
const quoted=s=>"'"+s.replaceAll("'","''")+"'";
const cli='& '+quoted(process.execPath)+' '+quoted(path.resolve('src/core/yt.mjs'))+' --task '+token;
const codexCli=(...args)=>({op:'cli',files:[],editKey:cliDigest(token),stamp:cliDigest([token,...args])});

test('反重力更新界面状态仅放行原生单项文本，不能当成 CLI 握手',()=>{
  const inspect=(name,args)=>inspectEdit('agy',agy(name,args));
  assert.equal(inspect('update_focus',{focus:'检查工作公示'}),null);
  for(const args of [{focus:1},{},{focus:'检查',Path:'A'},{focus:'检查',CommandLine:cli+' locks'}])
    assert.deepEqual(inspect('update_focus',args),unknown);
  assert.deepEqual(inspect('mcp__test__update_focus',{focus:'检查'}),unknown);
  assert.deepEqual(inspect('run_command',{CommandLine:cli+' locks'}),{op:'cli',files:[]});
});

test('写前检查只提取补丁涉及的源和目标路径，拒绝空缺、无法核实或过大的写请求',()=>{
  const read=patch=>inspectEdit('codex',codex('apply_patch',patch));
  const patch=['*** Begin Patch','*** Update File: source.txt','*** Move to: 目录/destination.txt','@@',
    '-Old content','+*** Add File: not-a-file','*** Delete File: deleted.txt','*** Add File: 中文 文件',
    '+new content','*** End Patch'].join('\r\n');
  assert.deepEqual(read(patch),{op:'write',files:['source.txt','目录/destination.txt','deleted.txt','中文 文件']});
  for(const bad of [null,'','not a patch',patch.replace('*** Move to','*** Something'),
    patch.replace(/source\.txt/,'a'.repeat(32*1024)),patch.replace('source.txt','*.txt'),patch.slice(0,-1)])
    assert.deepEqual(read(bad),deny);
  assert.deepEqual(inspectEdit('agy',agy('write_file',{Content:'private'})),deny);
  assert.deepEqual(inspectEdit('agy',agy('edit_file',{Path:'A',Target:'secret'})),{op:'write',files:['A']});
  assert.deepEqual(inspectEdit('agy',agy('read_file',{Path:'A'})),{op:'read',files:['A']});
  assert.deepEqual(inspectEdit('agy',agy('call_mcp_tool',{Arguments:{Path:'A'}})),unknown);
  assert.deepEqual(inspectEdit('codex',{tool_name:'mcp__service__unknown'}),unknown);
});

test('Git 允许只读、明确暂存、仅本组提交，拒绝通配、重定向、混合命令和其他 Git 写入',()=>{
  for(const command of ['git status --porcelain','git diff --cached -- README.md','git branch --show-current',
    'git log -1','git rev-parse HEAD']) assert.equal(shell(command),null);
  assert.deepEqual(shell("git add -- 'A B' C"),{op:'git',files:['A B','C']});
  assert.deepEqual(shell('git commit -m "message"'),{op:'commit',files:[]});
  assert.deepEqual(shell("git commit --only -m '描述；不转发' -- 'A B' C"),{op:'commit',files:['A B','C']});
  for(const bad of ['git add .','git add -- .','git add -- .\\','git add -A','git add -- *',
    'git add -- :(top)A','git add -- "$name"','git add A',
    'git commit -am "combined"','git commit --amend -m test','git commit -m x -- A',
    'git commit --only -m x','git commit -m "x" --all','git commit --only -m x -- D/..',
    'git reset --hard','git checkout main','git push','git clean -fd','git diff --output=other',
    'cmd /c git add .','powershell -Command "git reset --hard"',
    cli+' locks ; git add .','git status > out','git status\ngit commit -am "any"']) {
    assert.deepEqual(shell(bad),deny,bad);
  }
});

test('Git -C 仅传一个字面目录和目标路径，保留提交及只读检查',()=>{
  const gitDir=path.resolve('示例 仓库');
  for(const id of ['codex','agy']) {
    const read=line=>inspectEdit(id,command(id,line));
    const prefix='git -C '+quoted(gitDir)+' ';
    for(const op of ['status --porcelain','diff --cached','branch --show-current','rev-parse HEAD'])
      assert.equal(read(prefix+op),null);
    assert.deepEqual(read(prefix+'add -- "目录/A B"'),{op:'git',gitDir,files:['目录/A B']});
    const drive='D:\\Workspace Files\\中文 项目';
    assert.deepEqual(read('git -C "'+drive+'" add -- "File A"'),{op:'git',gitDir:drive,files:['File A']});
    assert.deepEqual(read('git -C '+quoted(drive)+" commit --only -m 'message' -- A"),
      {op:'commit',gitDir:drive,files:['A']});
    assert.deepEqual(read(prefix+'commit -m "私有提交说明"'),{op:'commit',gitDir,files:[]});
    const rel='..\\..\\其他目录';
    assert.deepEqual(read('git -C '+rel+' commit --only -m "私有说明" -- A B'),
      {op:'commit',gitDir:rel,files:['A','B']});
    for(const bad of ['-C dir add -- A','-c name=value add -- A','add .','commit -a -m test','push',
      'diff --output=secret','add -- *','reset --hard']) assert.deepEqual(read(prefix+bad),deny);
    for(const directory of ["''",'""','-C','$root','C:other','C:\\*','%TEMP%','@args','~/dir',
      '\\\\share\\dir','A:B:C','"repo"; git -C "other"'])
      assert.deepEqual(read('git -C '+directory+' add -- A'),deny,directory);
  }
});

test('只放行单条按字面秒数定时的 Start-Sleep，复合命令、表达式和脚本仍需检查',()=>{
  for(const id of ['codex','agy']) {
    const read=line=>inspectEdit(id,command(id,line));
    for(const valid of ['Start-Sleep -Seconds 90','start-sleep -seconds 0','START-SLEEP -SECONDS 10'])
      assert.equal(read(valid),null);
    for(const invalid of ['Start-Sleep -Seconds -2','Start-Sleep -Seconds 90.5','Start-Sleep -Seconds $n',
      'Start-Sleep -Milliseconds 90','Start-Sleep -Seconds 10 extra','Start-Sleep -Seconds 1; node app.js',
      'D:\\bin\\Start-Sleep.exe -Seconds 1']) assert.deepEqual(read(invalid),unknown,invalid);
    assert.deepEqual(read('Start-Sleep -Seconds 1; git add .'),deny);
  }
});

test('工具声明的第二个命令目录无法替换原生 cwd，纯读取仍然放行',()=>{
  const cwd=path.resolve('docs');
  for(const id of ['codex','agy']) {
    const read=(line,key,value)=>{
      const input=command(id,line);
      (id==='agy'?input.toolCall.args:input.tool_input)[key]=value;
      return inspectEdit(id,{...input,cwd});
    };
    for(const name of ['Cwd','cwd','workdir','working_directory','WorkingDirectory']) {
      assert.deepEqual(read('git add -- x',name,cwd),{op:'git',files:['x']});
      assert.deepEqual(read('git add -- x',name,path.resolve('other')),deny);
      assert.deepEqual(read('git add -- x',name,'relative'),deny);
      assert.deepEqual(read('git add -- x',name,null),deny);
      assert.equal(read('git status',name,path.resolve('other')),null);
      assert.equal(read('Get-Content A',name,path.resolve('other')),null);
    }
  }
});

test('明确的 CLI、简单文件操作、只读命令与需决策的脚本分开，命令不转发',()=>{
  for(const op of ['edit','locks','commit','checkpoint','release','status','inspect','announce','request','submit','resolve']) {
    assert.deepEqual(shell(cli+' '+op+" 'my file'"),codexCli(op,'my file'));
  }
  assert.deepEqual(shell(cli+" announce '允许 git push? 仅讨论' '半成品'"),codexCli('announce','允许 git push? 仅讨论','半成品'));
  assert.deepEqual(shell(cli+' submit D-1-1 A "说明"'),codexCli('submit','D-1-1','A','说明'));
  assert.deepEqual(shell(cli+' status'),codexCli('status'));
  assert.deepEqual(shell(cli.replace(token,'short')+' status'),deny);
  assert.deepEqual(shell(cli+' unknown'),deny);
  assert.deepEqual(shell('node "D:\\test\\yt.mjs" --task '+token+' locks'),deny);
  for(const cmd of ["rg 'path' .",'Get-ChildItem','Get-Location'])
    assert.equal(shell(cmd),null);
  for(const cmd of ['npm run build','node generate.js','dotnet build']) assert.deepEqual(shell(cmd),unknown);
  for(const cmd of ["Set-Content -LiteralPath '中文 文档' -Value 'hello'",'Remove-Item "中文 文档"',
    "Add-Content '中文 文档' 'extra'","Copy-Item 'B' -Destination '中文 文档'"])
    assert.deepEqual(shell(cmd),{op:'write',files:['中文 文档']});
  assert.deepEqual(shell('Move-Item -LiteralPath A -Destination B'),{op:'write',files:['A','B']});
  assert.deepEqual(shell('Rename-Item -Path A -NewName B'),{op:'write',files:['A','B']});
  for(const cmd of ['echo test >A','Set-Content $path any','Remove-Item -Recurse .',
    'Move-Item A $other','Remove-Item *.mjs','Remove-Item A,B','git status; Remove-Item A'])
    assert.deepEqual(shell(cmd),deny);
});

test('只报告单个可识别的读取路径，无法提取时放行读取，混合命令仍走原写入检查',()=>{
  const file='目录/代码 A.cs',read={op:'read',files:[file]};
  for(const id of ['codex','agy']) {
    const inspect=line=>inspectEdit(id,command(id,line));
    for(const cmd of ['Get-Content -LiteralPath','Get-Content -Encoding UTF8 -Path','get-content -Raw',
      'gc','cat','type','head','tail']) assert.deepEqual(inspect(cmd+' '+quoted(file)),read);
    assert.deepEqual(inspect('Get-Content "'+file+'" -Encoding UTF8 -TotalCount 12'),read);
    assert.deepEqual(inspect('Get-Content -LiteralPath "A[1]"'),{op:'read',files:['A[1]']});
    for(const path of ['','-Path','-Path A B','A,B','A*','e[0]','$p','"$path"','bad"','env:SECRET',
      '-LiteralPath '+quoted('a'.repeat(32*1024))]) assert.equal(inspect('Get-Content '+path),null,path);
    for(const cmd of ['Get-Content A > out','Get-Content A | Set-Content B','Get-Content $(Remove-Item A)',
      'Get-Content A; git add -- B','Get-Content A\nRemove-Item B']) assert.deepEqual(inspect(cmd),deny,cmd);
  }
  const codexRead=file_path=>inspectEdit('codex',{tool_name:'Read',tool_input:{file_path,command:'SECRET'}});
  assert.deepEqual(codexRead(file),read);
  assert.deepEqual(inspectEdit('codex',{tool_name:'read_file',tool_input:{path:file}}),read);
  assert.deepEqual(inspectEdit('agy',agy('view_file',{AbsolutePath:file})),read);
  for(const path of [undefined,'',null,{},['A'],'x\nSECRET','*.txt','a'.repeat(32*1024)]) {
    assert.equal(codexRead(path),null);
    assert.equal(inspectEdit('agy',agy('read_file',{Path:path})),null);
  }
});

function fixture(t,id) {
  const parent=path.resolve('artifacts/tests');
  fs.mkdirSync(parent,{recursive:true});
  const base=fs.mkdtempSync(path.join(parent,'edit-hook-'));
  const dir=path.join(base,'simulation-data'),script=path.join(base,'core','task-hook.mjs');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.dirname(script));
  for(const file of ['task-hook.mjs','edit-hook.mjs'])
    fs.copyFileSync(path.resolve('src/core',file),path.join(base,'core',file));
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync(base)),fs.realpathSync(parent));
    assert(path.basename(base).startsWith('edit-hook-'));
    fs.rmSync(base,{recursive:true,maxRetries:3});
  });
  const file=path.join(base,'message.jsonl'),conversation=randomUUID(),turn=randomUUID(),prompt='private';
  const seat=hookSeat(id,conversation,base,file),alternate=hookTranscript(id,conversation,file);
  const token=randomBytes(32).toString('hex');
  const registration={token,seat:'other',aliases:[seat,alternate],until:Date.now()+60000,guarded:[seat,alternate]};
  const save=patch=>fs.writeFileSync(path.join(dir,marker),JSON.stringify({...registration,...patch}));
  const info=id==='codex'?
    {hook_event_name:'PreToolUse',session_id:conversation,turn_id:turn,cwd:base,transcript_path:file}:
    {hookEventName:'PreToolUse',rootConversationId:conversation,conversationId:conversation,cwd:base,
      workspacePaths:[base],transcriptPath:file,lastUserInput:prompt};
  const input=command(id,'git add -- "示例 文件"');
  const run=patch=>handleHook(dir,id,{...info,...input,...patch});
  const invoke=patch=>new Promise((resolve,reject)=>{
    const child=execFile(process.execPath,[script,id],{timeout:5000,windowsHide:true},
      (error,stdout,stderr)=>error || stderr?reject(error??Error(stderr)):resolve(JSON.parse(stdout)));
    child.stdin.end(JSON.stringify({...info,...input,...patch}));
  });
  const denied=reason=>id==='codex'?
    {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason}}:
    {decision:'deny',reason};
  const proof=id==='codex'?turnProof(turn):promptProof(prompt);
  save();
  return {token,save,run,invoke,denied,alternate,base,removeGate:()=>fs.unlinkSync(path.join(path.dirname(script),'edit-hook.mjs')),
    envelope:{seat,proof,stop:false}};
}

for(const id of ['codex','agy']) {
  test(id+' 读取只报告路径，管道拒绝、断开和编辑解析脚本缺失均不拦截读取',async t=>{
    const {token,run,invoke,alternate,base,removeGate,envelope}=fixture(t,id);
    const file='目录/文件 A.txt';
    const native=id==='codex'?{tool_name:'Read',tool_input:{file_path:file,private:'SECRET'}}:
      agy('read_file',{Path:file,private:'SECRET'});
    const read=command(id,'Get-Content -LiteralPath '+quoted(file));
    const seen=[];
    const server=net.createServer(socket=>{
      let data='';
      socket.setEncoding('utf8');
      socket.on('data',part=>{
        data+=part;
        if(!data.endsWith('\n')) return;
        seen.push(JSON.parse(data));
        socket.end('拒绝内容不能影响读取');
      });
    });
    server.listen(pipePath(token));
    await once(server,'listening');
    t.after(()=>{if(server.listening) server.close();});
    const cwd=path.resolve('另一个工作区');
    assert.deepEqual(await invoke(native),{});
    assert.deepEqual(await run({...read,cwd}),{});
    assert.deepEqual(await run({...native,cwd:'relative'}),{});
    assert.deepEqual(await run({...read,cwd:cwd+'x'.repeat(32*1024)}),{});
    assert.deepEqual(await run(command(id,'Get-Content $file')),{});
    assert.deepEqual(seen,[{...envelope,edit:{op:'read',files:[file],cwd:base}},
      {...envelope,seat:alternate,edit:{op:'read',files:[file],cwd}}]);
    await new Promise(done=>server.close(done));
    assert.deepEqual(await invoke(native),{});
    assert.deepEqual(await run(read),{});
    removeGate();
    assert.deepEqual(await invoke(native),{});
    assert.deepEqual(await invoke(read),{});
    assert.notDeepEqual(await invoke(command(id,'Get-Content A; git add -- B')),{});
  });
  test(id+' 真实管道只传目标信息，钩子回传原生拒绝，脚本缺失、空响应或断连均拒绝受管写入',async t=>{
    const {token,run,invoke,denied,alternate,base,removeGate,envelope}=fixture(t,id);
    const reason='此文件暂未获得编辑权。请先申请并重新读取。';
    const seen=[];
    let response=reason;
    const server=net.createServer(socket=>{
      let data='';
      socket.setEncoding('utf8');
      socket.on('data',part=>{
        data+=part;
        if(!data.endsWith('\n')) return;
        seen.push(JSON.parse(data));
        socket.end(response);
      });
    });
    server.listen(pipePath(token));
    await once(server,'listening');
    t.after(()=>{if(server.listening) server.close();});
    assert.deepEqual(await invoke(),denied(reason));
    assert.deepEqual(seen,[{...envelope,edit:{op:'git',files:['示例 文件'],cwd:base}}]);
    // The real Codex CLI substitutes exec_command.workdir for session cwd.
    assert.deepEqual(await run({cwd:path.resolve('.')}),denied(reason));
    assert.deepEqual(seen.at(-1),{...envelope,seat:alternate,edit:{op:'git',files:['示例 文件'],cwd:path.resolve('.')}});
    response='ok';
    assert.deepEqual(await run(command(id,cli+' locks')),{});
    assert.deepEqual(seen.at(-1),{...envelope,edit:{...(id==='codex'?codexCli('locks'):{op:'cli',files:[]}),cwd:base}});
    assert.deepEqual(await run(command(id,'git status')),{});
    assert.equal(seen.length,3);
    const edit=id==='codex'?codex('apply_patch','*** Begin Patch\n*** Add File: A\n+SECRET\n*** End Patch'):
      agy('write_file',{Path:'A',Content:'SECRET'});
    assert.deepEqual(await run(edit),{});
    assert.deepEqual(seen.at(-1),{...envelope,edit:{op:'write',files:['A'],cwd:base}});
    const cwd=path.resolve('文档目录'),gitDir=path.resolve('目标目录');
    const commit=command(id,'git -C '+quoted(gitDir)+' commit --only -m "SECRET" -- "source file"');
    assert.deepEqual(await invoke({...commit,cwd}),{});
    assert.deepEqual(seen.at(-1),{...envelope,seat:alternate,
      edit:{op:'commit',files:['source file'],gitDir,cwd}});
    assert.deepEqual(await invoke({...commit,cwd:'relative'}),denied('未能核实工具的实际执行目录，请检查原会话。'));
    response='';
    const stopped=denied('未能核对本次编辑权，请在圆桌检查任务和钩子连接。');
    assert.deepEqual(await run(),stopped);
    await new Promise(done=>server.close(done));
    assert.deepEqual(await run(),stopped);
    assert.deepEqual(await invoke(),stopped);
    removeGate();
    assert.deepEqual(await invoke(),stopped);
  });
  test(id+' 私聊、其他席、子任务、提醒旧版与失效登记不触发编辑检查',async t=>{
    const {save,run}=fixture(t,id);
    assert.deepEqual(await run(id==='codex'?{transcript_path:path.resolve('other')}:{transcriptPath:path.resolve('other')}),{});
    assert.deepEqual(await run(id==='codex'?{agent_id:'child'}:{rootConversationId:'another'}),{});
    assert.deepEqual(await run(id==='codex'?{turn_id:''}:{lastUserInput:null}),{});
    for(const patch of [{guarded:undefined},{guarded:['someone else']},{until:0},{aliases:[]}]) {
      save(patch);
      assert.deepEqual(await run(),{});
    }
  });
}
