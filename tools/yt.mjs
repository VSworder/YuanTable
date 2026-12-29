#!/usr/bin/env node
// On-demand proposals and task-bound edit requests. No database access.
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { helpStatus, proposeHelp } from '../src/core/round-help.mjs';
import { editCommand } from '../src/core/yt.mjs';

const usage=`YuanTable · 会外求助
node tools/yt.mjs ask --to "目标提示" --text "问题"
node tools/yt.mjs ask --to "目标提示" --stdin
node tools/yt.mjs meet --to "希望谁参加" --text "短会议题"
node tools/yt.mjs status H-编号

可选 --dir 数据目录，默认值为工程 Release 下的 simulation-data。
问题最多 3000 字，--stdin 从标准输入读取 UTF-8 正文。
草案在本机保存，24 小时内由用户打开目标桌的“会外求助”选择接收人并确认。
ask 只咨询一次。meet 提议另开短会，用户指定成员及收件席后才可发送。
目标文字不绑定身份。状态查询不提供原会话信息或答复正文。

原窗口发短讯请用「通讯录 → 通讯录短讯」显示的完整命令。双方须有正式身份牌，无需同桌。
在已绑定的原会话里用 --consult list 查名单，再用 --consult 联系人码 "单行问题" 等一次答复。
每轮最多一人一次。只传本次问题，不转发私聊记录。失败后回工作台核对，不重投。

单次任务明确允许短会时，按派发指令使用 --task 前缀。
meet "2,3" "问题" 只邀请批准范围内的席位。result 取回本任务的短会答复，result wait 可等候通知。

协作编辑仅使用本轮派发指令中的 --task 参数。
edit 文件... 申请编辑权，locks 查看占用，commit 文件... 按文件申请 Git 提交权，
Agent 自行提交后用 checkpoint 文件... 只交还 Git 提交权并继续编辑，
最终用 release 文件... 或 release --all 核对并交接。路径相对本轮目标仓库。
status 查看同仓公示，inspect 文件 查看版本和占用，announce "工作" "预计产出" 更新声明。
request 对方任务序号 "需要什么" 登记依赖，submit 依赖号 文件 "说明" 提交阶段成果，
resolve 依赖号 结束自己发起的等待。消息不能授权，不会自动唤醒或复制文件。`;

async function readInput() {
  const chunks=[];
  let bytes=0;
  for await(const chunk of process.stdin) {
    bytes+=chunk.length;
    if(bytes>16384) throw Error('输入过长，请缩短问题。');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
}

async function run(argv) {
  if(!argv.length || argv[0]==='--help') return console.log(usage);
  if(argv[0]==='--task') {
    const dir=fileURLToPath(new URL('../artifacts/bin/YuanTable/release/simulation-data/',import.meta.url));
    return console.log(JSON.stringify(await editCommand(argv,dir)));
  }
  const op=argv.shift(),opts=new Map(),proposal=op==='ask' || op==='meet';
  let id;
  while(argv.length) {
    let arg=argv.shift();
    if(arg==='--data-dir') arg='--dir';
    if(op==='status' && !arg.startsWith('--') && !id) { id=arg;continue; }
    if(opts.has(arg) || !(arg==='--dir' || (proposal && ['--to','--text','--stdin'].includes(arg))))
      throw Error('不支持的参数或参数重复。\n'+usage);
    if(arg==='--stdin') { opts.set(arg,true);continue; }
    const value=argv.shift();
    if(!value || value.startsWith('--')) throw Error('请填写 '+arg+' 的值。');
    opts.set(arg,value);
  }
  const dir=opts.has('--dir')?resolve(opts.get('--dir')):
    fileURLToPath(new URL('../artifacts/bin/YuanTable/release/simulation-data/',import.meta.url));
  if(proposal && opts.has('--to') && opts.has('--text')!==opts.has('--stdin')) {
    const result=proposeHelp(dir,opts.get('--to'),opts.get('--text')??await readInput(),op==='meet');
    console.log(JSON.stringify({...result,note:'已提交草案，未发送。请在目标桌打开“会外求助”预览并确认。'}));
  } else if(op==='status' && id) {
    const result=helpStatus(dir,id);
    const labels={pending:'待用户确认',rejected:'已拒绝',expired:'已过期',reserved:'已占用，等待核对',
      uncertain:'回执待核对，请勿重发',answered:'已收录答复，请在原桌查看',dismissed:'已结束，未确认答复'};
    console.log(JSON.stringify({...result,note:labels[result.status]}));
  } else throw Error(usage);
}

run(process.argv.slice(2)).catch(err=>{
  console.error((process.argv[2]==='--task'?'协作编辑失败　':'会外求助失败　')+err.message);
  process.exitCode=1;
});
