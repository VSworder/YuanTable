import { check } from './errors.mjs';
import { roundOpen } from './round-plan.mjs';

// Client-generated IDs let a recovered local draft be reconciled with an
// already committed ticket even if the desktop never received the response.
// Only the joined text goes to a native session.
export function chatBatch(t,c,earlier) {
  check(t.mode==='chat' && c.work==null && c.text==null && Array.isArray(c.chat) &&
    c.chat.length>0 && c.chat.length+(earlier?.chatIds.length??0)<=64,
    '闲聊每批最多 64 条，请核对未发送内容。');
  const ids=new Set(earlier?.chatIds);
  const parts=earlier?[earlier.text]:[];
  for(const part of c.chat) {
    check(typeof part?.id==='string' && /^[0-9a-f]{32}$/.test(part.id) && !ids.has(part.id) &&
      typeof part.text==='string' && part.text.trim() && !part.text.includes('\0'),
      '闲聊内容为空、重复或已变化，请重新核对。');
    ids.add(part.id);
    parts.push(part.text);
  }
  check(!t.posts.some(p=>p.chatIds?.some(id=>ids.has(id))),
    '这批闲聊已有投递记录，请先刷新核对，未重发。');
  const text=parts.join('\n');
  check(text.length<=3500,'下一席的闲聊合计限 3500 字，请分批发送。');
  return {author:'user',kind:'interjection',text,chatIds:[...ids]};
}

// A queue lives only for one confirmed run. The desktop keeps its local
// unsent copy until a ticket is committed. Neither a restart nor receipt
// recovery replays the queue.
export function chatQueue(t,run,available) {
  if(!run?.chat || !t?.budget || t.mode!=='chat') return;
  const open=available && run.pending && run.pending===t.pending && !run.controller.signal.aborted &&
    t.budget.used<t.budget.limit && roundOpen(t.budget);
  return {messageId:open?run.pending.messageId:null,queued:run.chat.next?.chatIds.slice()??[]};
}

export function enqueueChat(t,run,queue,c) {
  check(queue?.messageId && c.peer===t.peer && c.messageId===queue.messageId &&
    c.continueId===t.budget.id,'本席已经结束、已暂停或没有下一次机会。补充仍在本地，未发送。');
  check(!c.quote && !c.quotes?.length,'插话不能扩大引用范围，请先暂停再核对。');
  run.chat.next=chatBatch(t,c,run.chat.next);
}
