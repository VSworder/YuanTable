// Adapted from YuanRelay (ProjectYuan).
/*
MIT License

Copyright (c) 2026 ProjectYuan contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
// Local launcher helper. No HTTP API for installing or granting desktop access.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
const components = ['agy-sidecar.mjs','agy-desktop.mjs','index.mjs'];
const name = 'yuantable-desktop';
const sha = s => createHash('sha256').update(s).digest('hex');
const json = v => JSON.stringify(v, null, 2) + '\n';
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const messages = {
  invalid: '仅支持启用、停用或卸载圆桌 Sidecar。',
  path: '请核对本机配置目录、圆桌目录与 Antigravity 可执行文件的绝对路径。',
  conflict: '同名目录、接入文件或归属记录无法核实，已拒绝接管。',
  'missing-config': '未找到 Antigravity 配置，请先启动桌面 App 并核对配置目录。',
  'invalid-config': '无法安全读取 Antigravity 配置，请先检查 config.json。',
  'invalid-sidecars': '配置中的 sidecars 格式异常。',
  'missing-app': '未找到完整的圆桌构建或 Antigravity 接入程序，请核对路径。',
  'not-installed': '没有可操作的圆桌 Sidecar。',
  changed: '接入配置、路径或构建已变化，请刷新并重新确认。',
  rollback: '操作失败且未能完整回滚，请检查备份及当前配置。',
  verify: '接入状态核验失败，请刷新检查配置。',
  backup: '未能核实配置备份，未应用更改。',
  io: '无法读写接入文件，请检查路径、占用与权限。'
};
const failure = code => Object.assign(new Error(messages[code]+' ('+code+')'),{ setup:code });
function fail(code) { throw failure(code); }
const exists = p => fs.lstatSync(p, { throwIfNoEntry: false });
const read = p => {
  const st = exists(p);
  if (!st) return null;
  if (!st.isFile() || st.nlink!==1 || st.isSymbolicLink()) fail('conflict');
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(fs.readFileSync(p));
};
function parse(raw, code) {
  if (raw == null) return {};
  try {
    const obj = JSON.parse(raw.replace(/^\uFEFF/, ''), (k, v) => {
      if (typeof v === 'number' && (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v)))) fail(code);
      return v;
    });
    if (object(obj)) return obj;
  } catch { /* Never print config fragments, even on a parse error. */ }
  fail(code);
}

// Compare the exact previous contents again immediately before each change.
function replace(file, before, after) {
  if (read(file) !== before) fail('changed');
  if (after == null) return fs.unlinkSync(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (before == null) return fs.writeFileSync(file, after, { flag:'wx', mode:0o600, flush:true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, after, { flag:'wx', mode:0o600, flush:true });
    if (read(file) !== before) fail('changed');
    fs.renameSync(tmp, file);
  } finally { if (exists(tmp)) fs.unlinkSync(tmp); }
}

function commit(changes,info) {
  const ops=changes.filter(([,a,b])=>a!==b);
  if(!ops.length) return;
  const dir=path.join(info.backupDir,new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID());
  fs.mkdirSync(dir,{recursive:true});
  let backup;
  for(const [file,before,after] of changes) {
    if(read(file)!==before) fail('changed');
    if(before==null || (before===after && file!==info.configFile)) continue;
    const copy=path.join(dir,sha(file).slice(0,10)+'-'+path.basename(file));
    fs.writeFileSync(copy,before,{flag:'wx',mode:0o600,flush:true});
    if(read(copy)!==before) fail('backup');
    if(file===info.configFile) backup=copy;
  }
  const done=[];
  try {
    for(const op of ops) { replace(...op); done.push(op); }
    for(const [file,,after] of changes) if(read(file)!==after) fail('verify');
  } catch(err) {
    let incomplete=false;
    for(const [file,before,after] of done.reverse()) {
      try { replace(file,after,before); } catch { incomplete=true; }
    }
    if(!info.installed && exists(info.componentDir)) {
      try { fs.rmdirSync(info.componentDir); } catch { incomplete=true; }
    }
    if(incomplete) fail('rollback');
    throw err;
  }
  return backup;
}

const absolute=p=>typeof p==='string' && path.isAbsolute(p) && !p.includes('\0');
const defaultApp=()=>process.env.LOCALAPPDATA ?
  path.join(process.env.LOCALAPPDATA,'Programs','antigravity','resources','bin','language_server.exe'):'';
function paths({folder=path.join(os.homedir(),'.gemini','config'),base=path.dirname(import.meta.dirname),
  app=defaultApp()}={}) {
  if(![folder,base].every(absolute) || (app!=='' && !absolute(app))) fail('path');
  folder=path.normalize(folder);
  return {folder,base:path.normalize(base),app:app && path.normalize(app),configFile:path.join(folder,'config.json'),
    componentDir:path.join(folder,'sidecars',name),backupDir:path.join(folder,'yuantable-backups')};
}

function stamp(file) {
  if(!file) return null;
  const s=fs.statSync(file,{bigint:true,throwIfNoEntry:false});
  if(!s?.isFile()) return null;
  return [fs.realpathSync.native(file),s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].map(String);
}
const descriptor=base=>path.join(base,'simulation-data','table-sidecar.json');

function snapshot(opts,info) {
  Object.assign(info,paths(opts));
  const {app,base,configFile,componentDir,backupDir}=info;
  const before=read(configFile);
  if(!before) fail('missing-config');
  const config=parse(before,'invalid-config');
  if('sidecars' in config && !object(config.sidecars)) fail('invalid-sidecars');
  config.sidecars??={};
  const existing=config.sidecars[name];
  for(const dir of [path.dirname(componentDir),componentDir,backupDir]) {
    const st=exists(dir);
    if(st && (!st.isDirectory() || st.isSymbolicLink())) fail('conflict');
  }
  const ownedFile=path.join(componentDir,'yuantable-install.json');
  const manifest=path.join(componentDir,'sidecar.json');
  const script=path.join(componentDir,components[0]);
  const old=read(ownedFile),previous=read(manifest);
  const files=components.map(f=>{
    const file=path.join(componentDir,f);
    return {name:f,file,installed:read(file),source:read(path.join(base,'core','relay',f))};
  });
  if(old===null) {
    if(existing!==undefined || exists(componentDir)) fail('conflict');
  } else {
    const owner=parse(old,'conflict'), prior=parse(previous,'conflict');
    if(owner.v!==1 || !absolute(owner.base) || !previous || sha(previous)!==owner.hash ||
        !object(owner.files) || Object.keys(owner.files).length!==files.length ||
        files.some(f=>!f.installed || owner.files[f.name]!==sha(f.installed)) ||
        (existing!==undefined && !object(existing)) ||
        !absolute(prior.command) || prior.display_name!=='YuanTable' || !Array.isArray(prior.args) ||
        ![2,3].includes(prior.args.length) || prior.args[0]!==script ||
        prior.args[1]!==descriptor(owner.base) || (prior.args.length===3 && !absolute(prior.args[2]))) fail('conflict');
    info.installed=true;
    info.installedBase=owner.base;
    info.legacy=prior.args.length===2;
    info.installedApp=info.legacy?defaultApp():prior.args[2];
    info.binding=sha(old);
    info.enabled=existing?.enabled===true;
  }
  const definition=json({command:process.execPath,args:[script,descriptor(base),app],display_name:'YuanTable',
    description:'Resume a desktop session explicitly selected for a local discussion.',restart_policy:'always'});
  const hashes=Object.fromEntries(files.map(f=>[f.name,f.source?sha(f.source):null]));
  const ownership=json({v:1,base,files:hashes,hash:sha(definition)});
  const binaries=[app,path.join(base,'YuanTable.exe'),process.execPath].map(stamp);
  info.available=binaries.every(Boolean) && files.every(f=>!!f.source);
  info.matched=info.installed && info.available && previous===definition && files.every(f=>f.installed===f.source);
  // The revision is a comparison token. No configuration contents or credentials leave this module.
  info.revision=sha(json([configFile,base,binaries,before,old,previous,definition,ownership]));
  return {before,config,existing,files,manifest,previous,definition,ownedFile,old,ownership};
}

const empty=()=>({installed:false,enabled:false,available:false,matched:false,revision:'',
  folder:'',configFile:'',componentDir:'',backupDir:'',installedApp:'',binding:'',legacy:false});

export function inspectSidecar(opts) {
  const info=empty();
  try { snapshot(opts,info); }
  catch(e) { info.problem=(e.setup?e:failure('io')).message; }
  return info;
}

export function applySidecar(action,opts,expectedRevision) {
  if(!['enable','disable','uninstall'].includes(action)) fail('invalid');
  if(!expectedRevision || typeof expectedRevision!=='string') fail('changed');
  try {
    const info=empty();
    const {before,config,existing,files,manifest,previous,definition,ownedFile,old,ownership}=snapshot(opts,info);
    if(info.revision!==expectedRevision) fail('changed');
    const enable=action==='enable',remove=action==='uninstall';
    if(enable && !info.available) fail('missing-app');
    if(!enable && !info.installed) fail('not-installed');
    const ops=[];
    if(enable) {
      for(const f of files) ops.push([f.file,f.installed,f.source]);
      ops.push([manifest,previous,definition],[ownedFile,old,ownership]);
    }
    let after=before;
    if(remove) {
      if(existing!==undefined) {
        delete config.sidecars[name];
        after=json(config);
      }
    } else if(enable!==info.enabled) {
      config.sidecars[name]={...existing,enabled:enable};
      after=json(config);
    }
    ops.push([info.configFile,before,after]);
    if(remove) {
      // Stop advertising the component first. Never recursively delete its directory.
      ops.push([ownedFile,old,null],[manifest,previous,null]);
      for(const f of files) ops.push([f.file,f.installed,null]);
    }
    const backup=commit(ops,info);
    if(remove && fs.readdirSync(info.componentDir).length===0) fs.rmdirSync(info.componentDir);
    const result=inspectSidecar(opts);
    if(result.installed===remove || result.enabled!==enable || (enable && !result.matched)) fail('verify');
    if(remove && result.problem && exists(info.componentDir))
      result.problem='圆桌 Sidecar 已卸载。原目录还有其他文件，已保留，重新安装前请先核对。';
    if(backup) result.backup=backup;
    return result;
  } catch(e) { throw e.setup?e:failure('io'); }
}
