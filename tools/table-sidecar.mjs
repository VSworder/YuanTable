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
import path from 'node:path';
import { applySidecar, inspectSidecar } from '../src/core/sidecar-setup.mjs';

const release=path.resolve(import.meta.dirname,'..','artifacts','bin','YuanTable','release');

export function configure(action,{base=release,migrate=false,...paths}={}) {
  const opts={...paths,base};
  const info=inspectSidecar(opts);
  if(action==='status') return info;
  if(info.problem) throw new Error(info.problem);
  if(action==='enable' && info.installed && info.installedBase!==info.base && !migrate)
    throw new Error('已由另一个圆桌目录安装。请先检查 status，确认迁移后使用 enable --migrate。');
  return applySidecar(action,opts,info.revision);
}

if(import.meta.main) {
  try {
    const [action='status',...args]=process.argv.slice(2);
    if(args.length && !(action==='enable' && args.length===1 && args[0]==='--migrate'))
      throw new Error('用法　status | enable [--migrate] | disable | uninstall');
    const result=configure(action,{migrate:args.length===1});
    console.log(JSON.stringify(result));
    if(result.problem) process.exitCode=1;
  } catch(e) { console.error('Sidecar 配置失败',e.message); process.exitCode=1; }
}
