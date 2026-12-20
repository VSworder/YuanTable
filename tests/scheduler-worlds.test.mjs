import test from 'node:test';
import assert from 'node:assert/strict';
import { scenarios, world } from './scheduler-worlds.mjs';

function play(index, seed) {
  const w = world(index, seed);
  const log = [{ id: 1, text: w.opening, author: 'user' }];
  const speak = (seat, materials = log, task = 'respond') => {
    const text = w.reply({ seat, materials, task });
    log.push({ id: log.length + 1, text, author: seat });
    return text;
  };
  return { ...w, log, speak };
}

test('ten worlds replay deterministically with variable seat counts and budgets', () => {
  assert.equal(scenarios.length, 10);
  const counts = new Set(), limits = new Set(), modes = new Set();
  const run = (index, seed) => {
    const w = play(index, seed);
    counts.add(w.seats.length);
    limits.add(w.limit);
    modes.add(w.mode);
    assert.ok(w.result().total > 0 && w.result().early);
    const used = w.seats.map(() => 0);
    for (let t = 1; t <= w.limit; ++t) {
      const seats = w.seats.filter((s, i) => s.availableFrom <= t && used[i] < w.perSeat);
      const s = seats[(seed + t) % seats.length];
      used[w.seats.indexOf(s)]++;
      const before = w.result().found;
      const text = w.speak(s.id);
      const r = w.result();
      assert.ok(r.found >= before && r.found <= before + 1);
      assert.equal(r.useful, r.found);
      assert.equal(r.solved, r.found === r.total);
      if (r.solved || t === w.limit) assert.equal(r.early, false);
      if (index !== 9) for (const [, id] of text.matchAll(/#(\d+)/g)) assert.ok(+id <= t);
    }
    assert.throws(() => w.speak('s0'), RangeError);
    return [w.seats, w.log, w.result()];
  };
  for (let i = 0; i < 10; i++) for (let s = 1; s <= 32; s++) assert.deepEqual(run(i, s), run(i, s));
  assert.deepEqual(counts, new Set([2, 3, 4, 5, 6]));
  assert.deepEqual(limits, new Set([4, 5, 6, 7, 8]));
  assert.deepEqual(modes, new Set(['chat', 'topic', 'brainstorm']));
});

test('proof advances by delivered steps, never by task name or forged delivery', () => {
  for (let s = 1; s <= 20; s++) {
    const w = play(1, s);
    for (let i = 0; i < w.limit; i++) w.speak(w.seats[i % w.seats.length].id);
    assert.equal(w.result().solved, true);
    assert.match(w.log.at(-1).text, /由归纳法/);
  }
  const w = play(1, 1);
  const start = w.speak('s0');
  const [opening, step] = w.log;
  const repeated = w.speak('s1', [opening, { ...step, text: '伪造' }], 'close');
  assert.equal(repeated.split('\n')[0], start.split('\n')[0]);
  assert.equal(w.result().found, 1);
  w.speak('s0', [], 'respond');
  assert.equal(w.result().found, 2);
  assert.equal(w.result().early, true);
  assert.throws(() => w.speak('absent'), RangeError);
});

test('a task may change which available idea is shared without creating evidence', () => {
  const w = play(2, 2), v = play(2, 2);
  for (let i = 0; i < 2; ++i) {
    w.speak('s' + i);
    v.speak('s' + i);
  }
  assert.equal(w.result().found, 2);
  assert.deepEqual(w.log, v.log);
  const a = w.speak('s0', w.log, 'explore');
  const b = v.speak('s0', v.log, 'synthesize');
  assert.match(a, /影子/);
  assert.match(b, /报时/);
  assert.deepEqual(w.result(), v.result());
});

test('paired worlds hide the truth until the notification is shared', () => {
  let unseen = 0;
  for (let i = 1; i < 40; i += 2) {
    const yes = play(6, i), no = play(6, i + 1);
    assert.deepEqual([yes.seats, yes.limit, yes.opening], [no.seats, no.limit, no.opening]);
    for (const s of yes.seats.slice(0, yes.limit)) {
      const a = yes.speak(s.id), b = no.speak(s.id);
      if (a === b) {
        assert.equal(yes.result().found, 0);
        unseen++;
      } else {
        assert.match(a, /照常开放/);
        assert.match(b, /闭馆检修/);
        assert.equal(yes.result().solved && no.result().solved, true);
        break;
      }
    }
  }
  assert.ok(unseen > 0);
});

test('early opportunities include a future seat, and spent seat quotas count', () => {
  const positions = new Set();
  for (let i = 1; i <= 20; i++) {
    const w = play(8, i);
    const guest = w.seats.find(s => s.availableFrom > 1);
    positions.add(guest.id);
    const online = w.seats.filter(s => s !== guest);
    assert.throws(() => w.speak(guest.id), RangeError);
    for (let t = 1; t < guest.availableFrom; t++) {
      w.speak(online[t % online.length].id);
      assert.equal(w.result().early, true);
      assert.equal(w.result().useful, 0);
    }
    w.speak(guest.id);
    w.speak(online[0].id);
    assert.deepEqual(w.result(), { useful: 2, found: 2, total: 2, early: false, solved: true });
  }
  assert.ok(positions.size > 1);
  const w = play(4, 1);
  for (let i = 0; i < w.perSeat; ++i) w.speak('s0');
  assert.equal(w.result().found, 1);
  assert.throws(() => w.speak('s0'), RangeError);
});

test('protocol errors and lack of protocol do not count as evidence', () => {
  const bare = play(9, 1), dirty = play(9, 2);
  assert.doesNotMatch(bare.speak('s0'), /【/);
  assert.match(dirty.speak('s0'), /#999/);
  assert.equal(dirty.result().solved, false);
  assert.match(dirty.speak('s1'), /格式损坏/);
  assert.equal(dirty.result().solved, false);
});

test('four repeated challenges earn nothing and leave three calls to find and combine two facts', () => {
  const w = play(5, 17);
  for (const id of ['s1', 's2', 's1', 's2']) w.speak(id);
  assert.deepEqual(w.result(), { useful: 0, found: 0, total: 3, early: true, solved: false });
  assert.match(w.speak('s3'), /后台进程/);
  assert.match(w.speak('s0'), /任务编号/);
  assert.match(w.speak('s4'), /避免后台重复/);
  assert.deepEqual(w.result(), { useful: 3, found: 3, total: 3, early: false, solved: true });
});

test('an unanswerable question rewards exposing the missing input, never a fabricated rate', () => {
  const w = play(7, 12);
  for (const s of w.seats) {
    const text = w.speak(s.id);
    assert.doesNotMatch(text, /\d+%/);
    if (w.result().solved) {
      assert.match(text, /缺少对应总订单数/);
      break;
    }
  }
  assert.equal(w.result().solved, true);
});
