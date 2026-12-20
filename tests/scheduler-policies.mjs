// Experimental controls only. Rebuild from the public view on each decision,
// including on branching replays. Nothing below reads the simulator's world.
import { deflateSync } from 'node:zlib';

const pick = (xs, random) => xs[Math.floor(random() * xs.length)];
const say = (seat, task = 'respond') => ({seat: seat.id, task});
const stop = reason => ({stop: reason});
const overlap = (a, b) => [...a].filter(x => b.has(x)).length;
function similarity(a, b) {
  const n = overlap(a, b);
  return n / Math.max(1, a.size + b.size - n);
}

function guarded(decide) {
  return (view, random) => {
    if (!(view.remaining > 0)) return stop('budget');
    const turns = view.events.filter(e => e.author !== 'user');
    const last = turns.at(-1);
    const eligible = view.seats.filter(s => s.available && s.remaining > 0);
    if (!eligible.length) return stop('unavailable');
    const pool = eligible.length === 1 ? eligible : eligible.filter(s => s.id !== last?.author);
    return decide({view, turns, last, pool, random});
  };
}

const random = guarded(({pool, random}) => say(pick(pool, random)));

// The fixed control follows the actual default order. A missing or capped
// chair cannot delegate the final summary to another participant.
const fixed = guarded(({view, pool, turns, last}) => {
  const spoken = new Set(turns.map(e => e.author));
  const next = pool.find(s => !spoken.has(s.id));
  if (next) return say(next);
  const chair = pool.find(s => s.id === view.seats[0].id);
  if (view.mode === 'topic' && chair && last?.author !== chair.id &&
      turns.filter(e => e.author === chair.id).length === 1) return say(chair, 'close');
  return stop('order-complete');
});

const nomination = guarded(({view, pool, turns}) => {
  const hint = view.events.at(-1)?.suggest;
  const named = pool.find(s => s.id === hint);
  if (named) return say(named);
  const recency = s => turns.findLastIndex(e => e.author === s.id);
  return say(pool.reduce((a, b) => recency(b) < recency(a) ? b : a));
});

const attacks = e => e.action === '质疑' || e.action === '证伪';
const extendsChain = e => ['依赖', '支持', '合成', '补充'].includes(e.action);

// refs and anchors already passed the shared parser. Include user messages as
// reference targets, but never count them as speaking seats, branches or votes.
function replay({view, pool}, onTurn) {
  const seats = new Map(view.seats.map(s => [s.id, {
    ...s, tags: new Set(s.anchors), n: 0, last: -1, reserve: null,
    alpha: 1, beta: 1, mass: 1, refractory: 0
  }]));
  const g = {seats, pool: pool.map(s => seats.get(s.id)), byId: new Map(), nodes: [], roots: 0};
  for (const e of view.events) {
    const refs = [...new Set(e.refs)].map(id => g.byId.get(id)).filter(Boolean);
    const speaker = seats.get(e.author);
    const k = {...e, refs, speaker, children: [], tried: new Set(), depth: 0,
      stress: 0, attacked: false, dirty: false, cited: false};
    g.byId.set(e.id, k);
    if (e.author === 'user') {
      g.user = k;
      continue;
    }
    k.index = g.nodes.length;
    if (speaker) {
      speaker.n++;
      speaker.last = k.index;
      for (const a of e.anchors) speaker.tags.add(a);
      if (e.reservation) speaker.reserve = e.reservation;
    }
    for (const p of refs) {
      if (p.author !== k.author) p.cited = true;
      if (attacks(k)) {
        p.attacked = p.dirty = true;
        p.tried.add(k.author);
      }
      p.children.push(k);
    }
    // Shared-root proxy: the referenced node already has two distinct
    // immediate contributors. No inference about the content of their claims.
    k.sharedAttack = attacks(k) && refs.some(p =>
      new Set(p.children.filter(extendsChain).map(c => c.author)).size >= 2);
    k.component = k;
    g.roots++;
    for (const p of refs) {
      if (!p.component) continue;
      let root = p;
      while (root.component !== root) root = root.component;
      if (root !== k) {
        root.component = k;
        g.roots--;
      }
    }
    g.nodes.push(k);
    onTurn(g, k);
  }
  g.last = g.nodes.at(-1);
  g.dirty = [...g.byId.values()].filter(k => k.dirty);
  return g;
}

function focus(g, target) {
  return new Set([...(target?.anchors ?? []), ...(g.last?.anchors ?? []), ...(g.user?.anchors ?? [])]);
}

// Lexicographic ranks keep unlike objectives separate. Only an exact tie
// consumes random input, so permuting names does not encode an expertise prior.
function best(pool, rank, random) {
  let top, ties = [];
  for (const s of pool) {
    const key = rank(s);
    const i = top && key.findIndex((v, j) => v !== top[j]);
    if (!top || (i >= 0 && key[i] > top[i])) {
      top = key;
      ties = [s];
    } else if (i < 0) ties.push(s);
  }
  return ties.length === 1 ? ties[0] : pick(ties, random);
}

// Codex issue queue. The reference id is the version. Replacing a target
// opens a different issue, deliberately preserving the version-churn risk.
const queue = guarded(ctx => {
  const {view, random} = ctx;
  const g = replay(ctx, (g, k) => {
    for (const p of k.refs) {
      if (attacks(k)) p.count = (p.count ?? 0) + 1;
      if (k.action === '修正') p.dirty = false;
    }
  });
  const {last, pool, nodes, dirty} = g;
  const issue = dirty[0];
  const tags = focus(g, issue);
  const match = s => overlap(s.tags, tags);
  const reserved = s => Number(tags.has(s.reserve));
  const choose = (task, rank, candidates = pool) => say(best(candidates,
    s => [...rank(s), -s.last, s.unread], random), task);
  if (last?.status === '待拍板' && !issue) return stop('user');
  if (issue) {
    const fresh = pool.filter(s => !issue.tried.has(s.id) && s.id !== issue.author);
    if (last.status === '缺实证' && !fresh.some(match)) return stop('evidence');
    if (issue.count >= 3 || last.sharedAttack) {
      if (fresh.some(match)) return choose('challenge', s => [match(s), reserved(s)], fresh);
      if (view.remaining >= 2 && fresh.length)
        return choose('explore', s => [Number(!s.n), reserved(s), -match(s)], fresh);
      if (view.remaining === 1) return stop('unresolved');
    }
    return choose('resolve', s => [Number(s.id === issue.author), match(s)]);
  }
  if (view.mode === 'brainstorm' && g.roots >= 3 && last.action !== '合成')
    return choose('synthesize', s => [s.n > 0 ? 1 : 0]);
  if (view.mode === 'topic' && nodes.length >= 3 && nodes.every(k => k.action === '支持' || k.action === '提案') &&
      nodes.some(k => k.action === '支持') && pool.some(s => !s.n))
    return choose('audit', s => [Number(!s.n), -match(s)]);
  if (pool.some(reserved)) return choose('explore', s => [reserved(s)]);
  if (last && extendsChain(last) && last.refs.length) return choose('develop', s => [match(s)]);
  return choose('respond', s => [Number(s.id === last?.suggest)]);
});

function median(values, initial) {
  if (!values.length) return initial;
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.floor(sorted.length / 2);
  return (sorted[i] + sorted[sorted.length - 1 - i]) / 2;
}

// Evaluate the distance >= 3 test before the new node provides a shortcut.
function bridges(k) {
  const neighbors = p => new Set([...p.refs, ...p.children.filter(c => c !== k)]);
  return k.refs.some((p, i) => {
    const near = neighbors(p);
    return k.refs.slice(i + 1).some(q => !near.has(q) && !overlap(near, neighbors(q)));
  });
}

// Carbon DBP. Use the paper proposal's byte-level Deflate measure even for
// short replies. Do not promote it to a truth test or reuse it across rounds.
const dbp = guarded(ctx => {
  const {view, random} = ctx;
  const rates = [], anchors = new Set();
  let history = Buffer.alloc(0), depth = 0, agreement = 0;
  const g = replay(ctx, (g, k) => {
    const text = Buffer.from(k.text);
    const combined = Buffer.concat([history, text]);
    const delta = (deflateSync(combined).length - deflateSync(history).length) / deflateSync(text).length;
    k.rate = delta / Math.max(0.1, median(rates, 0.35));
    rates.push(delta);
    history = combined.subarray(-8192);
    k.newTag = k.anchors.some(a => !anchors.has(a));
    for (const a of k.anchors) anchors.add(a);
    let cleared = false;
    if (extendsChain(k) && k.refs.length) k.depth = 1 + Math.max(...k.refs.map(p => p.depth));
    for (const p of k.refs) {
      if (attacks(k)) {
        for (const c of p.children.filter(extendsChain)) c.dirty = true;
      } else if (k.action === '修正' && p.dirty && k.rate >= 0.6) {
        p.dirty = false;
        cleared = true;
      }
      if (p.speaker && p.author !== k.author && k.rate >= 0.6) p.speaker.alpha++;
    }
    const old = g.nodes.at(-3);
    if (old?.speaker && !old.cited && !old.newTag && old.rate < 0.5) old.speaker.beta++;
    k.progress = ((k.depth > depth || cleared || bridges(k)) && k.rate >= 0.6) ||
      (!k.action && k.rate >= 0.85);
    k.stale = k.depth <= depth && !k.newTag && k.rate < 0.75;
    depth = Math.max(depth, k.depth);
    agreement = attacks(k) || k.action === '修正' ? 0 : agreement + 1;
  });
  const {last, dirty, nodes} = g;
  let pool = g.pool;
  const progress = nodes.slice(-2).some(k => k.progress);
  const tip = nodes.slice(-3);
  const loop = tip.length === 3 && tip[0].author === tip[2].author && tip[0].author !== tip[1].author &&
    (tip.every(k => k.stale) || tip.every(k => attacks(k) && k.refs.some(p => last.refs.includes(p))));
  const reserved = [...g.seats.values()].some(s => s.reserve);
  const matches = s => dirty.some(p => !p.tried.has(s.id) && overlap(s.tags, focus(g, p)));
  if (!dirty.length && last?.status === '待拍板') return stop('user');
  if (dirty.length && dirty.every(k => k.status === '缺实证') && !pool.some(matches)) return stop('evidence');
  if (!dirty.length && !reserved && !progress && nodes.length >= 2 && nodes.slice(-2).every(k => k.rate < 0.5))
    return stop('converged');
  let task = 'respond';
  if (loop || last?.sharedAttack) {
    if (loop) pool = pool.filter(s => !tip.some(k => k.author === s.id));
    if (!pool.length) return stop('unresolved');
    if (pool.some(matches)) task = 'challenge';
    else if (view.remaining >= 2) task = 'explore';
    else return stop('unresolved');
  } else if (progress) task = 'develop';
  else if (view.mode === 'brainstorm' && nodes.length >= 4 &&
      nodes.filter(k => !k.refs.length && !k.children.some(extendsChain)).length > 0.6 * nodes.length)
    task = 'synthesize';
  else if (view.mode === 'topic' && agreement >= 3 && !nodes[0].attacked) task = 'audit';
  else if (reserved) task = 'explore';
  const tags = focus(g, dirty[0]);
  const lambda = task === 'explore' || task === 'audit' || view.mode === 'brainstorm' ? 1.5 : 0.3;
  return say(best(pool, s => {
    const owner = Number(dirty.some(p => p.author === s.id));
    const supply = new Set(s.tags);
    if (s.reserve) supply.add(s.reserve);
    const match = overlap(supply, tags) / (tags.size + 1);
    // Only unread counts are observable here, not per-message read sets.
    const unread = s.unread ? nodes.slice(-s.unread).reduce((n, k) => n + k.rate, 0) : 0;
    const u = Math.sqrt(Math.log(nodes.length + 1) / (s.n + 1)) * (1 - similarity(s.tags, tags));
    const cycle = !progress && !owner && [2, 3].some(n =>
      nodes.length >= 2 * n - 1 && nodes.at(-n).author === s.id &&
      nodes.slice(1 - n).every((k, j) => nodes.at(1 - 2 * n + j).author === k.author));
    const mu = s.alpha / (s.alpha + s.beta);
    return [mu * (owner + match + Math.min(1, unread / 3)) + lambda * u -
      (cycle ? 0.4 : 0) + (last?.suggest === s.id ? 0.05 : 0)];
  }, random), task);
});

// Neon TSF. The shared view supplies relative bigram novelty. Engine and
// repository classes are unavailable, so the optional 1.2 multiplier is off.
const tsf = guarded(ctx => {
  const {view, random} = ctx;
  const initial = {chat: 0.5, topic: 0.4, brainstorm: 0.8}[view.mode];
  let temperature = initial, friction = 0, total = 0, stagnant = 0, fragments = 0;
  const speeds = [];
  const g = replay(ctx, (g, k) => {
    const root = g.nodes[0], prev = g.nodes.at(-2);
    const oscillating = prev && prev.author !== k.author && attacks(prev) && attacks(k) &&
      (prev.refs.some(p => k.refs.includes(p)) || k.anchors.some(a => prev.anchors.includes(a)));
    friction = 0.6 * friction + (oscillating ? 0.4 : 0);
    const speed = k.novelty * (oscillating ? 0.2 : 1);
    const baseline = median(speeds, 0.3);
    speeds.push(speed);
    k.slow = speed < 0.4 * baseline;
    k.low = speed < 0.5 * baseline;
    if (attacks(k)) {
      for (const p of k.refs) {
        p.stress += k.sharedAttack ? 2 : 1;
        for (const child of p.children.filter(extendsChain)) child.stress += 0.5;
      }
    } else if (k.action === '合成' && bridges(k)) {
      for (const p of k.refs) p.stress *= 0.4;
    } else if (extendsChain(k) && k.refs.length && !k.low) {
      k.depth = 1 + Math.max(...k.refs.map(p => p.depth));
      for (const p of k.refs) p.stress *= 0.5;
      k.stress = 0.2;
    }
    if (!k.depth && !attacks(k)) root.stress += 0.35;
    for (const s of g.seats.values()) {
      s.refractory = 0.5 * s.refractory + Number(k.author === s.id);
      s.ttl = k.author === s.id && k.reservation ? 1 : 0.8 * (s.ttl ?? 0);
    }
    for (const p of k.refs) {
      if (p.speaker && p.author !== k.author && k.index - p.index <= 2 && !p.rewarded) {
        p.speaker.mass = Math.min(2, p.speaker.mass + 0.3);
        p.rewarded = true;
      }
    }
    const old = g.nodes.at(-3);
    if (old?.speaker && old.low && !old.cited) old.speaker.mass = Math.max(0.2, 0.6 * old.speaker.mass);
    fragments = (g.roots - 1) / Math.max(1, g.nodes.length - 1);
    const before = total;
    total = [...g.byId.values()].reduce((n, p) => n + p.stress, 0);
    stagnant = total < before ? 0 : stagnant + 1;
    k.complacent = root.stress >= 1 && !root.attacked;
    // Explicit task history is absent. A prior high-temperature step is
    // the observable proxy for a probe that failed to lower total stress.
    const shock = k.complacent || k.sharedAttack || (prev && temperature >= 0.72 && total >= before);
    temperature = Math.max(0.1, Math.min(0.9, 0.85 * temperature + 0.15 * initial +
      0.25 * friction + (shock ? 0.45 : 0) - (g.nodes.length >= 3 ? 0.35 * fragments : 0) -
      (speed >= 0.6 * baseline && friction < 0.2 ? 0.12 : 0)));
  });
  const {pool, nodes, last} = g;
  const hot = [...g.byId.values()].reduce((p, k) => !p || k.stress > p.stress ? k : p, null);
  const tags = focus(g, hot);
  if (total < 0.5 && ![...g.seats.values()].some(s => s.reserve) &&
      nodes.length >= 2 && nodes.slice(-2).every(k => k.slow)) return stop('converged');
  let task;
  if (temperature >= 0.72) {
    if (stagnant >= 2 || view.remaining < 2) return stop(last?.status === '缺实证' ? 'evidence' : 'user');
    task = last?.complacent ? 'audit' : 'explore';
  } else if (fragments >= 0.55 && temperature < 0.65) task = 'synthesize';
  else task = hot?.stress >= 1 ? 'challenge' : 'develop';
  return say(best(pool, s => {
    const match = similarity(s.tags, tags);
    const energy = hot?.tried.has(s.id) ? 0 :
      match * Math.min(1.5, hot?.stress ?? 0) + (tags.has(s.reserve) ? s.ttl : 0);
    const entropy = (1 - match) / Math.sqrt(s.n + 1);
    return [s.mass * ((1 - temperature) * energy + temperature * entropy) - s.refractory];
  }, random), task);
});

export const policies = {random, fixed, nomination, queue, dbp, tsf};
