import assert from 'node:assert/strict';
import test from 'node:test';
import {policies} from './scheduler-policies.mjs';

const low = () => 0;
const high = () => 0.999;
const event = (id, author, fields) => ({
  id, author, action: null, refs: [], anchors: [], status: null,
  text: '一条公开的发言。', reservation: null, suggest: null, novelty: 0.8, ...fields
});
function round(turns = [], mode = 'topic') {
  return {
    mode, remaining: 4, calls: turns.length,
    seats: ['A', 'B', 'C'].map(id => ({id, anchors: [], remaining: 2, available: true, unread: 1})),
    events: [event(1, 'user'), ...turns]
  };
}

test('all controls enforce the same budget, availability and consecutive-seat restrictions', () => {
  for (const [name, run] of Object.entries(policies)) {
    const v = round([event(2, 'A', {suggest: 'B'})]);
    v.seats[1].available = false;
    assert.equal(run(v, low).seat, 'C', name);
    v.seats[1].available = true;
    v.seats[1].remaining = 0;
    assert.equal(run(v, low).seat, 'C', name);
    assert.equal(run({...v, remaining: 0}, low).stop, 'budget', name);
    assert.equal(run({...v, seats: []}, low).stop, 'unavailable', name);
  }
});

test('replaying a prefix is independent of intervening choices, with no mutations', () => {
  const v = round([
    event(2, 'A', {action: '提案', reservation: '接口'}),
    event(3, 'B', {action: '质疑', refs: [2], anchors: ['接口']})
  ]);
  const original = structuredClone(v);
  for (const run of Object.values(policies)) {
    const choice = run(v, low);
    run(round([], 'brainstorm'), high);
    assert.deepEqual(run(v, low), choice);
  }
  assert.deepEqual(v, original);
});

test('fixed schedules exhaust the roster once, with the original chair closing only a topic', () => {
  const v = round();
  for (const id of ['A', 'B', 'C']) {
    assert.deepEqual(policies.fixed(v, high), {seat: id, task: 'respond'});
    v.events.push(event(v.calls++ + 2, id));
  }
  assert.equal(policies.fixed({...v, mode: 'chat'}, high).stop, 'order-complete');
  assert.deepEqual(policies.fixed(v, high), {seat: 'A', task: 'close'});
  v.seats[0].remaining = 0;
  assert.equal(policies.fixed(v, high).stop, 'order-complete');
  v.seats[0].remaining = 1;
  v.events.push(event(5, 'A'));
  assert.equal(policies.fixed(v, high).stop, 'order-complete');
});

test('nomination follows a valid hint and otherwise gives the least recent seat a turn', () => {
  const v = round([event(2, 'A'), event(3, 'C', {suggest: 'A'})]);
  assert.equal(policies.nomination(v, low).seat, 'A');
  v.events[2].suggest = 'unknown';
  assert.equal(policies.nomination(v, low).seat, 'B');
  assert.equal(policies.random(v, low).seat, 'A');
  assert.equal(policies.random(v, high).seat, 'B');
});

test('queue and DBP break a same-target exchange using an untried matching seat', () => {
  const v = round(['A', 'B', 'A', 'B'].map((id, i) =>
    event(i + 2, id, {action: '质疑', refs: [1], anchors: ['条件']})));
  v.seats[2].anchors = ['条件'];
  for (const run of [policies.queue, policies.dbp]) {
    assert.deepEqual(run(v, high), {seat: 'C', task: 'challenge'});
    assert.equal(run({...v, remaining: 1}, high).task, 'challenge');
  }
});

test('queue routes a challenge to its author and can pick a matching reservation', () => {
  const issue = round([event(2, 'C', {action: '提案'}), event(3, 'B', {action: '质疑', refs: [2]})]);
  assert.deepEqual(policies.queue(issue, low), {seat: 'C', task: 'resolve'});
  const topic = round([event(2, 'A', {reservation: '日期'}), event(3, 'B', {anchors: ['日期']})]);
  assert.deepEqual(policies.queue(topic, low), {seat: 'A', task: 'explore'});
});

test('independent branches can trigger synthesis without any engineering tags', () => {
  const v = round(['A', 'B', 'C', 'A'].map((id, i) =>
    event(i + 2, id, {action: '提案', text: ['星', '河', '桥', '海'][i]})), 'brainstorm');
  for (const run of [policies.queue, policies.dbp, policies.tsf])
    assert.equal(run(v, low).task, 'synthesize');
});

test('TSF preserves the high-temperature preference for distance even with a matched seat', () => {
  const v = round([], 'brainstorm');
  v.events[0].anchors = ['锚'];
  v.seats[0].anchors = ['锚'];
  assert.deepEqual(policies.tsf(v, low), {seat: 'B', task: 'explore'});
  v.remaining = 1;
  assert.equal(policies.tsf(v, low).stop, 'user');
});
