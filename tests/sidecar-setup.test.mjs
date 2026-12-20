import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { applySidecar, inspectSidecar } from '../src/core/sidecar-setup.mjs';
import { bindingCheck, pollOnce } from '../src/core/relay/agy-sidecar.mjs';
import { sign, verified } from '../src/core/relay/agy-desktop.mjs';
import { configure } from '../tools/table-sidecar.mjs';

const name='yuantable-desktop';
const files=['agy-sidecar.mjs','agy-desktop.mjs','index.mjs'];
const original='\uFEFF{"sidecars":{"another":{"enabled":true}},"retain":"原内容"}\r\n';
const write=(p,s)=>fs.writeFileSync(p,s);
const read=p=>fs.readFileSync(p,'utf8');
const parse=p=>JSON.parse(read(p).replace(/^\uFEFF/,''));
const hash=s=>createHash('sha256').update(s).digest('hex');

function fixture(t) {
  const parent=path.resolve('artifacts/tests');
  fs.mkdirSync(parent,{recursive:true});
  const root=fs.mkdtempSync(path.join(parent,'sidecar-setup-'));
  t.after(()=>fs.rmSync(root,{recursive:true,maxRetries:4}));
  const build=dir=>{
    const base=path.join(root,dir),target=path.join(base,'core','relay');
    fs.mkdirSync(target,{recursive:true});
    for(const f of files) write(path.join(target,f),'// '+dir+' '+f);
    write(path.join(base,'YuanTable.exe'),'fixture');
    return base;
  };
  const folder=path.join(root,'配置'),app=path.join(root,'自选 App','language_server.exe');
  fs.mkdirSync(folder);
  fs.mkdirSync(path.dirname(app));
  write(app,'fake agentapi');
  const config=path.join(folder,'config.json');
  write(config,original);
  const opts={folder,app,base:build('试用包 1')};
  const component=path.join(folder,'sidecars',name);
  const manifest=path.join(component,'sidecar.json'),owner=path.join(component,'yuantable-install.json');
  const apply=(action,options=opts)=>applySidecar(action,options,inspectSidecar(options).revision);
  return {opts,build,apply,config,component,manifest,owner};
}

test('只读预检遇到缺配置、格式错误、未知归属或缺少程序时拒绝启用，不回显私有内容',t=>{
  const {opts,config,component,apply}=fixture(t);
  fs.unlinkSync(config);
  const noConfig=inspectSidecar({...opts,app:''});
  assert.match(noConfig.problem,/未找到/);
  assert.equal(noConfig.configFile,config);
  assert.equal(noConfig.componentDir,component);
  assert.equal(noConfig.backupDir,path.join(opts.folder,'yuantable-backups'));
  for(const invalid of ['{"私密":','{"sidecars":42}','{"v":9007199254740993}']) {
    write(config,invalid);
    const result=inspectSidecar(opts);
    assert(result.problem);
    assert(!result.problem.includes('私密'));
    assert.equal(result.revision,'');
    assert.throws(()=>apply('enable'));
    assert.equal(read(config),invalid);
  }
  assert(!fs.existsSync(component));
  write(config,original);
  const missing={...opts,app:path.join(opts.folder,'missing.exe')};
  assert(!inspectSidecar(missing).available);
  assert.throws(()=>apply('enable',missing),/missing-app/);
  fs.mkdirSync(component,{recursive:true});
  const keep=path.join(component,'other.txt');
  write(keep,'unknown');
  assert.match(inspectSidecar(opts).problem,/conflict/);
  for(const action of ['enable','disable','uninstall']) assert.throws(()=>apply(action));
  assert.equal(read(keep),'unknown');
  assert.equal(read(config),original);
});

test('显式启用传入选定程序与本包描述文件，停用保留组件，旧进程拒绝接入',t=>{
  const {opts,config,component,manifest,apply}=fixture(t);
  const status=inspectSidecar(opts);
  assert.equal(status.folder,opts.folder);
  assert.equal(status.configFile,config);
  assert.equal(status.componentDir,component);
  assert(status.available && !status.installed && !status.enabled && !status.matched);
  assert(!fs.existsSync(status.backupDir));
  assert.throws(()=>applySidecar('enable',opts),/changed/);
  assert.throws(()=>apply('restart'),/invalid/);
  assert.equal(read(config),original);
  const on=apply('enable');
  assert(on.installed && on.enabled && on.matched);
  assert.equal(on.installedBase,opts.base);
  assert.equal(on.installedApp,opts.app);
  assert(!on.legacy);
  assert.equal(read(on.backup),original);
  assert.equal(path.dirname(path.dirname(on.backup)),on.backupDir);
  const {args,command}=parse(manifest);
  assert.equal(command,process.execPath);
  assert.deepEqual(args,[path.join(component,files[0]),path.join(opts.base,'simulation-data','table-sidecar.json'),opts.app]);
  const current=bindingCheck(...args);
  assert(current());
  assert.match(on.binding,/^[0-9a-f]{64}$/);
  assert.equal(current.binding,on.binding);
  assert(!bindingCheck(args[0],args[1],path.join(opts.base,'another.exe'))());
  assert(!bindingCheck(args[0],path.join(opts.base,'other.json'),args[2])());
  assert.equal(apply('enable').backup,undefined);
  const off=apply('disable');
  assert(off.installed && !off.enabled && off.matched);
  assert.equal(parse(config).sidecars[name].enabled,false);
  assert.equal(parse(config).sidecars.another.enabled,true);
  assert(!current());
  assert.equal(apply('disable').backup,undefined);
  assert.equal(read(on.backup),original);
});

test('确认前配置、目标目录、脚本、程序或已装内容变化都使旧确认失效',t=>{
  const {opts,config,component,apply,build}=fixture(t);
  const first=inspectSidecar(opts);
  const stale=options=>assert.throws(()=>applySidecar('enable',options,first.revision),/changed/);
  write(config,original+' ');
  stale(opts);
  write(config,original);
  stale({...opts,base:build('第二包')});
  stale({...opts,app:path.join(opts.base,'YuanTable.exe')});
  const source=path.join(opts.base,'core','relay',files[0]);
  const old=read(source);
  write(source,old+'\n// upgrade');
  stale(opts);
  write(source,old);
  write(opts.app,'updated agentapi');
  stale(opts);
  assert(!fs.existsSync(component));
  const on=apply('enable');
  const installed=path.join(component,files[0]);
  const current=bindingCheck(...parse(path.join(component,'sidecar.json')).args);
  assert(current());
  write(installed,'external changes');
  assert(!current());
  assert.match(inspectSidecar(opts).problem,/conflict/);
  for(const action of ['enable','disable','uninstall'])
    assert.throws(()=>applySidecar(action,opts,on.revision),/conflict/);
  assert.equal(read(installed),'external changes');
  assert.equal(parse(config).sidecars[name].enabled,true);
});

test('兼容旧双参数登记，迁移需确认目标目录，升级时核对脚本并让旧进程停止',t=>{
  const {opts,config,build,apply,manifest,owner}=fixture(t);
  apply('enable');
  const legacy=parse(manifest);
  legacy.args.pop();
  write(manifest,JSON.stringify(legacy));
  write(owner,JSON.stringify({...parse(owner),hash:hash(read(manifest))}));
  const current=bindingCheck(...legacy.args,opts.app);
  assert(current());
  const next={...opts,base:build('移动后的包')};
  const before=inspectSidecar(next);
  assert(before.installed && before.enabled && !before.matched);
  assert.equal(before.installedBase,opts.base);
  assert(before.legacy);
  assert.equal(before.installedApp,process.env.LOCALAPPDATA?
    path.join(process.env.LOCALAPPDATA,'Programs','antigravity','resources','bin','language_server.exe'):'');
  assert.throws(()=>configure('enable',next),/迁移/);
  assert.throws(()=>applySidecar('enable',next,inspectSidecar(opts).revision),/changed/);
  const moved=applySidecar('enable',next,before.revision);
  assert(moved.enabled && moved.matched);
  assert.equal(moved.installedBase,next.base);
  assert.notEqual(moved.binding,before.binding);
  assert.equal(read(moved.backup),read(config));
  assert(!current());
  const newBinding=bindingCheck(...parse(manifest).args);
  assert(newBinding());
  write(path.join(next.base,'core','relay',files[1]),'// new release');
  const pending=inspectSidecar(next);
  assert(pending.installed && pending.enabled && !pending.matched);
  assert(newBinding());
  assert(apply('enable',next).matched);
  assert(!newBinding());
});

test('可从新目录停用及卸载旧登记，即使原程序已不存在。只移除核验过的组件',t=>{
  const {opts,component,config,apply,build,manifest}=fixture(t);
  const on=apply('enable');
  const current=bindingCheck(...parse(manifest).args);
  assert(current());
  fs.unlinkSync(opts.app);
  fs.unlinkSync(path.join(opts.base,'YuanTable.exe'));
  const next={...opts,base:build('新包'),app:''};
  const missing=inspectSidecar(next);
  assert(missing.installed && missing.enabled && !missing.available);
  assert.equal(missing.installedApp,opts.app);
  assert.equal(missing.installedBase,opts.base);
  assert(!apply('disable',next).enabled);
  assert(!current());
  const before=read(config);
  const result=apply('uninstall',next);
  assert(!result.installed && !result.enabled && !result.problem);
  assert(!fs.existsSync(component));
  assert.deepEqual(parse(config),JSON.parse(original.slice(1)));
  assert.equal(read(result.backup),before);
  assert.equal(read(on.backup),original);
  assert.throws(()=>apply('uninstall',next),/not-installed/);
});

test('卸载保留组件目录中的额外文件及其他集成，不覆盖安装后的用户改动',t=>{
  const {opts,apply,component,config,owner,manifest}=fixture(t);
  const on=apply('enable');
  const extra=path.join(component,'user-notes.txt');
  write(extra,'keep');
  const now=parse(config);
  now.sidecars.newIntegration={enabled:false};
  now.retain='新的用户设置';
  write(config,JSON.stringify(now));
  assert.throws(()=>applySidecar('uninstall',opts,on.revision),/changed/);
  const removed=apply('uninstall');
  assert.match(removed.problem,/保留/);
  assert.equal(read(extra),'keep');
  assert(!fs.existsSync(owner) && !fs.existsSync(manifest));
  delete now.sidecars[name];
  assert.deepEqual(parse(config),now);
  assert.throws(()=>apply('enable'));
});

test('写入全局配置失败时回滚本次创建的组件，不留下伪安装状态',t=>{
  const {opts,config,component,apply}=fixture(t);
  const rename=fs.renameSync;
  t.mock.method(fs,'renameSync',(file,target)=>{
    if(target===config) throw Object.assign(new Error('simulated'),{code:'EACCES'});
    return rename(file,target);
  });
  assert.throws(()=>apply('enable'),/io/);
  assert(!fs.existsSync(component));
  assert(!inspectSidecar(opts).installed);
  assert.equal(read(config),original);
});

test('心跳把当前安装指纹与本次挑战一起签名，停用后不再领取任务',async t=>{
  const {opts,manifest,apply}=fixture(t);
  const on=apply('enable');
  const current=bindingCheck(...parse(manifest).args);
  const token=hash('fixture'),cfg={dispatch:{controlPort:12345}};
  let calls=0;
  t.mock.method(http,'request',({headers},respond)=>{
    calls++;
    const input=headers['x-yuan-nonce']+'/'+headers['x-yuan-action'];
    const proof=headers['x-yuan-binding-proof'];
    assert.equal(headers['x-yuan-action'],'claim');
    assert.equal(headers['x-yuan-binding'],on.binding);
    assert(verified(token,input+'\n'+on.binding,proof));
    assert(!verified(token,input+'\n'+hash('other'),proof));
    const req=new EventEmitter();
    req.setTimeout=()=>{};
    req.end=()=>{
      const payload='null';
      const reply=Readable.from([JSON.stringify({payload,proof:sign(token,input+'\n'+payload)})]);
      reply.statusCode=200;
      respond(reply);
    };
    return req;
  });
  assert.equal(await pollOnce(cfg,token,opts.app,assert.fail,current),false);
  assert.equal(calls,1);
  apply('disable');
  assert.equal(await pollOnce(cfg,token,opts.app,assert.fail,current),false);
  assert.equal(calls,1);
});
