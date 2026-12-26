// Payments over Nostr, against a stand-in relay (a global WebSocket).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paymentEvent, paymentsIn, post, listen } from '../src/nostr-tx.js';

const M = '46495645', PAY = 'ab'.repeat(60);
const fake = { utils: { randomPrivateKey: () => new Uint8Array(32).fill(1) }, getPublicKey: () => new Uint8Array(32).fill(2), sign: () => new Uint8Array(64) };
const relay = (answer) => { globalThis.WebSocket = class { constructor(url) { this.url = url; queueMicrotask(() => this.onopen?.()); } send(s) { answer(this, JSON.parse(s)); } close() { this.closed = true; } say(...a) { queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(a) })); } }; };

test('an event carries the payment for its network only', async () => {
  const e = await paymentEvent(M, PAY, fake);
  assert.equal(e.kind, 28333);
  assert.deepEqual(paymentsIn(M, e), [PAY]);
  assert.deepEqual(paymentsIn('f9beb4d9', e), []);
});

test('anything malformed is ignored', () => {
  const ev = (...tags) => ({ kind: 28333, tags });
  for (const e of [null, {}, { kind: 1, tags: [['magic', M], ['transactions', 'ab']] }, ev(), ev(['transactions', 'ab']), ev(null, ['magic', M]), { kind: 28333, tags: 'x' },
    ev(['magic', M], ['transactions', 'abc', 'abcd', 'XY', 5, '', 'ab'.repeat(400001)])]) assert.deepEqual(paymentsIn(M, e), []);
});

test('post: only a yes for this event counts', async () => {
  const e = await paymentEvent(M, PAY, fake);
  relay((ws) => { ws.say('OK', 'other', true); ws.say('OK', e.id, true, ''); }); assert.equal(await post('r', e), true);
  relay((ws) => ws.say('OK', e.id, false, 'blocked')); assert.equal(await post('r', e), false);
  relay(() => {}); assert.equal(await post('r', e, 10), false);
  relay((ws) => ws.onclose()); assert.equal(await post('r', e), false);
});

test('listen: passes events on, and comes back after a lost connection', async () => {
  const got = []; let opened = 0;
  relay((ws) => { if (++opened > 2) return; ws.say('EOSE', 'pay'); ws.say('EVENT', 'pay', opened); setTimeout(() => ws.onclose(), 1); });
  const stop = listen('r', (e) => got.push(e), { first: 2 });
  await new Promise((r) => setTimeout(r, 60));
  stop();
  assert.deepEqual(got, [1, 2]);
  assert.equal(opened, 3);
});
