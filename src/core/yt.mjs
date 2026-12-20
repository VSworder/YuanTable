// Standalone entry point for the native agent. No direct database, Git or
// configuration access. A task grant dies with its desktop pipe registration.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';

export async function editCommand(argv,dir=path.resolve(import.meta.dirname,'../simulation-data')) {
  const [flag,cli,op,...files]=argv;
  if(flag!=='--task' || !/^[a-f0-9]{64}$/.test(cli) ||
    !['edit','locks','commit','checkpoint','release','status','inspect','announce','request','submit','resolve'].includes(op))
    throw Error('请使用本轮圆桌提供的编辑与工作公示命令。');
  const file=path.join(dir,'active-task-hook.json');
  const info=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!info?.isFile() || info.nlink!==1 || info.size>65536) throw Error('没有活动的协作编辑任务。');
  const {token,until}=JSON.parse(fs.readFileSync(file,'utf8'));
  if(!/^[a-f0-9]{64}$/.test(token) || !(until>Date.now())) throw Error('编辑登记已失效。');
  const line=JSON.stringify({cli,op,files})+'\n';
  if(Buffer.byteLength(line)>32768) throw Error('文件清单过长，请分组。');
  const reply=await new Promise((resolve,reject)=>{
    let answer='';
    const socket=net.createConnection('\\\\.\\pipe\\YuanTable-'+token);
    socket.setEncoding('utf8');
    socket.on('connect',()=>socket.write(line));
    socket.on('data',chunk=>{
      answer+=chunk;
      if(answer.length>256*1024) socket.destroy(Error('响应过长'));
    });
    socket.once('end',()=>resolve(answer));
    socket.once('error',reject);
    socket.setTimeout(30000,()=>socket.destroy(Error('等待圆桌超时')));
  });
  if(!reply) throw Error('圆桌已断开，结果未确认，请回工作台核对。');
  const result=JSON.parse(reply);
  if(!result.ok) throw Error(result.error || '核对未通过。');
  return result;
}

if(import.meta.main) {
  editCommand(process.argv.slice(2)).then(data=>console.log(JSON.stringify(data))).catch(e=>{
    console.error('协作编辑失败　'+e.message);
    process.exitCode=1;
  });
}
