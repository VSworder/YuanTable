import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { codexMeetingTrust } from '../src/core/hook-setup.mjs';
import { pathToFileURL } from 'node:url';
import { LocalAccess, findAntigravity } from '../src/core/access.mjs';
import { findCodex } from '../src/core/codex-session.mjs';
import { SessionWire } from '../src/core/session-wire.mjs';

const join=path.join;
function put(file,content='synthetic') {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,content);
  return file;
}
const read=file=>fs.readFileSync(file,'utf8');
function fixture(t) {
  const root=path.join(import.meta.dirname,'../artifacts/tests');
  fs.mkdirSync(root,{recursive:true});
  const home=fs.mkdtempSync(join(root,'本地接入-'));
  const base=join(home,'试用 目录'),dir=join(base,'simulation-data');
  const codex=put(join(home,'bin','codex.exe'));
  const app=put(join(home,'apps','Programs','antigravity','resources','bin','language_server.exe'));
  const env={PATH:path.dirname(codex),LOCALAPPDATA:join(home,'apps')};
  const config=put(join(home,'.gemini','config','config.json'),
    '{"private":"unrelated-private-marker","sidecars":{"other":{"enabled":true}}}');
  const original=read(config);
  put(join(base,'YuanTable.exe'));
  const relay=join(base,'core','relay');
  fs.cpSync(join(import.meta.dirname,'../src/core/relay'),relay,{recursive:true});
  fs.mkdirSync(dir);
  const access=new LocalAccess(dir,{env,home,base});
  const wire=new SessionWire(dir,{home:access.codexHome,exe:codex,brain:join(access.agyHome,'brain')});
  wire.access=access;
  const rounds={wire};
  const command=(op,args={})=>access.command({op:'access.'+op,...args},rounds);
  const preview=(action='enable')=>command('preview',{action});
  const apply=(action='enable',token=preview(action).token)=>command('apply',{action,token,confirmed:true});
  t.after(()=>{ wire.close();fs.rmSync(home,{recursive:true,force:true,maxRetries:5}); });
  return {home,base,dir,app,codex,env,config,original,rounds,wire,command,access,preview,apply};
}

test('Codex 短会只查原目录的 hooks/list，按配置来源、命令和本次审批范围核实',async t=>{
  const {base:cwd,codex:exe,env}=fixture(t);
  const hook={command:'测试命令',configFile:join(cwd,'hooks.json')};
  const opts={exe,cwd,env,hook};
  const entry={handlerType:'command',command:hook.command,sourcePath:hook.configFile,
    enabled:true,trustStatus:'trusted',async:false,matcher:null};
  const hooks=['preToolUse','postToolUse','stop','permissionRequest'].map(eventName=>({...entry,eventName,
    matcher:eventName==='permissionRequest'?'^Bash$':null}));
  const row={cwd,hooks,errors:[],warnings:[]};
  const launch=reply=>(file,args,options)=>{
    assert.equal(file,exe);
    assert.equal(options.cwd,cwd);
    assert.deepEqual(args,['app-server','--stdio','-c','analytics.enabled=false']);
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
    const messages=[];
    child.stdin.on('data',data=>{
      const req=JSON.parse(data);
      messages.push(req.method);
      queueMicrotask(()=>{
        if(req.method==='initialize') child.stdout.write(JSON.stringify({id:req.id,result:{}})+'\n');
        if(req.method!=='hooks/list') return;
        assert.deepEqual(messages,['initialize','initialized','hooks/list']);
        assert.deepEqual(req.params,{cwds:[cwd]});
        if(reply===undefined) return;
        const bytes=Buffer.from(JSON.stringify({id:req.id,...reply})+'\n');
        const i=bytes.indexOf('测试');
        child.stdout.write(bytes.subarray(0,i+1));
        child.stdout.write(bytes.subarray(i+1));
      });
    });
    child.stdin.once('finish',()=>child.emit('close'));
    return child;
  };
  const probe=(approval=false,rows=[row])=>codexMeetingTrust({...opts,approval},launch({result:{data:rows}}));
  hooks.push({...hooks[0],command:'unrelated',trustStatus:'untrusted'},
    {...hooks[0],sourcePath:join(cwd,'other','hooks.json'),enabled:false});
  hooks[3].trustStatus='modified';
  assert.deepEqual(await probe(),{status:'trusted'});
  assert.deepEqual(await probe(true),{status:'blocked',blocked:['PermissionRequest']});
  hooks[0].trustStatus='untrusted';
  hooks[1].enabled=false;
  assert.deepEqual(await probe(),{status:'blocked',blocked:['PreToolUse','PostToolUse']});
  assert.deepEqual(await probe(false,[{...row,cwd:join(cwd,'other')}]),{status:'unknown'});
  hooks[0].trustStatus='managed';
  hooks[1].enabled=true;
  assert.equal((await probe()).status,'trusted');
  hooks[0].command='another';
  assert.equal((await probe()).status,'unknown');
  for(const reply of [undefined,{error:{message:'internal'}},{result:{data:[]}}])
    assert.deepEqual(await codexMeetingTrust(opts,launch(reply),50),{status:'unknown'});
});

test('只读发现默认程序和非常规 npm 布局，不启动候选程序或生成路径设置',t=>{
  const f=fixture(t);
  const status=f.command('status');
  assert.equal(status.codex,f.codex);
  assert.equal(status.agy,f.app);
  assert(!status.installed && !status.connected && status.canEnable);
  assert(!JSON.stringify(status).includes('unrelated-private-marker'));
  assert.deepEqual(fs.readdirSync(f.dir),[]);
  assert.deepEqual(fs.readdirSync(path.dirname(f.config)),['config.json']);
  const bin=join(f.home,'嵌套 npm');
  put(join(bin,'codex.cmd'),'DO NOT RUN');
  const standalone=put(join(bin,'node_modules','@openai','codex','node_modules','@openai',
    'codex-win32-x64','vendor','x86_64-pc-windows-msvc','bin','codex.exe'));
  assert.equal(findCodex({PATH:'"'+bin+'"'},f.home),standalone);
  const launcher=put(join(f.home,'另一份安装','resources','app','bin','antigravity.cmd'));
  const alternate=put(join(f.home,'另一份安装','resources','bin','language_server.exe'));
  assert.equal(findAntigravity({PATH:path.dirname(launcher)}),alternate);
  assert.equal(findAntigravity({PATH:'relative'}),'');
});

test('资源管理器缺少 CLI 的 PATH 时，按显式 CODEX_HOME 识别同一套 npm 安装，保留原优先级',t=>{
  const f=fixture(t);
  const root=join(f.home,'工具 集');
  const env={CODEX_HOME:join(root,'codex-home'),PATH:''};
  fs.mkdirSync(join(env.CODEX_HOME,'sessions'),{recursive:true});
  const access=new LocalAccess(f.dir,{env,home:f.home,base:f.base});
  put(join(root,'bin','codex.exe'));
  const exe=put(join(root,'node_modules','@openai','codex-win32-x64','vendor',
    'x86_64-pc-windows-msvc','bin','codex.exe'));
  assert.equal(access.discover().codex,'');
  put(join(root,'bin','codex.cmd'),'DO NOT RUN');
  put(join(root,'node_modules','.bin','codex.cmd'),'DO NOT RUN');
  assert.equal(access.discover().codex,'');
  put(join(root,'node_modules','@openai','codex','package.json'),'{}');
  assert.equal(access.discover().codex,exe);
  assert.equal(findCodex({...env,PATH:f.env.PATH},f.home),f.codex);
  assert.equal(findCodex({PATH:''},f.home),undefined);
  assert.deepEqual(fs.readdirSync(f.dir),[]);
  put(access.settingsFile,JSON.stringify({version:1,codex:join(root,'missing','codex.exe'),agy:''}));
  assert.equal(access.discover().codex,'');
});

test('手选程序单独保存，失效时明确报错，不静默改用其他程序，不触碰全局配置',t=>{
  const f=fixture(t);
  const alternate=put(join(f.home,'自选','codex.exe'));
  const launcher=put(join(f.home,'另一份','Antigravity.exe'));
  const server=put(join(f.home,'另一份','resources','bin','language_server.exe'));
  const before=f.preview();
  const s=f.command('paths',{codex:alternate,agy:launcher});
  assert.equal(s.agy,server);
  assert.equal(s.codex,alternate);
  assert.equal(f.wire.exe,alternate);
  assert(!s.installed);
  assert.throws(()=>f.apply('enable',before.token),/授权/);
  assert.equal(read(f.config),f.original);
  assert(!fs.existsSync(s.componentDir));
  assert.throws(()=>f.command('paths',{codex:f.app,agy:''}),/codex.exe/);
  assert.throws(()=>f.command('paths',{codex:'codex.exe',agy:''}),/路径/);
  fs.unlinkSync(alternate);
  f.access.configureWire(f.wire);
  assert(!f.wire.exe);
  assert.match(f.command('status').notice,/失效/);
  const fresh=new LocalAccess(f.dir,{base:f.base,env:f.env,home:f.home});
  assert.equal(fresh.discover().agy,server);
  f.command('paths',{codex:'',agy:''});
  assert.equal(f.wire.exe,f.codex);
  assert.equal(read(f.config),f.original);
});

test('查看变更、取消、陈旧授权或会话忙均不能安装；申请过期和错误操作后须重新预览',t=>{
  const f=fixture(t);
  const first=f.preview();
  assert(first.detail.includes(f.config) && first.detail.includes(f.app) && first.detail.includes(f.base));
  assert.match(first.detail,/沙箱外/);
  assert.match(first.detail,/备份/);
  assert(!first.detail.includes('unrelated-private-marker'));
  assert.equal(first.confirmLabel,'安装并启用');
  assert.throws(()=>f.command('apply',{action:'enable',token:first.token}),/授权/);
  assert.throws(()=>f.apply('enable',first.token),/授权/);
  const old=f.preview();
  f.access.review.expires=0;
  assert.throws(()=>f.apply('enable',old.token),/授权/);
  const stale=f.preview();
  put(f.config,f.original+'\n');
  assert.throws(()=>f.apply('enable',stale.token),/授权/);
  const wrong=f.preview();
  assert.throws(()=>f.apply('disable',wrong.token),/不允许/);
  assert.throws(()=>f.apply('enable',wrong.token),/授权/);
  f.rounds.busy=true;
  assert.throws(()=>f.preview(),/进行中/);
  assert.throws(()=>f.command('paths',{codex:'',agy:''}),/进行中/);
  assert.equal(read(f.config),f.original+'\n');
  assert.deepEqual(fs.readdirSync(path.dirname(f.config)),['config.json']);
});

test('实际回环只承认已确认安装的组件，停用后断连，卸载保留其他集成',async t=>{
  const f=fixture(t);
  f.access.configureWire(f.wire);
  f.wire.start();
  assert(!f.wire.server);
  const offer=f.preview();
  f.rounds.review={token:'old'};
  const status=f.apply('enable',offer.token);
  assert(status.installed && status.enabled && status.matched && !status.connected);
  assert.equal(f.rounds.review,null);
  assert(status.canDisable && !status.canUninstall && !status.canEnable);
  assert.throws(()=>f.apply('enable',offer.token));
  assert.throws(()=>f.preview('uninstall'),/停用/);
  const manifest=JSON.parse(read(join(status.componentDir,'sidecar.json')));
  const {bindingCheck,pollOnce}=await import(pathToFileURL(manifest.args[0]));
  const valid=bindingCheck(...manifest.args);
  assert(valid());
  f.wire.start();
  if(!fs.existsSync(f.wire.descriptor)) await once(f.wire.server,'listening');
  const {port,token}=JSON.parse(read(f.wire.descriptor));
  const poll=current=>pollOnce({dispatch:{controlPort:port}},token,f.app,()=>assert.fail('no delivery'),current);
  await assert.rejects(poll(undefined));
  await assert.rejects(poll(Object.assign(()=>true,{binding:'0'.repeat(64)})));
  assert(!f.wire.connected);
  assert.equal(await poll(valid),false);
  assert(f.command('status').connected);
  const disabled=f.apply('disable');
  assert(disabled.installed && !disabled.enabled && !disabled.connected && disabled.canUninstall);
  assert(!valid());
  assert(!f.wire.server && !fs.existsSync(f.wire.descriptor));
  fs.unlinkSync(f.app);
  const remaining=f.command('status');
  assert(remaining.canUninstall && !remaining.canEnable && !remaining.available);
  const removed=f.apply('uninstall');
  assert(!removed.installed && !removed.enabled);
  assert(!fs.existsSync(status.componentDir));
  assert.deepEqual(JSON.parse(read(f.config)),JSON.parse(f.original));
});

test('目录迁移与更换反重力程序需要重新确认，先前绑定不占用新目录',t=>{
  const f=fixture(t);
  f.apply();
  const other=put(join(f.home,'新','language_server.exe'));
  const s=f.command('paths',{codex:'',agy:other});
  assert(s.installed && s.enabled && !s.matched && s.canEnable);
  assert(!f.wire.sidecarAllowed);
  assert.equal(f.preview().confirmLabel,'更新并启用');
  const next=join(f.home,'迁移后');
  fs.cpSync(join(f.base,'core'),join(next,'core'),{recursive:true});
  put(join(next,'YuanTable.exe'));
  const moved=new LocalAccess(join(next,'simulation-data'),{home:f.home,base:next,env:f.env});
  const migration=moved.command({op:'access.preview',action:'enable'},f.rounds);
  assert.match(migration.confirmLabel,/迁移/);
  assert(migration.detail.includes(f.base) && migration.detail.includes(next));
  assert.equal(f.command('status').installedBase,f.base);
});
