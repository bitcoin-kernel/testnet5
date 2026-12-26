// The waiting time in words (src/pace.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { duration, pace, paceText } from '../src/pace.js';

const every = (minutes, n = 40) => Array.from({ length: n }, (_, i) => ({ time: 1e9 + i * minutes * 60 })), end = (h) => h.at(-1).time;

test('the average of the last 24 blocks, and the time since the last one', () => {
  const h = every(10), p = pace(h, end(h) + 720); assert.deepEqual(p, { ago: 12, every: 10, slow: false });
  assert.equal(paceText(p), 'Last block: 12 minutes ago. Lately one comes every 10 minutes on average.');
  const mixed = [...every(100, 20), ...every(5, 25).map((x) => ({ time: x.time + 1e7 }))]; assert.equal(pace(mixed, end(mixed)).every, 5); // older ones don't count
});

test('slow only when it is far over the average', () => {
  const h = every(20), at = (m) => pace(h, end(h) + m * 60).slow; assert.deepEqual([at(60), at(80), at(81)], [false, false, true]);
  const fast = every(2); assert.deepEqual([pace(fast, end(fast) + 29 * 60).slow, pace(fast, end(fast) + 31 * 60).slow], [false, true]);
  assert.match(paceText(pace(h, end(h) + 7200)), /^Last block: 2 h ago\. .* This one takes long/);
});

test('few blocks, clocks that are off, newer blocks elsewhere, no connection', () => {
  const few = every(10, 24); assert.deepEqual(pace(few, end(few)), { ago: 0, every: null, slow: false }); assert.equal(paceText(pace(few, end(few))), 'Last block: less than a minute ago.');
  const h = every(10); assert.equal(pace(h, end(h) - 600).ago, 0);
  const same = every(0); assert.match(paceText(pace(same, end(same))), /every 1 minute on average/);
  const late = pace(h, end(h) + 36000); assert.equal(paceText(late, { behind: true }), 'Newer blocks are on their way here.');
  assert.equal(paceText(late, { unsure: true }), 'Last block seen here: 10 h ago. Lately one comes every 10 minutes on average.');
});

test('durations', () => assert.deepEqual([0.4, 1, 59.4, 59.6, 90, 600, 2880, 4400].map(duration), ['less than a minute', '1 minute', '59 minutes', '1 h', '1 h 30 min', '10 h', '2 days', '3 days']));
