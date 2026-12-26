// What the wallet keeps, and payments on their way, without a page: src/wallet-store.js and src/payments.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyNostrEvent } from '@bitcoin-desktop/schema/codec/nostr.js';
import { addressToScript } from '@bitcoin-desktop/schema/codec/script.js';
import { k, genesis, miner } from './helpers/regtest.js';
import { sign, signEvent, pubkeyOf } from './helpers/sign.js';
import { Chain } from '../src/chain.js';
import { hashOf, replyEvent } from '../src/nostr-tx.js';
import { NETWORK } from '../src/network.js';
import { payments } from '../src/payments.js';
import { planPayment, signPayment } from '../src/send.js';
import { walletStore } from '../src/wallet-store.js';

const M = '46495645', KEY = '05'.repeat(32), HEX = 'ab'.repeat(60), now = Math.floor(Date.now() / 1000);
const memory = (start = {}) => { const m = new Map(Object.entries(start)); return { getItem: (key) => m.get(key) ?? null, setItem: (key, v) => m.set(key, String(v)) }; };
const schnorr = { utils: { randomPrivateKey: () => Uint8Array.from(Buffer.from('03'.repeat(32), 'hex')) }, getPublicKey: () => Uint8Array.from(Buffer.from(pubkeyOf('03'.repeat(32)), 'hex')), sign: (id) => sign(Uint8Array.from(Buffer.from(id, 'hex')), '03'.repeat(32)) };
const NET = { name: 'anynet', node: 'http://node', relays: ['a', 'b', 'c'], replyKey: pubkeyOf(KEY) };
// a store with one payment waiting, and what works on it
function setup() {
  const store = walletStore(memory(), 'anynet'); store.keepSent([{ txid: 'other' }, { txid: 't1', hex: HEX }]);
  return { store, reply: () => store.sent()[1].reply, pay: payments({ store, network: NET, magic: () => M, schnorr, verify: verifyNostrEvent }) };
}
const replyOf = async (ok, why, at = now, hex = HEX) => signEvent(replyEvent(M, await hashOf(hex), ok, why, '', at), KEY);

test('store: what is missing or damaged reads as not there', () => {
  const KEYS = walletStore(memory(), 'anynet').keys, s = walletStore(memory({ [KEYS.settings]: '{"rate":5,"saved":3}', [KEYS.sent]: 'x', [KEYS.people]: '[{"name":"Dana"},{"name":"Eli","address":"a","as":"a"}]', [KEYS.coming]: `[null,{"at":1,"inputs":[]},{"at":${Date.now()}},{"at":${Date.now()},"inputs":["i"]}]` }), 'anynet');
  assert.deepEqual(s.settings(), { full: false, via: 'nostr', rate: 5, notices: false, saved: [] });
  assert.deepEqual([s.sent(), s.people().map((p) => p.name), s.coming().length], [[], ['Eli'], 1]);
  s.set({ via: 'node' }); assert.deepEqual([s.settings().via, s.settings().rate], ['node', 5]);
});

test('store: each network has its own part, and testnet5 keeps the names that browsers already have', () => {
  assert.deepEqual(walletStore(memory(), NETWORK.name).keys, { chosen: 'testnet5-wallet-key', sent: 'testnet5-wallet-sent', coming: 'testnet5-wallet-coming', people: 'testnet5-wallet-people', settings: 'testnet5-wallet-settings' });
  const both = memory(), a = walletStore(both, 'a'), b = walletStore(both, 'b'); a.set({ rate: 9 }); a.keepSent([{ txid: 'x' }]);
  assert.deepEqual([a.settings().rate, a.sent().length, b.sent().length], [9, 1, 0]); assert.notEqual(b.settings().rate, 9);
});

test('a reply: only a signed one for a payment sent here; a yes always wins', async () => {
  const { pay, reply } = setup(), good = await replyOf(false, 'a fee');
  for (const bad of [{ ...good, content: 'changed' }, await replyOf(true, '', now, 'cd'.repeat(60)), signEvent({ ...good }, '06'.repeat(32)), { kind: 1 }]) assert.equal(await pay.answered(bad), null);
  assert.equal(reply(), undefined);
  assert.equal(await pay.answered(good), 't1'); assert.deepEqual(reply(), { ok: false, why: 'a fee', at: now });
  await pay.answered(await replyOf(false, 'newer', now + 2)); await pay.answered(await replyOf(false, 'older', now + 1)); assert.equal(reply().why, 'newer');
  await pay.answered(await replyOf(true, '', now + 2)); assert.equal(reply().ok, true); // in the same second
  await pay.answered(await replyOf(false, 'later', now + 5)); assert.equal(reply().ok, true);
});

test('through Nostr: how many relays took it, or what a node said meanwhile', async () => {
  const was = globalThis.WebSocket; let takes, during = () => {};
  globalThis.WebSocket = class { constructor(url) { this.url = url; queueMicrotask(() => this.onopen()); } async send(s) { await during(); const [, e] = JSON.parse(s); assert.ok(verifyNostrEvent(e)); this.onmessage?.({ data: JSON.stringify(['OK', e.id, takes.includes(this.url)]) }); } close() {} };
  const { pay, store } = setup(), p = store.sent()[1];
  takes = ['a', 'c']; assert.match((await pay.overNostr(p)).text, /^Handed to 2 of 3 /);
  takes = []; assert.match((await pay.overNostr(p)).text, /^No Nostr relay/);
  const no = await replyOf(false, 'too low'); during = () => pay.answered(no);
  assert.match((await pay.overNostr(p)).text, /refused it: too low/);
  const again = await pay.overNostr(p); assert.match(again.text, /^No Nostr relay/); assert.equal(again.before, now); // an old reply is not news
  globalThis.WebSocket = was;
});

test('to my own node: taken, already there, refused, or no answer', async () => {
  const { pay, store, reply } = setup(), p = store.sent()[1], was = globalThis.fetch;
  const node = (post, get) => { globalThis.fetch = async (url, o) => { if (!post) throw new Error('down'); return o.method === 'POST' ? new Response(post[1], { status: post[0] }) : new Response('', { status: get }); }; };
  try {
    node(null); assert.match(await pay.toOwnNode(p), /^No answer/);
    node([400, 'a bad fee'], 404); assert.equal(await pay.toOwnNode(p), 'Your node refused it: a bad fee'); assert.equal(reply(), undefined);
    node([400, 'conflict'], 200); assert.equal(await pay.toOwnNode(p), 'Your node already has it.'); assert.equal(reply().ok, true);
    node([200, 't1']); assert.match(await pay.toOwnNode(p), /^Your node has it/);
  } finally { globalThis.fetch = was; }
});

test('a payment heard of: kept once, and replaced by another one of the same coins', async () => {
  const wallet = (priv) => { const script = `5120${pubkeyOf(priv)}`; return { priv, script, address: k.script.classify(script).address }; }, from = wallet('07'.repeat(32)), to = wallet('09'.repeat(32));
  const chain = new Chain(k); chain.setGenesis(genesis);
  for (let i = 0; i < 101; i++) chain.connect(miner.mine({ prevHash: chain.tip, height: chain.height + 1, bits: 0x207fffff, time: chain.headers.at(-1).time + 600, scriptPubKey: from.script }).block);
  const made = async (amount) => (await signPayment(chain, planPayment(chain, { ...from, to: to.address, amount, rate: 2 }, addressToScript), from.priv, sign)).hex;
  const { pay, store } = setup(), owned = new Map([[to.script, to.address]]), one = await made(1e8), two = await made(2e8);
  assert.deepEqual(pay.incoming(chain, one, owned).map((p) => [p.to, p.amount, p.from, p.known]), [[to.address, 1e8, [from.address], false]]);
  assert.equal(pay.incoming(chain, one, owned)[0].known, true); assert.equal(store.coming().length, 1);
  pay.incoming(chain, two, owned); assert.deepEqual(store.coming().map((p) => p.amount), [2e8]);
  assert.deepEqual(pay.incoming(chain, HEX, owned), []);
  // one payment to two keys here: both are kept
  const other = wallet('0b'.repeat(32)), plan = planPayment(chain, { ...from, to: to.address, amount: 3e8, rate: 5 }, addressToScript);
  plan.outputs[0].value = 1e8; plan.outputs.push({ value: 2e8, scriptPubKey: other.script });
  pay.incoming(chain, (await signPayment(chain, plan, from.priv, sign)).hex, new Map([...owned, [other.script, other.address]]));
  assert.deepEqual(store.coming().map((p) => [p.to, p.amount]), [[to.address, 1e8], [other.address, 2e8]]);
});
