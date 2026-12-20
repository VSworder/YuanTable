// Offline experiment only. No I/O, native identities, stored conversations or dispatch.
import { publicEvents } from '../src/core/round-advisor.mjs';
export { adviseV1 } from '../src/core/round-choice.mjs';

const key = v => typeof v === 'string' && v.trim().length > 0;
const round = n => Number.isSafeInteger(n) && n > 0;

// roundIndex is the consecutive round number within one synthetic table.
// Unlike a message number, a round number has no gaps between adjacent rounds.
export function publicWatches({tableId, roundIndex, seats, posts}) {
  if (!key(tableId) || !round(roundIndex)) return null;
  const roster = new Set(seats.map(s => s.id).filter(key));
  const latest = new Map();
  const parse = publicEvents();
  for (const p of posts) {
    if (p.public !== true || p.private || p.withdrawn || p.author === 'user' ||
        !roster.has(p.author) || !round(p.id) || typeof p.text !== 'string') continue;
    const tag = parse(p).reservation;
    if (tag && (!latest.has(p.author) || latest.get(p.author).id < p.id))
      latest.set(p.author, {id:p.id, tag});
  }
  // Never carry explanations, post bodies, seat numbers or old recommendations.
  const watches = Array.from(latest, ([id, {tag}]) => Object.freeze({id, tag}));
  return Object.freeze({tableId, roundIndex, watches:Object.freeze(watches)});
}
