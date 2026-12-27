// Payments over Nostr, against a stand-in relay (a global WebSocket).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paymentEvent, paymentsIn, post, listen, hashOf, replyEvent, replyIn } from '../src/nostr-tx.js';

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

test('replies: read back, and only fresh ones of the known key for this network', async () => {
  const key = 'aa'.repeat(32), now = Math.floor(Date.now() / 1000), hash = await hashOf(PAY);
  assert.equal(await hashOf('616263'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'); // sha256('abc')
  assert.deepEqual(replyIn(M, key, replyEvent(M, hash, true, '', key, now)), { hash, ok: true, why: '', at: now });
  assert.deepEqual(replyIn(M, key, replyEvent(M, hash, false, 'x'.repeat(500), key, now)), { hash, ok: false, why: 'x'.repeat(100), at: now });
  const good = replyEvent(M, hash, true, '', key, now);
  for (const bad of [null, {}, { ...good, kind: 1 }, { ...good, pubkey: 'bb'.repeat(32) }, { ...good, tags: 5 }, { ...good, tags: [['magic', M], ['x', hash], ['status', 'maybe']] }, { ...good, created_at: now - 700 }, { ...good, created_at: now + 700 }, { ...good, created_at: 'x' }]) assert.equal(replyIn(M, key, bad), null);
  assert.equal(replyIn('f9beb4d9', key, good), null);
  for (const none of [null, undefined]) assert.equal(replyIn(M, none, { ...good, pubkey: none }), null);
});

test('listen: .send posts on the open connection, and is quiet without one', async () => {
  const sent = [];
  relay((ws, m) => { sent.push(m[0]); if (m[0] === 'REQ') ws.say('EOSE', 'pay'); });
  const l = listen('r', () => {}); l.send({ id: 1 }); await new Promise((r) => setTimeout(r, 10)); l.send({ id: 2 }); l();
  assert.deepEqual(sent, ['REQ', 'EVENT']);
});

test('listen: odd messages are left alone, and the next good one is heard', async () => {
  const { WebSocket } = globalThis, none = { toString: 1, valueOf: 1 }, got = []; let ws;
  globalThis.WebSocket = class { constructor() { ws = this; } send() {} close() {} };
  const stop = listen('r', (e) => got.push(`${e.id}`));
  try {
    for (const a of [null, 5, [], ['EVENT'], ['EVENT', 'pay', null], ['EVENT', 'pay', { id: none }], ['OK', 'x', false, none], ['OK', 'x', false], ['EVENT', 'pay', { id: 'good' }]]) ws.onmessage({ data: JSON.stringify(a) });
    assert.deepEqual(got, ['good']);
    ws.onmessage({ data: JSON.stringify(['CLOSED', 'pay', none]) });
  } finally { stop(); globalThis.WebSocket = WebSocket; }
});

test('replies: odd fields', () => {
  const none = { toString: 1, valueOf: 1 }, e = { ...replyEvent('46495645', 'ab', false, 'why', 'us', 1000) };
  assert.equal(replyIn('46495645', 'us', { ...e, content: none }, 1000).why, '');
  assert.equal(replyIn('46495645', 'us', { ...e, created_at: none }, 1000), null);
});
