import { randomUUID } from 'node:crypto';
import { check } from './errors.mjs';
import { publicSource, sharedInput } from './round-context.mjs';
import { makePlan, roundOpen } from './round-plan.mjs';
import { discussionTail } from './round-advisor.mjs';
import { decision } from './round-work.mjs';

export const cardHint='确需用户回答才暂停。在末尾每题一行写【询问】问题 | 甲 | 乙，或【决策】问题 | 甲 | 乙。多选加·多选，如【决策·多选】。同类至多4题，可无选项，推荐项前加*并说明理由。';

// Only a local preview can request this delivery. Zero creates one decision
// with the first ticket. A positive number reuses the exact public board entry.
export function announceDecision(t,c,chat) {
  const source=c.announce;
  check(Number.isSafeInteger(source) && source>=0 && t.mode!=='execute' && !t.dispatchPaused &&
    c.strategy==='fixed' && !c.pauseEach && !c.close && c.extend===undefined && c.work==null &&
    Array.isArray(c.order) && c.order.length && new Set(c.order).size===c.order.length,
    '传达决定仅限闲聊和议题，请按名单每席一次重新预览。');
  const scope=sharedInput(t,{...c,history:'selected'});
  let input;
  if(source) {
    const post=t.posts[source-1];
    check(publicSource(t,source) && post.author==='user' && post.kind==='decision' &&
      !chat && c.text==null && !scope.quotes.length,'请单独选择本桌的一条用户决定，不会附带草稿或其他引用。');
    const answered=new Set(t.posts.filter(p=>p.kind==='decisionReply' && p.replyTo===source &&
      !p.private && !p.withdrawn).map(p=>p.author));
    for(const key of c.order) {
      check(!answered.has(key),'名单中已有成员回应过这条决定，请只选择尚未回应的成员。');
      check(!t.ignored?.[key]?.includes(source),'该席已放弃这条决定的回执，请先在原窗口核对，未重发。');
    }
  } else {
    const text=chat?.text??(typeof c.text==='string'?c.text.trim():'');
    check(text && text.length<=1200 && !text.includes('\0'),'请填写 1 到 1200 字的决定。');
    input={author:'user',kind:'decision',text,sources:scope.quotes,announced:true};
    if(chat) input.chatIds=chat.chatIds;
  }
  const plan=makePlan(t,{...c,close:false,pauseEach:false});
  const number=source || t.posts.length+1;
  plan.announcement={source,number};
  // Everyone gets the reviewed decision and the same explicitly selected
  // quotes. No previous replies, ambient history or other members' votes.
  plan.scope={...scope,only:[...scope.quotes,number]};
  if(t.mode==='chat') plan.budget.chat=true;
  return {plan,input};
}

// Only a complete trailing group can pause a discussion. Never infer options
// from prose, quoted messages, fenced examples or a scheduler's status tag.
export function parseQuestions(text) {
  const questions=[];
  let kind,fence;
  for(const raw of discussionTail(text).body.split(/\r?\n/)) {
    const line=raw.trimEnd();
    if(fence) {
      const end=line.trimStart();
      if(end.startsWith(fence) && [...end].every(c=>c===fence[0])) fence=null;
      continue;
    }
    const marker=line.match(/^\s*(`{3,}|~{3,})/);
    if(marker) {fence=marker[1];questions.length=0;continue;}
    if(!line || /^【(?:议|留题|建议下一席)】/.test(line)) continue;
    const match=line.match(/^【(询问|决策)(·多选)?】/);
    if(!match) {questions.length=0;continue;}
    const type=match[1]==='询问'?'ask':'decision';
    if(questions.length && type!==kind) return;
    kind=type;
    const [title,...labels]=line.slice(match[0].length).split(/[|｜]/).map(s=>s.trim());
    if(!title || title.length>150 || questions.length>=4 || labels.length>6 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line.replaceAll('\u200d',''))) return;
    const options=labels.map(s=>{
      const recommended=/^\*(?!\*)/.test(s);
      return {text:recommended?s.slice(1).trim():s,recommended};
    });
    if(options.some(o=>!o.text || o.text.length>100) || new Set(options.map(o=>o.text)).size!==options.length) return;
    questions.push({title,multiple:!!match[2],options});
  }
  if(questions.length) return {kind,questions};
}

export function pauseForCard(t,plan,step) {
  const post=t.posts.at(-1),b=t.budget;
  if(!post || post.private || post.author==='user' || t.mode==='execute' || !b) return;
  const parsed=parseQuestions(post.text);
  if(!parsed) return;
  const card=t.card={...parsed,id:randomUUID(),source:t.posts.length,openedAt:Date.now(),round:b.id};
  // Resuming a discussion only needs the remaining speakers. A decision
  // preview should also include the people who have already spoken.
  if(card.kind==='decision' && plan) card.recipients=[...(plan.participants??new Set(plan.order))];
  if(roundOpen(b) && b.used<b.limit && !b.ended && post.kind!=='closing') {
    const auto=plan?.auto;
    const order=auto?[...plan.participants].filter(k=>(b.counts[k]??0)<b.perSeat):
      plan?.order.slice(step+1)??[];
    if(auto) order.sort((a,b)=>Number(a===post.author)-Number(b===post.author));
    // Persist a suggestion, never reusable consent. A single remaining turn
    // can also be previewed manually when automatic scheduling is unavailable.
    const canAuto=!!auto && order.length>1 && b.limit-b.used>=2;
    b.paused={order:auto && !canAuto?order.slice(0,1):order,close:!!plan?.close,
      pauseEach:!!plan?.pauseEach,auto:canAuto};
  }
  t.note=(card.kind==='ask'?'等你回答':'等你拍板')+'　·　'+t.names[post.author]+' #'+card.source+'　·　讨论计时暂停';
  return card;
}

function readAnswer(question,answer) {
  const picked=answer?.picks;
  const custom=answer?.custom??'';
  check(Array.isArray(picked) && picked.length<=question.options.length &&
    picked.every(n=>Number.isSafeInteger(n) && n>=0 && n<question.options.length) &&
    new Set(picked).size===picked.length,'请核对所选选项。');
  check(typeof custom==='string' && !custom.includes('\0') && custom.length<=1200,'请核对自定义回答。');
  const answers=picked.map(n=>question.options[n].text);
  if(custom.trim()) answers.push(custom.trim());
  check(answers.length && (question.multiple || answers.length===1),'请逐题回答，单选题只能选择一项或填写自定义回答。');
  return answers.join('、');
}

// Return a copy so validation or persistence errors leave the original card
// intact. Only the local user's selection becomes an answer or a decision.
export function answerCard(t,c) {
  const card=t.card,post=card && t.posts[card.source-1];
  check(card && c.cardId===card.id && publicSource(t,card.source) && card.source===t.posts.length &&
    post.author!=='user' && t.budget?.id===card.round && !t.pending && !t.executions?.length &&
    t.mode!=='execute','卡片或原话已变化，请重新打开。');
  const parsed=parseQuestions(post.text);
  check(parsed?.kind===card.kind && JSON.stringify(parsed.questions)===JSON.stringify(card.questions),
    '提问选项与原话不一致，请核对来源。');
  const next=structuredClone(t),b=next.budget;
  if(c.action==='submit') {
    check(Array.isArray(c.answers) && c.answers.length===card.questions.length,'请逐题填写答案。');
    const text=card.questions.map((q,i)=>q.title+'\n'+(card.kind==='ask'?'答':'决定')+' · '+
      readAnswer(q,c.answers[i])).join('\n');
    check(text.length<=1200,'问题和回答合计超过 1200 字，请精简回答。');
    const sources=[card.source];
    if(card.kind==='ask') {
      next.posts.push({author:'user',time:Date.now(),kind:'interjection',mode:t.mode,text,sources});
      next.note='已记录回答，未另发消息。';
    } else {
      decision(next,{text,sources});
      // Keep the full choices on the board, separate from the confirmed text
      // included in future prompts. Unchosen proposals are never user orders.
      next.posts.at(-1).questions=card.questions;
      next.note='已写入决定板，未发起执行。';
    }
  } else {
    check(c.action==='skip' && !c.advance,'请明确提交或跳过本次问题。');
    next.note='已跳过问题，未记录回答或决定。';
  }
  if(Number.isSafeInteger(b.deadline) && b.deadline>card.openedAt)
    b.deadline+=Math.max(0,Date.now()-card.openedAt);
  delete next.card;
  if(b.paused) next.note+=' 可预览续议，沿用本轮剩余次数。';
  return next;
}
