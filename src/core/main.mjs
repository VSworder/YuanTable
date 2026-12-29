import { isAbsolute } from 'node:path';
import { Core, CommandError } from './core.mjs';

const dir = process.argv[2];
if (!dir || !isAbsolute(dir)) throw new Error('请指定独立数据目录的绝对路径');
const version = 1;
const maxFrame = 32 * 1024;
// Only the local plan editor carries all 40 steps at once. Both desktop and
// wire clients put op first (or after v). Recheck the decoded op as well.
const maxPlanFrame = 1024 * 1024;
const planOps = new Set(['round.coop.save','round.coop.merge','round.coop.preview']);
function planHeader(buffer,part) {
  const header = buffer.length >= 128 ? buffer.subarray(0,128) :
    Buffer.concat([buffer,part.subarray(0,128-buffer.length)]);
  const op = /^\s*\{\s*(?:"v"\s*:\s*1\s*,\s*)?"op"\s*:\s*"([^"]+)"\s*[,}]/.exec(header.toString('utf8'))?.[1];
  return planOps.has(op);
}
let ready = false;
let pending = null;
function send(packet) {
  if (!process.stdout.write(JSON.stringify(packet) + '\n')) process.stdin.pause();
}
process.stdout.on('drain', () => process.stdin.resume());
const core = new Core(dir, event => {
  if (!ready) return; // Recovery is included in the first snapshot.
  const packet = { type: 'event', event };
  if (pending) pending.push(packet);
  else send(packet);
});

function failure(id,err) {
  if (!(err instanceof CommandError)) throw err; // A broken journal must stop dispatch.
  send({ type: 'reply', id, ok: false, code: err.code, error: err.message });
}
function handle(bytes) {
  let id = null;
  pending = [];
  try {
    let cmd;
    try { cmd = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { throw new CommandError('BAD_JSON', '命令必须是 UTF-8 JSON'); }
    if (typeof cmd?.id !== 'string' || !cmd.id || cmd.id.length > 100)
      throw new CommandError('INVALID', '缺少有效的命令号');
    id = cmd.id;
    if (bytes.length > maxFrame && !planOps.has(cmd.op))
      throw new CommandError('TOO_LARGE', '命令超过 32 KiB');
    if (cmd.v !== version) throw new CommandError('VERSION', '接口版本不兼容');
    if (!ready && cmd.op !== 'hello') throw new CommandError('HANDSHAKE', '请先握手');
    const data = core.command(cmd);
    // A local hooks/list probe must not stall the hook pipe or other desks.
    // Release the synchronous event buffer immediately, reply by command id.
    if (data instanceof Promise) {
      data.then(value=>send({ type:'reply',id,ok:true,data:value }),err=>failure(id,err));
      return;
    }
    ready = true;
    send({ type: 'reply', id, ok: true, data });
  } catch (err) {
    failure(id,err);
  } finally {
    for (const item of pending) send(item);
    pending = null;
  }
}

// Keep partial UTF-8 sequences intact. Discard an oversized frame up to its LF.
let buffer = Buffer.alloc(0);
let discarding = false;
process.stdin.on('data', chunk => {
  let from = 0;
  while (from < chunk.length) {
    const end = chunk.indexOf(10, from);
    const part = chunk.subarray(from, end < 0 ? chunk.length : end);
    const length = buffer.length + part.length;
    if (!discarding && length > maxFrame && (length > maxPlanFrame || !planHeader(buffer,part))) {
      discarding = true;
      const message = planHeader(buffer,part) ? '协作计划超过 1 MiB' : '命令超过 32 KiB';
      buffer = Buffer.alloc(0);
      send({ type: 'reply', id: null, ok: false, code: 'TOO_LARGE', error: message });
    }
    if (!discarding) buffer = Buffer.concat([buffer, part]);
    if (end < 0) return;
    if (!discarding) handle(buffer);
    buffer = Buffer.alloc(0);
    discarding = false;
    from = end + 1;
  }
});
process.stdin.on('end', () => core.close());
