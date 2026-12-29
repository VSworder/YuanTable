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
// Antigravity App only. The CLI and the branch handoff never enter this path.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isIPv4 } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID, createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { desktopWorkspace } from './index.mjs';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const fail = message => { throw new Error(message); };
const normalize = s => s.replace(/\r\n/g, '\n');
const sameDir = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  path.isAbsolute(a) && path.isAbsolute(b) && path.relative(a, b) === '';

export function allowedDesktop(cfg, peerId, item) {
  const opt = cfg?.desktopRelay;
  return cfg?.enabled === true && cfg.includeDesktop !== false && opt?.enabled === true &&
    typeof peerId === 'string' && /^table-[0-9a-f]{64}$/.test(peerId) && item?.harness === 'agy' && item.source === 'desktop' &&
    typeof item.id === 'string' && uuid.test(item.id) && Array.isArray(opt.grants) &&
    opt.grants.some(g => g?.peer === peerId && g.sessionId === item.id && sameDir(g.workspace, item.cwd));
}

export function checkText(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 12000 ||
      /\0|^--|<\/?USER_REQUEST>/i.test(text)) fail('桌面原会话只接受普通文本，最多 12000 字符。');
}

// Pin the previous final row. Never read a different session or return a historical tail.
function readRange(file, start, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    if (fs.readSync(fd, buf, 0, length, start) !== length) fail('桌面记录正在变化。');
    return buf;
  } finally { fs.closeSync(fd); }
}

function plainReply(row) {
  return row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' && row.status === 'DONE' &&
    typeof row.content === 'string' && row.content.trim() && !row.tool_call &&
    (row.tool_calls == null || (Array.isArray(row.tool_calls) && !row.tool_calls.length));
}

const checkpointFields = new Set(['step_index','source','type','status','created_at','content',
  'input_tokens','cache_read_tokens','output_tokens','truncated_fields']);
function checkpoint(row) {
  return row?.type === 'CHECKPOINT' && row.source === 'SYSTEM' && row.status === 'DONE' &&
    Number.isSafeInteger(row.step_index) && row.step_index >= 0 &&
    typeof row.created_at === 'string' && Number.isFinite(Date.parse(row.created_at)) &&
    typeof row.content === 'string' && !!row.content.trim() &&
    (row.truncated_fields === undefined || (Array.isArray(row.truncated_fields) &&
      row.truncated_fields.every(key => key === 'content'))) &&
    Object.keys(row).every(key => checkpointFields.has(key));
}

function compactCommand(row) {
  return row?.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && row.status === 'DONE' &&
    Object.keys(row).every(key => noticeFields.has(key)) && typeof row.content === 'string' &&
    /^<USER_REQUEST>\n\/compact[ \t]*\n<\/USER_REQUEST>$/.test(normalize(row.content).split('\n<ADDITIONAL_METADATA>')[0]);
}

// Brief arguments are JSON literals. Only compare the observed, scalar
// arguments of existing calls. These values are never executed or forwarded.
function sameCall(call, full) {
  if (!call?.args || !full?.args || call.name !== full.name ||
      Object.keys(call).length !== 2 || Object.keys(full).length !== 2 ||
      Array.isArray(call.args) || Array.isArray(full.args)) return false;
  const keys = Object.keys(call.args);
  if (keys.length !== Object.keys(full.args).length) return false;
  return keys.every(k => {
    if (typeof call.args[k] !== 'string' || !Object.hasOwn(full.args,k)) return false;
    try { return JSON.parse(call.args[k]) === full.args[k]; } catch { return false; }
  });
}

const commandKeys = new Set(['CommandLine','WaitMsBeforeAsync','BypassSandbox','toolSummary']);
function commandBoundary(args, result, session) {
  const cmd = args.CommandLine;
  if (typeof cmd !== 'string' || !cmd.trim() || /[\r\n\0]/.test(cmd) ||
      !Object.keys(args).every(k => commandKeys.has(k)) ||
      ('BypassSandbox' in args && typeof args.BypassSandbox !== 'boolean') ||
      ('toolSummary' in args && typeof args.toolSummary !== 'string') ||
      ('WaitMsBeforeAsync' in args && (!Number.isSafeInteger(args.WaitMsBeforeAsync) || args.WaitMsBeforeAsync < 0)) ||
      shortened(result)) return false;
  const body = normalize(result.content);
  // The native launcher reports a failed start as DONE. It settles the
  // invocation, not the user's task. A running command still needs its notice.
  if (result.status === 'DONE')
    return /^Created At: \S+\nCompleted At: \S+\nCommand failed to run: exebox: [^\n]+\n\nNo output from the command\.\n?$/.test(body);
  return !!startedTask(result,session) && /^Created At: \S+\n/.test(body) &&
    body.split('\n',3)[2] === 'Task Description: ' + cmd;
}

// Check one complete batch immediately before this checkpoint in BOTH logs.
// An incomplete batch, approval, unrecognised tool or extra result cannot
// become a boundary. Permit at most one trailing command alongside reads.
function verifiedBatch(brief, full, end, session) {
  let start = end - 1;
  while (start > 0 && brief[start].type === 'GENERIC') start--;
  const n = end - start - 1;
  for (const rows of [brief,full]) {
    const plan = rows[start];
    if (plan?.source !== 'MODEL' || plan.type !== 'PLANNER_RESPONSE' || plan.status !== 'DONE' ||
        plan.tool_call != null || plan.error != null || plan.error_code != null ||
        !Array.isArray(plan.tool_calls) || plan.tool_calls.length !== n || !n) return false;
    for (let j = 0; j < n; j++) {
      const result = rows[start + j + 1];
      if (result?.type !== 'GENERIC' || result.source !== 'MODEL' ||
          result.step_index !== plan.step_index + j + 1 || typeof result.content !== 'string' ||
          !Object.keys(result).every(k => noticeFields.has(k) || k === 'truncated_fields') ||
          (result.truncated_fields !== undefined && (!Array.isArray(result.truncated_fields) ||
            result.truncated_fields.some(k => k !== 'content')))) return false;
    }
  }
  return full[start].tool_calls.every((call,j) => {
    if (!sameCall(brief[start].tool_calls[j],call)) return false;
    const result = full[start+j+1], short = brief[start+j+1];
    if (call.name === 'read_file')
      return Object.keys(call.args).length === 1 && typeof call.args.Path === 'string' && path.isAbsolute(call.args.Path) &&
        [short,result].every(r => r.status === 'DONE' &&
          /^Created At: \S+\nCompleted At: \S+\nShowing lines \d+-\d+ of \d+\n/.test(normalize(r.content)));
    return call.name === 'run_command' && j === n-1 && !shortened(short) &&
      commandBoundary(call.args,result,session);
  });
}

// Only the observed stand-alone command ends a turn. A checkpoint inside a
// normal invocation cannot establish idleness, even when marked DONE.
function verifyCompact(file, size, length, tail) {
  if (tail.length < 3 || length - size > 2 * 1024 * 1024) fail('桌面压缩前后的记录不足，无法确认。');
  const rows = tail.slice(-3).map(line => JSON.parse(line));
  const suffix = readRange(file, size, length - size);
  if (suffix.length && suffix.at(-1) !== 10) fail('桌面记录尚未写完。');
  const following = suffix.toString('utf8').split('\n').length - 1;
  const full = fullTail(file, following + 3);
  const [before, command, end] = rows;
  if (!plainReply(before) || !compactCommand(command) || !compactCommand(full[1]) ||
      !checkpoint(end) || end.step_index < 2 || rows.some((r,i) =>
        r.step_index !== end.step_index - 2 + i || !sameRecord(r,full[i])))
    fail('未能核实独立的 /compact 命令和完成记录，请先检查桌面会话。');
}

function transcriptPath(cfg, id) {
  if (!uuid.test(id)) fail('桌面会话 ID 无效。');
  const root = cfg.desktopBrainDir || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  return path.join(root, id, '.system_generated', 'logs', 'transcript.jsonl');
}

export function snapshot(cfg, id, {allowBusy = false, through} = {}) {
  const file = transcriptPath(cfg, id);
  const { size: length, ino, birthtimeMs } = fs.statSync(file);
  // Re-read a previous boundary only to validate an already delivered turn.
  const size = through ?? length;
  if (!Number.isSafeInteger(size) || size <= 0 || size > length) fail('桌面记录的原始位置已失效。');
  const bytes = Math.min(size, 256 * 1024);
  const data = readRange(file, size - bytes, bytes);
  if (data.at(-1) !== 10) fail('桌面记录尚未写完。');
  const start = data.lastIndexOf(10, bytes - 2) + 1;
  if (!start && size > bytes) fail('桌面末条记录过大，无法确认状态。');
  const anchor = data.subarray(start);
  const row = JSON.parse(anchor.toString('utf8'));
  if (allowBusy && Number.isSafeInteger(row.step_index) && (
      row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && row.status === 'DONE' ||
      row.source === 'MODEL' && ['GENERIC', 'PLANNER_RESPONSE'].includes(row.type) &&
      (running.has(row.status) || approval.has(row.status) ||
        row.status === 'DONE' && (row.type === 'GENERIC' || Array.isArray(row.tool_calls) && row.tool_calls.length))))
    return null;
  if ((!plainReply(row) && !checkpoint(row)) || !Number.isSafeInteger(row.step_index)) fail('桌面上轮未确认结束，请先检查工具、审批或正在生成的回复。');
  // A progress message can look like a finished answer while a tool is still running.
  const active = new Set();
  const tail = data.toString('utf8').trimEnd().split('\n');
  if (size > bytes) tail.shift();
  if (row.type === 'CHECKPOINT') {
    // Automatic compaction does not finish the user's turn. Only a verified
    // standalone /compact can become a starting point without a model answer.
    const previous = tail.length >= 2 ? JSON.parse(tail.at(-2)) : null;
    if (allowBusy && previous?.step_index === row.step_index - 1) {
      // A probe can report busy without declaring the batch safe to collect.
      if (previous.type === 'GENERIC' && previous.source === 'MODEL' ||
          previous.status === 'DONE' && (
            previous.type === 'USER_INPUT' && previous.source === 'USER_EXPLICIT' && !compactCommand(previous) ||
            previous.type === 'SYSTEM_MESSAGE' && (hookBody(previous) || systemEvent(previous)?.restart))) return null;
    }
    verifyCompact(file,size,length,tail);
  }
  for (const line of tail) {
    if (!line.includes('RUNNING') && !line.includes('SYSTEM_MESSAGE')) continue;
    const entry = JSON.parse(line);
    const task = startedTask(entry, id);
    if (task) active.add(task);
    const event = systemEvent(entry);
    if (event?.finished) active.delete(event.finished);
    if (event?.restart) active.clear();
  }
  if (active.size && allowBusy) return null;
  if (active.size) fail('上轮后台工具尚未结束。');
  return { file, size, ino, birthtimeMs, anchor, step: row.step_index };
}

// Read only the pinned transcript. Keep arguments, tool output and reasoning
// out of turn replies. A local, opted-in review may inspect a pending command.
const digest = s => createHash('sha256').update(s).digest('hex');

// A later private turn can move the checkpoint out of the snapshot window.
// Keep only a hash and the last inspected boundary, never the summary itself.
const scanned = new Map();
export function participantCheckpoint(file, pin) {
  const {ino,birthtimeMs,size} = fs.statSync(file);
  if (ino !== pin.ino || birthtimeMs !== pin.birthtimeMs || size < pin.size)
    fail('桌面记录已变化，无法核对压缩位置。');
  const last = scanned.get(file);
  const prior = last && last.ino === ino && last.birthtimeMs === birthtimeMs && last.size <= pin.size &&
    (last.size < pin.size || last.anchor === pin.anchor) ? last : null;
  const floor = prior?.size ?? 0;
  let key = prior?.key;
  for (let end = pin.size; end > floor;) {
    const start = Math.max(floor,end - 256 * 1024);
    const buf = readRange(file,start,end - start);
    const offset = start === floor ? 0 : buf.indexOf(10) + 1;
    if (start !== floor && (!offset || offset === buf.length)) fail('桌面记录过大，无法核对压缩位置。');
    const lines = buf.subarray(offset).toString('utf8').split('\n');
    const line = lines.findLast(s => s.includes('"CHECKPOINT"') && checkpoint(JSON.parse(s)));
    if (line) {
      key = digest(line);
      break;
    }
    end = start + offset;
  }
  if (scanned.size >= 32) scanned.delete(scanned.keys().next().value);
  scanned.set(file,{ino,birthtimeMs,size:pin.size,anchor:pin.anchor,key});
  return key;
}

const paths = (cfg, id) => {
  const root = path.join(cfg.dataDir, 'desktop-pending');
  return { root, lock: path.join(root, id + '.json'), history: path.join(root, id + '.receipts') };
};
const owner = (peerId, item) => digest(JSON.stringify([peerId, item.id, path.resolve(item.cwd)]));
const approval = new Set(['AWAITING_APPROVAL', 'PENDING_APPROVAL', 'WAITING_FOR_APPROVAL', 'AWAITING_USER_APPROVAL']);
const running = new Set(['PENDING', 'RUNNING', 'IN_PROGRESS', 'STREAMING', 'GENERATING']);

const shortened = r => Array.isArray(r.truncated_fields) && r.truncated_fields.includes('content');

// The App abbreviates long content in transcript.jsonl. Bind the full tail to
// the same anchor and steps; never search for a similar question elsewhere.
function fullTail(file, count) {
  const full = path.join(path.dirname(file), 'transcript_full.jsonl');
  const st = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!st?.isFile()) fail('缺少同会话的完整记录，无法核对被省略的正文。');
  const limit = Math.min(st.size, 2 * 1024 * 1024);
  for (let n = Math.min(limit, 64 * 1024); n > 0; n = Math.min(limit, n * 2)) {
    const buf = readRange(full, st.size - n, n);
    if (buf.at(-1) !== 10) fail('桌面完整记录尚未写完，请稍后核对回执。');
    const lines = buf.toString('utf8').trimEnd().split('\n');
    if (n < st.size) lines.shift();
    if (lines.length >= count) return lines.slice(-count).map(s => JSON.parse(s));
    if (n === limit) break;
  }
  fail('桌面完整记录未覆盖本轮或超过读取上限。');
}

function sameContent(row, full) {
  if (shortened(full)) return false;
  if (!shortened(row)) return row.content === full.content;
  if (typeof row.content !== 'string' || typeof full.content !== 'string') return false;
  // Summaries can quote earlier truncation markers. Require one unambiguous
  // cut whose UTF-8 byte count and both visible sides match the full text.
  const delta = Buffer.byteLength(full.content) - Buffer.byteLength(row.content);
  let matched = false;
  for (const marker of row.content.matchAll(/\n<truncated ([1-9]\d*) bytes>\n/g)) {
    if (Number(marker[1]) !== delta + marker[0].length) continue;
    const before = row.content.slice(0, marker.index);
    const after = row.content.slice(marker.index + marker[0].length);
    if (!full.content.startsWith(before) || !full.content.endsWith(after)) continue;
    if (matched) return false;
    matched = true;
  }
  return matched;
}

function sameRecord(row, other) {
  return ['step_index','created_at','source','type','status'].every(k => row[k] === other?.[k]) &&
    (!plainReply(row) || plainReply(other)) && (row.type !== 'CHECKPOINT' || (checkpoint(other) &&
      ['input_tokens','cache_read_tokens','output_tokens'].every(k => row[k] === other[k]))) &&
    sameContent(row,other);
}

function restoreContent(base, rows, strict = false) {
  const compact = [JSON.parse(base.anchor.toString('utf8')), ...rows];
  const full = fullTail(base.file, compact.length);
  for (const [i, row] of compact.entries()) {
    const other = full[i];
    if (!sameRecord(row,other) || (strict && (
        !isDeepStrictEqual(row.tool_calls,other.tool_calls) || !isDeepStrictEqual(row.tool_call,other.tool_call) ||
        !isDeepStrictEqual(row.error_code,other.error_code) ||
        (row.type === 'SYSTEM_MESSAGE' && !isDeepStrictEqual(row,other)))))
      fail('桌面完整记录与简版的轮次或正文不符，无法确认。');
    if (row.type === 'CHECKPOINT' && compact[i-1]?.type === 'GENERIC' &&
        !verifiedBatch(compact,full,i,path.basename(path.resolve(base.file,'../../..'))))
      fail('无法核实压缩前的整批工具调用与结果，请核对桌面记录。');
    // Copy only visible text. inspectTurn still verifies the full user-input hash.
    if (i > 0 && shortened(row) && (row.type === 'USER_INPUT' || plainReply(row)))
      row.content = other.content;
  }
  return full.slice(1);
}

function readRows(base) {
  const { file, size, anchor } = base;
  const st = fs.statSync(file);
  const n = st.size - size;
  if (st.ino !== base.ino || st.birthtimeMs !== base.birthtimeMs || n < 0 || n > 2 * 1024 * 1024)
    fail('桌面记录被替换、截断或超出读取上限。');
  const buf = readRange(file, size - anchor.length, n + anchor.length);
  if (!buf.subarray(0, anchor.length).equals(anchor)) fail('桌面历史发生变化。');
  if (!n || buf.at(-1) !== 10) return [];
  const rows = buf.subarray(anchor.length).toString('utf8').trimEnd().split('\n').map(s => JSON.parse(s));
  const start = rows[0]?.step_index;
  if (!Number.isSafeInteger(start) || start < 0 || start > base.step + 1 ||
      rows.some((r, i) => !Number.isSafeInteger(r?.step_index) || r.step_index !== start + i))
    fail('桌面记录序号不连续。');
  return rows;
}

// Only the native tool envelope can raise a notice. Do not infer a command
// outcome from an agent's prose, or turn an advisory check into a new delivery.
function commandIssue(base, rows, full) {
  let plan, issue;
  for (const [i, result] of rows.entries()) {
    if (result.type !== 'GENERIC') { plan = result; continue; }
    if (result.source !== 'MODEL' || result.status !== 'DONE' ||
        plan?.tool_calls?.[result.step_index - plan.step_index - 1]?.name !== 'run_command' ||
        typeof result.content !== 'string' || shortened(result) ||
        !/^Created At: \S+\nCompleted At: \S+\nCommand failed to run: exebox: pinning "[^"\r\n]+": Access is denied\.\.?\n\nNo output from the command\.\n?$/.test(normalize(result.content)))
      continue;
    issue = 'unverified';
    try {
      full ??= restoreContent(base, rows);
    } catch {
      // A short reply was already eligible for collection without the full
      // log. Keep that contract, but explicitly surface the missing evidence.
      return issue;
    }
    if (verifiedBatch(rows,full,i+1,path.basename(path.resolve(base.file,'../../..'))))
      return 'sandboxStartFailed';
  }
  return issue;
}

// The App may leave GENERIC at RUNNING forever and append a separate task notice.
const systemHeader = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. ' +
  'It is provided by the system as important information to pay attention to.\n\n';
const noticeFields = new Set(['step_index','source','type','status','created_at','content']);

// Match only the native envelope and the exact session/step. Never forward its payload.
function systemEvent(row) {
  if (row.source !== 'SYSTEM' || row.type !== 'SYSTEM_MESSAGE' || row.status !== 'DONE') return null;
  const text = normalize(String(row.content || '')).trimEnd();
  const envelope = text.startsWith(systemHeader) ? text.slice(systemHeader.length) : text;
  const match = envelope.match(/(?:^|\n)<SYSTEM_MESSAGE>\n\[Message\] timestamp=(\S+) sender=(\S+) priority=(MESSAGE_PRIORITY_\w+) content=([\s\S]+)\n<\/SYSTEM_MESSAGE>$/);
  if (!match) return null;
  const [, timestamp, sender, priority, body] = match;
  if (sender === 'system' && priority === 'MESSAGE_PRIORITY_LOW' &&
      match.index === 0 && Object.keys(row).every(k => noticeFields.has(k)) &&
      body === '[Notice] All your subagents and background tasks have been stopped due to server restart. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.') {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(timestamp)) return null;
    const time = Date.parse(timestamp);
    return Number.isFinite(time) ? {restart:true, time} : null;
  }
  if (priority === 'MESSAGE_PRIORITY_HIGH' && match.index === 0 && Object.keys(row).every(k => noticeFields.has(k)) &&
      body.startsWith('Task id "' + sender + '" finished with result:\n'))
    return { finished: sender };
  return null;
}

function startedTask(row, id) {
  if (row.source !== 'MODEL' || row.type !== 'GENERIC' || row.status !== 'RUNNING') return null;
  const key = id + '/task-' + row.step_index;
  return normalize(String(row.content || '')).split('\n', 2)[1] ===
    'Tool is running as a background task with task id: ' + key ? key : null;
}

// A native pre-tool denial ends just that call. Its siblings may still be
// running or awaiting approval. Never promote an error to the model's reply.
function deniedTool(row) {
  if (row.type !== 'GENERIC' || row.status !== 'ERROR' || row.tool_calls != null || row.tool_call != null ||
      shortened(row) || typeof row.content !== 'string' || typeof row.error !== 'string' ||
      !/^tool call denied by pre-tool hook: [^\r\n]{1,1024}$/.test(row.error)) return false;
  const lines = normalize(row.content).split('\n');
  return lines.length === 3 && /^Created At: \S+$/.test(lines[0]) && /^Completed At: \S+$/.test(lines[1]) &&
    lines[2] === 'Encountered error in step execution: ' + row.error;
}

// A native rejection is a tool result, not a final agent reply. Accept only
// the exact denial envelope following its one matching command.
function commandDenied(previous, row) {
  if (row.type !== 'GENERIC' || row.status !== 'ERROR' || typeof row.error !== 'string' ||
      shortened(row) || row.tool_call || (row.tool_calls != null && (!Array.isArray(row.tool_calls) || row.tool_calls.length)) ||
      previous?.type !== 'PLANNER_RESPONSE' || previous.tool_call ||
      previous.status !== 'DONE' || previous.tool_calls?.length !== 1) return false;
  const call = previous.tool_calls[0];
  if (call.name !== 'run_command' || typeof call.args?.CommandLine !== 'string') return false;
  let command;
  try { command = JSON.parse(call.args.CommandLine); }
  catch { return false; }
  if (typeof command !== 'string' || !command.trim()) return false;
  const prefix = 'permission check failed for command "' + command + '": user denied permission to run command:\n' +
    command + '\nThe following instruction was provided by the user as an alternative: ';
  return row.error.startsWith(prefix) && !!row.error.slice(prefix.length).trim();
}

// A Windows connection timeout can precede a successful native retry even
// before the first model event. Only recognize the App's own network record.
const connectTimeout = 'A connection attempt failed because the connected party did not properly respond after a period of time, ' +
  'or established connection failed because connected host has failed to respond.';
function nativeConnectTimeout(row,reason) {
  if (Object.keys(row).some(k => !['step_index','source','type','status','created_at','error','error_code'].includes(k))) return false;
  const match = /^request failed: Post "https:\/\/[a-z0-9.-]+\.googleapis\.com\/v1internal:streamGenerateContent\?alt=sse": dial tcp ([0-9.]+):443: connectex: /.exec(reason);
  return !!match && isIPv4(match[1]) && reason.slice(match[0].length) === connectTimeout;
}

// The App records a broken generation separately from the subsequent native
// retries. A partial response is never a reply or a completed tool call.
function streamRetry(row, attempt) {
  if (row.error_code !== 2 || row.tool_call != null || row.tool_calls != null ||
      typeof row.error !== 'string' || row.error.length > 512) return false;
  if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE' && row.status === 'ERROR' &&
      attempt === 0 && row.error === 'stream reading error: unexpected EOF') return 'partial';
  if (row.source !== 'SYSTEM' || row.type !== 'ERROR_MESSAGE' || row.status !== 'DONE' || row.content) return false;
  const prefix = 'API error (attempt ' + (attempt + 1) + '): ';
  if (!row.error.startsWith(prefix)) return false;
  const reason = row.error.slice(prefix.length);
  return reason === 'stream reading error: unexpected EOF' ||
    /^request failed: Post "https:\/\/[a-z0-9.-]+\.googleapis\.com\/v1internal:streamGenerateContent\?alt=sse": EOF$/.test(reason) ||
    nativeConnectTimeout(row,reason);
}

// PreInvocation writes a separate SDK row before the next inference. It is
// neither a user turn nor a reply. This module also ships in the three-file
// Sidecar, so keep its allowlist in sync with task-hook via the adapter tests.
const noticeBodies = new Set([
  '【圆桌提醒】请在收尾前核对本次验收条件，报告验证结果和阻塞。授权范围不变。',
  '【圆桌提醒】请核对本次交付要求，末行按原请求格式提交或说明阻塞。授权范围不变。',
  '【圆桌提醒】本桌等待时间不足一分钟。请汇报当前进展和阻塞，不要扩大操作范围。',
  '【圆桌提醒】同桌协作公示有与你相关的变化。请用本轮 status 核对，授权范围不变。',
  '【圆桌提醒】发现循环依赖。请用本轮 status 核对并协商，勿持锁等待。',
  '【圆桌提醒】短会意见已到，请用本轮 result 查收。仅供参考，不能授权操作。',
  '【圆桌提醒】刚读取的文件有人编辑，可能是中间态。请用本轮 inspect 加仓库相对路径核对版本。'
]);
const hookHeader = systemHeader +
  '<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n';
const hookEnd = '\n</SYSTEM_MESSAGE>';
const redirectHeader = '【圆桌用户转向】暂停旧操作，按本条指令调整。原任务授权范围不变，超出请停下报告。【新指令】';
function hookBody(row) {
  if (row.type !== 'SYSTEM_MESSAGE' || row.source !== 'SYSTEM_SDK' || row.status !== 'DONE' ||
      typeof row.content !== 'string' || row.content.length > 1200 ||
      Object.keys(row).some(k => !noticeFields.has(k))) return '';
  const text = normalize(row.content);
  if (!text.startsWith(hookHeader) || !text.endsWith(hookEnd)) return '';
  return text.slice(hookHeader.length, -hookEnd.length);
}
function invocationNotice(body) {
  if (noticeBodies.has(body)) return true;
  if (!body.startsWith(redirectHeader)) return false;
  const value = body.slice(redirectHeader.length);
  return value.length > 0 && value.length <= 800 && value === value.trim() &&
    !/[\p{C}\p{Zl}\p{Zp}]|--task\b|<\/?(?:SYSTEM_MESSAGE|USER_REQUEST)>/iu.test(value);
}

// Rewind leaves older rows in place but can reuse their step numbers.
// Stay at the pinned byte boundary and verify both tails, including the
// old anchor. The caller must still match the exact outgoing prompt.
export function desktopEvidence(base) {
  const rows = readRows(base);
  const first = rows[0];
  const rewound = first && first.step_index <= base.step;
  if (rewound) {
    const before = JSON.parse(base.anchor.toString('utf8'));
    if (before.step_index !== base.step || (!plainReply(before) && !checkpoint(before)) ||
        !(Date.parse(first.created_at) >= Date.parse(before.created_at)) ||
        first.type !== 'USER_INPUT' || first.source !== 'USER_EXPLICIT' || first.status !== 'DONE')
      fail('桌面序号回退，无法核对本轮起点。');
  }
  // A second restart can occur at position 2 or 3 (after a participant hook).
  const strict = rewound || rows.slice(1,4).filter(r => systemEvent(r)?.restart).length > 1;
  const full = strict || rows.some(r => r.type === 'CHECKPOINT' || (shortened(r) && (r.type === 'USER_INPUT' || plainReply(r))))
    ? restoreContent(base, rows, strict) : undefined;
  return { rows, full };
}

function inspectTurn(base, textHash) {
  const { rows, full } = desktopEvidence(base);
  const [first, ...rest] = rows;
  if (!first) return { empty: true, stage: '等待桌面写入' };
  const content = normalize(String(first.content || '')).split('\n<ADDITIONAL_METADATA>')[0];
  if (first.type !== 'USER_INPUT' || first.source !== 'USER_EXPLICIT' || first.status !== 'DONE' ||
      digest(content) !== textHash) fail('本轮首条记录与圆桌原文不符。');
  let pending = 0, final = null, attempt = 0, partial = false;
  const session = path.basename(path.resolve(base.file, '../../..'));
  const background = new Set();
  // Only a chronological block of native restarts and a single pinned
  // participant notice may precede the turn, in either order.
  let participant = false, restartTime, prefix = 0;
  for (const [i, row] of rest.entries()) {
    const retry = !pending && !final && !background.size && streamRetry(row, attempt);
    if (retry) {
      if (retry === 'partial') {
        if (partial) fail('反重力出现重复的不完整答复，无法核对。');
        partial = true;
      } else {
        if (partial && !row.error.endsWith(': stream reading error: unexpected EOF'))
          fail('无法核对反重力断流记录。');
        partial = false;
        attempt++;
      }
      if (i === rest.length - 1) return {stage:'反重力连接中断，等待原窗口恢复，圆桌不会重发'};
      continue;
    }
    if (partial || (attempt && (row.type !== 'PLANNER_RESPONSE' || row.source !== 'MODEL')))
      fail('反重力断流后的记录无法核对。');
    attempt = 0;
    const event = systemEvent(row);
    if (event?.restart && i === prefix) {
      if (restartTime !== undefined && (!systemEvent(rest[i-1])?.restart || event.time <= restartTime))
        fail('反重力重启通知重复或顺序异常，请核对原窗口。');
      restartTime = event.time;
      prefix++;
      continue;
    }
    const body = hookBody(row);
    if (body && i === prefix && !participant && base.participantHash &&
        body.startsWith('【圆桌参会 · ') && digest(body) === base.participantHash) {
      participant = true;
      prefix++;
      continue;
    }
    // Each later checkpoint needs its own verified batch. A newly started
    // background command stays live across compaction and progress messages.
    if (checkpoint(row) && !pending && !final &&
        (i === prefix || rest[i-1]?.type === 'GENERIC') &&
        (!background.size || (background.size === 1 && background.has(startedTask(rest[i-1],session)))) &&
        !/^<USER_REQUEST>\n\s*\/compact(?:\s|$)/.test(content)) {
      const next = rest[i + 1];
      if (!next) return {stage:background.size ? '反重力已自动压缩，等待后台工具完成' : '反重力已自动压缩，等待本轮答复'};
      if (!(next.source === 'MODEL' && next.type === 'PLANNER_RESPONSE') &&
          !background.has(systemEvent(next)?.finished))
        fail('自动压缩后出现其他输入或未知事件，无法判定回复归属。');
      continue;
    }
    if (!pending && !final && !background.size && rest[i - 1]?.source !== 'SYSTEM_SDK' &&
        !(i === prefix && participant && restartTime !== undefined) && invocationNotice(body)) continue;
    if (event?.finished && background.delete(event.finished)) continue;
    const task = startedTask(row, session);
    if (task && pending > 0) {
      pending--;
      background.add(task);
      continue;
    }
    if (row.source !== 'MODEL' || !['PLANNER_RESPONSE', 'GENERIC'].includes(row.type))
      fail('检测到其他输入或未知事件，无法判定回复归属。');
    if (final) fail('本轮出现多个模型回复或额外事件。');
    if (pending > 0 && deniedTool(row)) {
      pending--;
      if (i === rest.length - 1) return { stage: '写前钩子拒绝了工具调用，等待桌面回报' };
      continue;
    }
    if (pending === 1 && commandDenied(rest[i - 1], row)) {
      pending--;
      if (i === rest.length - 1) return { stage: '已拒绝命令，等待反重力回报' };
      continue;
    }
    if (row.status !== 'DONE') {
      if (i !== rest.length - 1) fail('未完成的步骤后出现其他事件。');
      if (approval.has(row.status)) return { stage: '等待桌面审批', approval: true };
      if (!running.has(row.status)) fail('桌面任务中止或状态无法识别。');
      return { stage: pending || row.tool_calls?.length ? '等待工具结果' : '模型处理中' };
    }
    if (row.type === 'GENERIC') {
      if (!pending || row.tool_calls?.length || row.tool_call) fail('无法匹配桌面工具结果。');
      pending--;
    } else if (pending) {
      fail('工具调用与结果数量不符。');
    } else if (row.tool_calls?.length) {
      if (!Array.isArray(row.tool_calls) || row.tool_calls.some(c => typeof c?.name !== 'string' || !c.name))
        fail('无法识别桌面工具调用。');
      pending = row.tool_calls.length;
    } else if (plainReply(row)) {
      if (!background.size) final = row;
    } else fail('无法识别桌面回复。');
  }
  if (background.size) return { stage: '等待后台工具完成' };
  if (final) return { stage: '核对最终答复', reply: final.content, step: final.step_index,
    commandIssue: commandIssue(base,rows,full) };
  const last = rest.at(-1);
  const single = pending === 1 && last?.type === 'PLANNER_RESPONSE' && !last.tool_call &&
    last.tool_calls?.length === 1 ? last.tool_calls[0] : null;
  // A tool without a result isn't evidence of an approval prompt. Never
  // forward its path or turn a native file permission into a command card.
  const stage = single?.name === 'read_file' || single?.name === 'view_file' ?
    '等待读取文件结果，如需审批请在反重力原窗口处理' :
    single?.name === 'write_file' || single?.name === 'edit_file' ?
      '等待写入文件结果，如需审批请在反重力原窗口处理' : pending ? '等待工具结果' : '模型处理中';
  return { stage, review: single ?
    {step:last.step_index + 1, user:first.step_index, name:single.name, args:single.args} : null };
}

const questionHash = text => digest('<USER_REQUEST>\n' + normalize(text) + '\n</USER_REQUEST>');
export function readTurn(base, text, participantHash) {
  return inspectTurn({...base,participantHash}, questionHash(text)).reply ?? null;
}

function receipts(history) {
  if (!fs.existsSync(history)) return [];
  try {
    const list = JSON.parse(fs.readFileSync(history, 'utf8'));
    if (Array.isArray(list) && list.every(x => /^[a-f0-9]{64}$/.test(x))) return list;
  } catch { /* Report the same error for malformed or unreadable receipts. */ }
  fail('无法核对历史回执，未发送。');
}

function markDelivered(history, key) {
  const tmp = history + '.' + randomUUID();
  const data = JSON.stringify([...receipts(history).slice(-255), key]);
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(tmp, history);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

// Create this marker before handing out a job. A restart may read the result but never resubmit.
function reserve(job) {
  const { base, task, key } = job;
  const marker = {
    v: 1, requestId: task.requestId, since: Date.now(), key,
    owner: owner(task.peerId, task.item), textHash: questionHash(task.text),
    size: base.size, ino: base.ino, birthtimeMs: base.birthtimeMs, step: base.step,
    length: base.anchor.length, anchorHash: digest(base.anchor),
  };
  fs.writeFileSync(paths(job.cfg, task.item.id).lock, JSON.stringify(marker), { flag: 'wx', mode: 0o600, flush: true });
}

function restore(cfg, item, peerId) {
  const { lock } = paths(cfg, item.id);
  const m = JSON.parse(fs.readFileSync(lock, 'utf8'));
  if (m?.v !== 1 || m.owner !== owner(peerId, item) || !uuid.test(m.requestId) ||
      !/^[a-f0-9]{64}$/.test(m.key) || !/^[a-f0-9]{64}$/.test(m.textHash) ||
      !Number.isSafeInteger(m.step) || !Number.isSafeInteger(m.size) || !Number.isSafeInteger(m.length) ||
      m.length < 1 || m.length > 256 * 1024 || m.size < m.length) fail('待核对记录不属于当前授权或格式不符。');
  const file = transcriptPath(cfg, item.id);
  const anchor = readRange(file, m.size - m.length, m.length);
  if (digest(anchor) !== m.anchorHash) fail('原会话基线已变化。');
  if (JSON.parse(anchor.toString('utf8')).type === 'CHECKPOINT')
    snapshot(cfg, item.id, {through:m.size});
  return { ...m, file, anchor };
}

function checkedTurn(base, hash) {
  try { return inspectTurn(base, hash); }
  catch (e) { fail(e instanceof SyntaxError || e.code ? '桌面记录暂不可读。' : e.message); }
}

// Each authenticated poll is single-use. The Sidecar never sends the control token
// to a port that could have been taken over while Relay was offline.
export function sign(token, value) {
  return createHmac('sha256', token).update('yuan/agy/v1\n' + value).digest('hex');
}
export function verified(token, value, mac) {
  return typeof mac === 'string' && /^[a-f0-9]{64}$/.test(mac) &&
    timingSafeEqual(Buffer.from(sign(token, value)), Buffer.from(mac));
}

export class DesktopBridge {
  constructor(reviewUI) {
    this.reviewUI = reviewUI;
  }

  // Only the table that created this reservation may recover it.
  reservation(cfg, peerId, item) {
    if (!this.pending(cfg, peerId, item)) return null;
    return restore(cfg, item, peerId).key;
  }
  jobs = new Map();
  seen = new Map();

  // Synchronous claim before returning any text. No retries, even if the HTTP reply is lost.
  poll(token, headers) {
    const nonce = headers['x-yuan-nonce'];
    const action = headers['x-yuan-action'];
    const now = Date.now();
    const input = nonce + '/' + action;
    if (!/^\d{13}-[0-9a-f-]{36}$/.test(nonce) || Math.abs(now - Number(nonce.slice(0, 13))) > 15000 ||
        !verified(token, input, headers['x-yuan-proof'])) return null;
    for (const [k, until] of this.seen) if (until < now) this.seen.delete(k);
    if (this.seen.has(nonce)) return null;
    this.seen.set(nonce, now + 31000);
    let task = null;
    if (action === 'claim') {
      for (const job of this.jobs.values()) {
        if (job.claimed || job.error || job.deadline <= now || !job.active()) continue;
        try {
          const base = snapshot(job.cfg, job.task.item.id);
          if (base.size !== job.base.size || base.ino !== job.base.ino ||
              base.birthtimeMs !== job.base.birthtimeMs || !base.anchor.equals(job.base.anchor))
            fail('桌面会话已更新，请核对后再发。');
          reserve(job);
          job.claimed = true;
          task = { ...job.task, expires: now + 5000, size: base.size, step: base.step };
          break;
        } catch { job.error = '领取前桌面状态已变化或无法加锁，未发送。'; }
      }
    } else {
      const [state, requestId] = String(action).split('/');
      const job = this.jobs.get(requestId);
      if (job?.claimed && !job.sent && !job.error) {
        if (state === 'sent') job.sent = true;
        else if (state === 'rejected') {
          job.error = 'Sidecar 拒绝投递，请核对授权、桌面状态和程序路径。';
          job.rejected = true;
        } else job.error = 'Sidecar 未确认投递。';
      }
    }
    const payload = JSON.stringify(task);
    return { payload, proof: sign(token, input + '\n' + payload) };
  }

  pending(cfg, peerId, item) {
    return allowedDesktop(cfg, peerId, item) && fs.existsSync(paths(cfg, item.id).lock);
  }

  // Recheck on the next interaction after a restart. No command execution or implicit resend.
  async recover(cfg, peerId, item, active, deliver, stableMs = 2500, participantHash) {
    if (!active() || !this.pending(cfg, peerId, item)) return false;
    const { lock, history } = paths(cfg, item.id);
    const valid = async () => sameDir(await desktopWorkspace(cfg, item.id), item.cwd) &&
      active() && allowedDesktop(cfg, peerId, item);
    if (!await valid()) fail('无法确认原工作区，请在桌面核对。');
    let b;
    try { b = restore(cfg, item, peerId); }
    catch { fail('上轮待核对记录无法匹配，请在桌面检查，未重新投递。'); }
    if (this.jobs.has(b.requestId)) fail('原任务正在运行。');
    if (receipts(history).includes(b.key)) {
      fs.unlinkSync(lock);
      return false;
    }
    b.participantHash=participantHash;
    const prev = checkedTurn(b, b.textHash);
    if (!prev.reply) fail('上轮仍待核对，' + prev.stage + '。可点击“核对回执”，未重发。');
    await sleep(stableMs);
    if (!await valid()) fail('授权或绑定已变化。');
    const again = checkedTurn(b, b.textHash);
    let current;
    try { current = restore(cfg, item, peerId); } catch { fail('上轮待核对记录已改变。'); }
    if (again.step !== prev.step || again.reply !== prev.reply || current.requestId !== b.requestId)
      fail('上轮答复尚未稳定，请稍后点击“核对回执”。');
    try { await deliver(prev.reply,again.commandIssue); }
    catch { fail('圆桌未确认收件，已保留上轮结果，可点击“核对回执”。'); }
    markDelivered(history, b.key);
    fs.unlinkSync(lock);
    return true;
  }

  async run(cfg, peerId, item, text, active, options = {}) {
    const { messageId, claimMs = 8000, tick = 400, stableMs = 2500, activity, deliver } = options;
    checkText(text);
    if (!['number', 'string'].includes(typeof messageId) || !String(messageId).trim())
      fail('缺少圆桌消息编号，无法防止重复投递，未发送。');
    const key = digest(JSON.stringify([peerId, String(messageId)]));
    const valid = () => active() && allowedDesktop(cfg, peerId, item);
    if (!valid()) fail('桌面接续未启用、已取消或未授权。');
    if (!sameDir(await desktopWorkspace(cfg, item.id), item.cwd)) fail('无法从桌面索引确认授权工作区，未发送。');
    if (!valid()) fail('绑定已更改，未发送。');
    const { root, lock, history } = paths(cfg, item.id);
    fs.mkdirSync(root, { recursive: true });
    if (fs.existsSync(lock)) fail('会话有待核对的投递，未发送。请点击“核对回执”。');
    if (receipts(history).includes(key)) fail('已处理这条圆桌消息，未重复投递。');
    const requestId = randomUUID();
    const task = { peerId, item: { harness: 'agy', source: 'desktop', id: item.id, cwd: item.cwd }, text, requestId };
    const job = { task, key, active: valid, cfg, deadline: Date.now() + claimMs };
    const hash = questionHash(text);
    let stage, since, candidate, review, warned = false;
    const report = info => {
      if (stage !== info.stage) {
        stage = info.stage;
        activity?.(stage, Boolean(info.approval && !warned));
        if (info.approval) warned = true;
      }
    };
    try {
      if (options.reviews) {
        try {
          // The installed Sidecar still consists of three files. Only the
          // local desktop host loads the optional approval helper.
          const { DesktopReview } = await import('./agy-card.mjs');
          review = new DesktopReview({
            item, reviews:options.reviews, ui:this.reviewUI,
            file:path.resolve(transcriptPath(cfg, item.id), '../../../../..', 'conversation_summaries.db'),
            read:() => {
              if (job.sent && valid() && !job.error && this.jobs.get(requestId) === job)
                return checkedTurn(job.base, hash).review;
            }
          });
        } catch {
          options.reviews.manual('反重力审批组件不可用，请在原窗口处理。');
        }
      }
      try { job.base = snapshot(cfg, item.id); }
      catch { fail('桌面上轮未结束或记录不可读，请先在桌面核对。'); }
      options.checkBase?.(job.base);
      job.base.participantHash=options.participantHash;
      this.jobs.set(requestId, job);
      report({ stage: '等待桌面领取' });
      while (valid()) {
        if (job.error) fail(job.error);
        if (!job.claimed && Date.now() >= job.deadline) fail('桌面 Sidecar 未连接，未发送。可稍后再试。');
        if (job.claimed && !job.sent) report({ stage: '等待投递回执' });
        if (job.claimed && (job.sent || Date.now() > job.deadline + 18000)) {
          const info = checkedTurn(job.base, hash);
          if (review && job.sent) review.update(info.review);
          if (!job.sent && info.empty && Date.now() > job.deadline + 25000)
            fail('未收到投递回执。');
          report(info);
          if (info.reply !== candidate?.reply || info.step !== candidate?.step) {
            candidate = info;
            since = Date.now();
          }
          if (info.reply && Date.now() - since >= stableMs) {
            if (!sameDir(await desktopWorkspace(cfg, item.id), item.cwd) || !valid())
              fail('工作区或绑定发生变化。');
            if (job.error) fail(job.error);
            const final = checkedTurn(job.base, hash);
            if (final.step !== info.step || final.reply !== info.reply) fail('答复在回传前发生变化。');
            try { if (deliver) await deliver(final.reply,final.commandIssue); }
            catch { fail('圆桌未确认收件，请点击“核对回执”。'); }
            markDelivered(history, key);
            fs.unlinkSync(lock);
            return final.reply;
          }
        }
        await sleep(tick);
      }
      fail('已停止等待或绑定已更改。');
    } catch (e) {
      if (job.claimed && !job.rejected) {
        const reason = e.code || e instanceof SyntaxError ? '无法核对桌面记录。' : e.message;
        fail(reason + ' 可能已送达，已暂停此会话，可点击“核对回执”，勿重复发送。');
      }
      throw e;
    } finally {
      this.jobs.delete(requestId);
      await review?.close();
      if (job.rejected) fs.unlinkSync(lock);
    }
  }
}
