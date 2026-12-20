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
// Launch only as an Antigravity App Sidecar. No shell or .bat for user content.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { allowedDesktop, checkText, snapshot, sign, verified } from './agy-desktop.mjs';
import { desktopWorkspace } from './index.mjs';

function exchange(port, token, action, binding) {
  const nonce = Date.now() + '-' + randomUUID();
  const input = nonce + '/' + action;
  const headers = { 'x-yuan-nonce': nonce, 'x-yuan-action': action, 'x-yuan-proof': sign(token,input) };
  if (binding) {
    headers['x-yuan-binding']=binding;
    headers['x-yuan-binding-proof']=sign(token,input+'\n'+binding);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/agy-desktop', method: 'POST', agent: false,
      headers,
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', chunk => {
        raw += chunk;
        if (raw.length > 200000) req.destroy(new Error('oversized response'));
      });
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw new Error('relay unavailable');
          const { payload, proof } = JSON.parse(raw);
          if (!verified(token, input + '\n' + payload, proof)) throw new Error('invalid proof');
          resolve(JSON.parse(payload));
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(3500, () => req.destroy(new Error('relay timeout')));
    req.end();
  });
}

export async function pollOnce(cfg, token, exe, invoke = promisify(execFile), current = ()=>true) {
  if (!current()) return false;
  const port = cfg.dispatch.controlPort;
  const task = await exchange(port, token, 'claim', current.binding);
  if (!task) return false;
  const { peerId, item, text, requestId, expires, size, step } = task;
  let state = 'rejected';
  try {
    checkText(text);
    if (!allowedDesktop(cfg.agy, peerId, item)) throw new Error('grant');
    const dir = await desktopWorkspace(cfg.agy, item.id);
    if (!dir || path.relative(dir, item.cwd)) throw new Error('workspace');
    const base = snapshot(cfg.agy, item.id);
    if (base.size !== size || base.step !== step || Date.now() >= expires) throw new Error('stale');
    if (!path.isAbsolute(exe) || !fs.statSync(exe).isFile() || !current()) throw new Error('agentapi unavailable');
    state = 'unknown';
    const { stdout } = await invoke(exe, ['agentapi', 'send-message', '--as-user', item.id, text],
      { shell: false, windowsHide: true, timeout: 15000, maxBuffer: 256 * 1024 });
    const receipt = JSON.parse(stdout)?.response?.sendMessage;
    if (receipt?.recipientId !== item.id) throw new Error('unexpected agentapi receipt');
    state = 'sent';
  } catch {
    // execFile errors include argv (private user text). Never log them.
    console.warn('[YuanTable] desktop delivery ' + state);
  }
  await exchange(port, token, state + '/' + requestId, current.binding);
  return true;
}


// Keep this check self-contained. The App loads only the three installed files.
// Never switch a live process to a different package or executable.
export function bindingCheck(script,descriptor,exe) {
  const dir=path.dirname(script);
  const config=path.resolve(dir,'..','..','config.json');
  const hash=data=>createHash('sha256').update(data).digest('hex');
  const read=file=>fs.readFileSync(path.join(dir,file),'utf8');
  let loaded;
  function current() {
    try {
      const raw=read('yuantable-install.json');
      if(loaded!==undefined && raw!==loaded) return false;
      const owner=JSON.parse(raw),manifest=read('sidecar.json');
      const {command,args}=JSON.parse(manifest);
      if(owner.v!==1 || owner.hash!==hash(manifest) || command!==process.execPath ||
         !Array.isArray(args) || ![2,3].includes(args.length) || args[0]!==script ||
         args[1]!==descriptor || descriptor!==path.join(owner.base,'simulation-data','table-sidecar.json') ||
         (args.length===3 && args[2]!==exe)) return false;
      for(const f of ['agy-sidecar.mjs','agy-desktop.mjs','index.mjs'])
        if(owner.files?.[f]!==hash(read(f))) return false;
      const data=JSON.parse(fs.readFileSync(config,'utf8').replace(/^\uFEFF/,''));
      if(data.sidecars?.['yuantable-desktop']?.enabled!==true) return false;
      loaded=raw;
      current.binding=hash(raw);
      return true;
    } catch { return false; }
  }
  return current;
}

export async function listenForTable(descriptor,app) {
  if (!descriptor || !path.isAbsolute(descriptor) || !process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR)
    throw new Error('请由 Antigravity App 启动圆桌 Sidecar。');
  const exe = app ?? path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');
  if (!path.isAbsolute(exe) || !fs.statSync(exe,{throwIfNoEntry:false})?.isFile()) throw new Error('未找到官方 agentapi。');
  const current=bindingCheck(process.argv[1],descriptor,exe);
  let offline = false;
  while (current()) {
    try {
      if (fs.existsSync(descriptor)) {
        const { port, token, grant } = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
        if (!Number.isInteger(port) || port<1 || port>65535 || typeof token!=='string' ||
            !/^[a-f0-9]{64}$/.test(token)) throw new Error('invalid descriptor');
        const cfg = { dispatch: { controlPort: port }, agy: { enabled: true,
          desktopRelay: { enabled: true, grants: grant ? [grant] : [] } } };
        await pollOnce(cfg, token, exe, undefined, current);
        if (offline) console.info('[YuanTable] connected');
        offline = false;
      }
    } catch {
      if (!offline) console.warn('[YuanTable] local connection unavailable');
      offline = true;
    }
    await sleep(1000);
  }
  console.warn('[YuanTable] Sidecar 已停用或安装绑定失效，已停止接入。');
}
// Node resolves module URLs through Windows junctions but preserves argv[1] as launched.
if (import.meta.main)
  await listenForTable(process.argv[2],process.argv[3]);
