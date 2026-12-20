import { isAbsolute } from 'node:path';
import { Core, CommandError } from './core.mjs';

const dir = process.argv[2];
if (!dir || !isAbsolute(dir)) throw new Error('请指定独立数据目录的绝对路径');
const version = 1;
const maxFrame = 32 * 1024;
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
    if (cmd.v !== version) throw new CommandError('VERSION', '接口版本不兼容');
    if (!ready && cmd.op !== 'hello') throw new CommandError('HANDSHAKE', '请先握手');
    const data = core.command(cmd);
    ready = true;
    send({ type: 'reply', id, ok: true, data });
  } catch (err) {
    if (!(err instanceof CommandError)) throw err; // A broken journal must stop dispatch.
    send({ type: 'reply', id, ok: false, code: err.code, error: err.message });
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
    if (!discarding && buffer.length + part.length > maxFrame) {
      discarding = true;
      buffer = Buffer.alloc(0);
      send({ type: 'reply', id: null, ok: false, code: 'TOO_LARGE', error: '命令超过 32 KiB' });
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
