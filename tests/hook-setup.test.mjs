import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { inspectHooks,applyHooks } from '../src/core/hook-setup.mjs';
import { CommandError } from '../src/core/errors.mjs';
import { LocalAccess } from '../src/core/access.mjs';

const read=p=>fs.readFileSync(p,'utf8');
const write=(p,text)=>fs.writeFileSync(p,text);
const doc=p=>JSON.parse(read(p));
const cmd={type:'command',command:'unrelated-hook'};

function fixture(t) {
  const parent=path.resolve('artifacts/tests');
  fs.mkdirSync(parent,{recursive:true});
  const root=fs.mkdtempSync(path.join(parent,'hook-setup-'));
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync(root)),fs.realpathSync(parent));
    assert(path.basename(root).startsWith('hook-setup-'));
    fs.rmSync(root,{recursive:true,maxRetries:4});
  });
  const base=path.join(root,"table's 中文 目录"),folder=path.join(root,'ag'),codexHome=path.join(root,'codex');
  const opts={base,folder,codexHome},script=path.join(base,'core','task-hook.mjs');
  for(const dir of [folder,codexHome,path.dirname(script)]) fs.mkdirSync(dir,{recursive:true});
  write(script,"console.log(JSON.stringify(process.argv.slice(2)));");
  write(path.join(base,'core','edit-hook.mjs'),'/* isolated gate */');
  const inspect=id=>inspectHooks(id,opts);
  const apply=(id,enable)=>applyHooks(id,opts,inspect(id).revision,enable);
  return {root,opts,script,inspect,apply};
}

for(const id of ['codex','agy']) {
  const commandFor=o=>id==='codex'?o.hooks.Stop.at(-1).hooks[0]:o['yuantable-task-v1'].Stop[0];
  test(id+' Windows 改变启动路径大小写仍识别同一份钩子，不接受参数或单组改写',{skip:process.platform!=='win32'},t=>{
    const {opts,apply,inspect}=fixture(t);
    const alternate={...opts,base:opts.base.toUpperCase()};
    apply(id,true);
    const file=inspect(id).configFile,raw=read(file);
    const info=inspectHooks(id,alternate);
    assert.equal(info.problem,'');
    assert(info.installed && info.guarded);
    assert.equal(info.approval,id==='codex');
    assert.equal(read(file),raw);
    const exe=JSON.stringify(process.execPath.replaceAll("'","''")).slice(1,-1);
    const recased=raw.replaceAll(exe,exe.toUpperCase());
    assert.notEqual(recased,raw);
    write(file,recased);
    assert(inspectHooks(id,alternate).guarded);
    write(file,raw);
    const mixed=doc(file);
    commandFor(mixed).command=commandFor(mixed).command.replace("table","TABLE");
    write(file,JSON.stringify(mixed));
    assert(inspectHooks(id,alternate).problem);
    write(file,raw.replaceAll(' '+id+'"',' '+id.toUpperCase()+'"'));
    assert(inspectHooks(id,alternate).problem);
    write(file,raw);
    assert.throws(()=>applyHooks(id,alternate,info.revision,false),CommandError);
    applyHooks(id,alternate,inspectHooks(id,alternate).revision,false);
    applyHooks(id,alternate,inspectHooks(id,alternate).revision,true);
    assert(inspect(id).guarded);
    apply(id,false);
  });

  test(id+' 预览只读、独立安装、备份及精确卸载，保留其他钩子',t=>{
    const {opts,inspect,apply,script}=fixture(t);
    const file=path.join(id==='codex'?opts.codexHome:opts.folder,'hooks.json');
    const original=id==='codex'?{description:'不公开',hooks:{Stop:[{hooks:[cmd]}],PermissionRequest:[{hooks:[cmd]}]}}:
      {other:{enabled:true,Stop:[cmd],PreToolUse:[{matcher:'run_command',hooks:[cmd]}]}};
    const raw='\uFEFF'+JSON.stringify(original)+'\r\n';
    write(file,raw);
    const preview=inspect(id);
    assert.equal(preview.problem,'');
    assert(!preview.installed && preview.detail.includes(file) && preview.detail.includes(process.execPath));
    assert(preview.detail.includes('所有会话') && preview.detail.includes('信任') && preview.detail.includes('备份'));
    assert(preview.detail.includes('PreToolUse') && preview.detail.includes('编辑权') && preview.detail.includes('文件路径'));
    assert.equal(preview.detail.includes('PermissionRequest'),id==='codex');
    assert.equal(preview.approval,false);
    assert(!JSON.stringify(preview).includes(cmd.command));
    assert.equal(read(file),raw);
    assert(!fs.existsSync(path.join(path.dirname(file),'yuantable-backups')));
    assert.throws(()=>applyHooks(id,opts,preview.revision,false),CommandError);
    const on=applyHooks(id,opts,preview.revision,true);
    assert.equal(read(on.backup),raw);
    assert(inspect(id).installed);
    assert(inspect(id).guarded);
    assert.equal(inspect(id).approval,id==='codex');
    const installed=doc(file),command=commandFor(installed);
    assert.equal(command.type,'command');
    assert.equal(command.timeout,3);
    assert(command.command.replaceAll("''","'").includes(script));
    if(id==='codex') {
      assert.deepEqual(installed.hooks.PreToolUse,[{hooks:[{...command,timeout:10}]}]);
      assert.deepEqual(installed.hooks.PermissionRequest,[{hooks:[cmd]},{matcher:'^Bash$',hooks:[{...command,timeout:140}]}]);
      assert.match(preview.detail,/默认关闭.*命令、目录和理由.*120 秒/);
      assert.deepEqual(installed.hooks.PostToolUse,[{hooks:[command]}]);
      assert.deepEqual(installed.hooks.Stop,[{hooks:[cmd]},{hooks:[command]}]);
    } else assert.deepEqual(installed['yuantable-task-v1'],
      {PreInvocation:[command],Stop:[command],PreToolUse:[{matcher:'.*',hooks:[{...command,timeout:10}]}]});
    assert.throws(()=>applyHooks(id,opts,preview.revision,true),CommandError);
    assert.throws(()=>apply(id,true),CommandError);
    const before=read(file);
    assert.equal(read(apply(id,false).backup),before);
    assert.deepEqual(doc(file),original);
    assert(!inspect(id).installed);
  });

  test(id+' 旧版二项登记只保留提醒，升级必须经卸载和安装确认，写前检查脚本也绑定预览',t=>{
    const {inspect,apply,opts}=fixture(t);
    const file=inspect(id).configFile;
    apply(id,true);
    const old=doc(file);
    delete (id==='codex'?old.hooks:old['yuantable-task-v1']).PreToolUse;
    if(id==='codex') delete old.hooks.PermissionRequest;
    write(file,JSON.stringify(old));
    const legacy=inspect(id);
    assert(legacy.installed && !legacy.guarded && !legacy.problem);
    assert.match(legacy.detail,/卸载旧版/);
    assert.throws(()=>apply(id,true),CommandError);
    assert.deepEqual(doc(file),old);
    apply(id,false);
    const proposal=inspect(id);
    const gate=path.join(opts.base,'core','edit-hook.mjs');
    write(gate,'/* change */');
    assert.throws(()=>applyHooks(id,opts,proposal.revision,true),CommandError);
    apply(id,true);
    assert(inspect(id).guarded);
    fs.unlinkSync(gate);
    assert(!inspect(id).guarded);
    apply(id,false);
    assert.throws(()=>apply(id,true),CommandError);
  });

  test(id+' 新配置只写指定目录，Windows 实际命令可用中文、空格和单引号',t=>{
    const {opts,inspect,apply}=fixture(t);
    const {configFile}=inspect(id);
    assert(!fs.existsSync(configFile));
    assert.equal(apply(id,true).backup,'');
    assert(!fs.existsSync(path.join(id==='codex'?opts.folder:opts.codexHome,'hooks.json')));
    if(process.platform!=='win32') return;
    const {command}=commandFor(doc(configFile));
    const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,PATHEXT:'.EXE',TEMP:opts.base,TMP:opts.base};
    const result=id==='codex'?
      spawnSync(ps,['-NoProfile','-NonInteractive','-Command',command],{encoding:'utf8',windowsHide:true,env}):
      spawnSync(process.env.ComSpec,['/d','/s','/c',command],{windowsVerbatimArguments:true,windowsHide:true,encoding:'utf8',env});
    assert.equal(result.status,0,result.error?.message??result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),[id]);
  });

  test(id+' 拒绝其他圆桌、重复登记、残缺及被修改的配置',t=>{
    const {root,opts,apply,inspect}=fixture(t);
    const file=inspect(id).configFile;
    apply(id,true);
    const base=path.join(root,'另一份');
    fs.cpSync(opts.base,base,{recursive:true});
    assert(inspectHooks(id,{...opts,base}).problem);
    const original=doc(file);
    for(const change of ['duplicate','partial','modified']) {
      const o=structuredClone(original);
      if(change==='modified') commandFor(o).timeout++;
      if(change==='duplicate') {
        if(id==='codex') o.hooks.Stop.push(o.hooks.Stop[0]);
        else o.cloned=o['yuantable-task-v1'];
      }
      if(change==='partial') delete (id==='codex'?o.hooks:o['yuantable-task-v1']).Stop;
      write(file,JSON.stringify(o));
      assert(inspect(id).problem);
      assert.throws(()=>apply(id,false),CommandError);
      assert.deepEqual(doc(file),o);
    }
  });

  test(id+' 预览后更改钩子或配置则拒绝，写入失败保留原文件',t=>{
    const {script,opts,inspect,apply}=fixture(t),file=inspect(id).configFile;
    write(file,'{}');
    const preview=inspect(id);
    write(script,'/* new */');
    assert.throws(()=>applyHooks(id,opts,preview.revision,true),CommandError);
    const next=inspect(id);
    write(file,'{} ');
    assert.throws(()=>applyHooks(id,opts,next.revision,true),CommandError);
    t.mock.method(fs,'renameSync',()=>{throw Error('private');});
    assert.throws(()=>apply(id,true),e=>e instanceof CommandError&&!e.message.includes('private'));
    assert.equal(read(file),'{} ');
    assert(!fs.readdirSync(path.dirname(file)).some(s=>s.endsWith('.tmp')));
  });
}

test('Codex 三项旧版保留写前检查，桌内审批需完整配置和新的安装确认',t=>{
  const {inspect,apply}=fixture(t);
  const file=inspect('codex').configFile;
  apply('codex',true);
  const full=doc(file),old=structuredClone(full);
  delete old.hooks.PermissionRequest;
  write(file,JSON.stringify(old));
  const info=inspect('codex');
  assert(info.installed && info.guarded && !info.approval && !info.problem);
  assert.match(info.detail,/未登记桌内审批/);
  assert.throws(()=>apply('codex',true),CommandError);
  assert.deepEqual(doc(file),old);
  apply('codex',false);
  apply('codex',true);
  assert.deepEqual(doc(file),full);
  for(const variant of ['partial','different','duplicate']) {
    const bad=structuredClone(full);
    if(variant==='partial') delete bad.hooks.PreToolUse;
    if(variant==='different') bad.hooks.PermissionRequest[0].matcher='.*';
    if(variant==='duplicate') bad.hooks.PermissionRequest.push(bad.hooks.PermissionRequest[0]);
    write(file,JSON.stringify(bad));
    assert(inspect('codex').problem && !inspect('codex').approval);
    assert.throws(()=>apply('codex',false),CommandError);
    assert.deepEqual(doc(file),bad);
  }
});

test('反重力旧的平铺写前项不能标为就绪，精确移除再安装才启用分组',t=>{
  const {inspect,apply}=fixture(t);
  const file=inspect('agy').configFile;
  apply('agy',true);
  const current=doc(file),legacy=structuredClone(current);
  const group=legacy['yuantable-task-v1'];
  group.PreToolUse=group.PreToolUse[0].hooks;
  write(file,JSON.stringify(legacy));
  const old=inspect('agy');
  assert(old.installed && !old.guarded && !old.problem);
  assert.throws(()=>apply('agy',true),CommandError);
  assert.deepEqual(doc(file),legacy);
  apply('agy',false);
  apply('agy',true);
  assert.deepEqual(doc(file),current);
  assert(inspect('agy').guarded);
  current['yuantable-task-v1'].PreToolUse[0].matcher='read_file';
  write(file,JSON.stringify(current));
  assert(inspect('agy').problem);
  assert.throws(()=>apply('agy',false),CommandError);
});

test('拒绝非法 JSON、重复键、未接入引擎及不安全路径',t=>{
  const {inspect,apply,opts}=fixture(t),file=inspect('codex').configFile;
  for(const invalid of ['{"private":','{"hooks":1}','{"hooks":null}','{"hooks":{"Stop":[3]}}',
    '{"hooks":{},"\\u0068ooks":{}}','{"hooks":{},"extra":{"private":1,"private":2}}',
    '{"n":9007199254740993}','[]']) {
    write(file,invalid);
    const info=inspect('codex');
    assert(info.problem && !info.revision && !info.problem.includes('private'));
    assert.throws(()=>apply('codex',true),CommandError);
    assert.equal(read(file),invalid);
  }
  for(const id of ['cc','opencode','dsh','unknown']){
    assert(inspect(id).problem);
    assert.throws(()=>apply(id,true),CommandError);
  }
  for(const base of ['relative',opts.base+'%TEMP%',opts.base+' & echo',opts.base+'\n']) {
    assert(inspectHooks('agy',{...opts,base}).problem);
  }
  const original=fs.lstatSync;
  t.mock.method(fs,'lstatSync',(p,o)=>p===file?{isFile:()=>true,nlink:2n}:original(p,o));
  assert.match(inspect('codex').problem,/链接/);
});

test('本机接入的提醒授权绑定引擎和操作，拒绝未确认、重放及讨论中变更，不影响反重力组件',t=>{
  const {root,opts}=fixture(t);
  const dir=path.join(opts.base,'simulation-data'),bin=path.join(root,'bin');
  const ag=path.join(root,'.gemini','config');
  for(const p of [dir,ag,bin]) fs.mkdirSync(p,{recursive:true});
  write(path.join(bin,'codex.exe'),'DO NOT RUN');
  const config=path.join(ag,'config.json'),original='{"sidecars":{"other":{"enabled":true}}}';
  write(config,original);
  const env={PATH:bin,CODEX_HOME:opts.codexHome};
  const access=new LocalAccess(dir,{env,home:root,base:opts.base}),rounds={wire:{}};
  const command=(op,action,token,confirmed)=>access.command({op:'access.'+op,action,token,confirmed},rounds);
  const action='hook.codex.enable',preview=()=>command('preview',action).token;
  const file=path.join(opts.codexHome,'hooks.json');
  assert.deepEqual(command('status').hooks.map(h=>h.id).sort(),['agy','codex']);
  assert.throws(()=>command('apply',action,preview(),false),CommandError);
  assert.throws(()=>command('apply','hook.agy.enable',preview(),true),CommandError);
  const busy=preview();
  rounds.busy=true;
  assert.throws(()=>command('apply',action,busy,true),CommandError);
  rounds.busy=false;
  assert(!fs.existsSync(file));
  const token=preview();
  assert(command('apply',action,token,true).hooks.some(h=>h.id==='codex'&&h.installed));
  const remove='hook.codex.remove';
  assert(!command('apply',remove,command('preview',remove).token,true).hooks.some(h=>h.installed));
  assert.throws(()=>command('apply',action,token,true),CommandError);
  assert(!fs.existsSync(path.join(ag,'hooks.json')));
  assert.equal(read(config),original);
});
