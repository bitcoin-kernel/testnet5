// Payments from a Taproot address on regtest blocks: every one made here is mined into a block the engine accepts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressToScript } from '@bitcoin-desktop/schema/codec/script.js';
import { publicKeyFromPrivate, N } from '@bitcoin-desktop/schema/codec/secp256k1.js';
import { taggedHash, hexToBytes, bytesToHex } from '@bitcoin-desktop/schema/codec/hash.js';
import { k, genesis, hash, miner } from './helpers/regtest.js';
import { Chain } from '../src/chain.js';
import { walletView, coinsOf, parseCoins } from '../src/wallet.js';
import { planPayment, signPayment, stillWaiting, paymentTo, weightOf, dustOf } from '../src/send.js';

// a plain BIP340 signer for the tests (fixed nonces: never for real keys)
const big = (b) => BigInt('0x' + bytesToHex(b)), bytes = (n) => hexToBytes(n.toString(16).padStart(64, '0'));
const even = (d) => { const P = publicKeyFromPrivate(bytes(d)); return P[0] === 2 ? [d, P.slice(1)] : [N - d, P.slice(1)]; };
const sign = (msg, priv) => {
  const [d, P] = even(BigInt('0x' + priv)), [r, R] = even(big(taggedHash('test/nonce', bytes(d), msg)) % N);
  const e = big(taggedHash('BIP0340/challenge', R, P, msg)) % N;
  return Uint8Array.from([...R, ...bytes((r + e * d) % N)]);
};
const wallet = (priv) => { const script = '5120' + bytesToHex(publicKeyFromPrivate(hexToBytes(priv)).slice(1)); return { priv, script, address: k.script.classify(script).address }; };
const me = wallet('07'.repeat(32)), you = wallet('09'.repeat(32));
const COIN = 1e8;

const add = (c, o) => c.connect(miner.mine({ prevHash: c.tip, height: c.height + 1, bits: 0x207fffff, time: c.headers.at(-1).time + 600, scriptPubKey: '5152', ...o }).block);
// a chain where `me` has `n` spendable rewards of 50 coins
function rich(n) {
  const c = new Chain(k); c.setGenesis(genesis);
  for (let i = 0; i < n; i++) add(c, { scriptPubKey: me.script });
  for (let i = 0; i < 100; i++) add(c, {});
  return c;
}
const plan = (c, o) => planPayment(c, { ...me, to: you.address, amount: COIN, rate: 2, ...o }, addressToScript);
const mineTx = (c, hex, fees) => add(c, { transactions: [k.codec.decode('Transaction', hex)], fees });
const value = (c, w) => walletView(c, w.address, w.script).value;

test('a payment: the engine takes it in a block, and both sides add up', async () => {
  const c = rich(2), p = plan(c), s = await signPayment(c, p, me.priv, sign);
  assert.equal(p.inputs.length, 1); assert.equal(p.amount + p.fee + p.change, 50 * COIN);
  assert.equal(p.fee, 2 * k.codec.txVsize(k.codec.decode('Transaction', s.hex)));
  mineTx(c, s.hex, p.fee);
  assert.deepEqual([value(c, you), value(c, me)], [COIN, 99 * COIN - p.fee]);
});

test('every address type can be paid; others are refused', async () => {
  const c = rich(1), h20 = 'ab'.repeat(20), h32 = 'cd'.repeat(32);
  for (const spk of [`76a914${h20}88ac`, `a914${h20}87`, `0014${h20}`, `0020${h32}`]) {
    const p = plan(c, { to: k.script.classify(spk).address });
    assert.equal(p.outputs[0].scriptPubKey, spk); await signPayment(c, p, me.priv, sign);
  }
  for (const to of ['', 'nonsense', you.address.slice(0, -1) + 'q', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', k.script.classify('51024e73').address, k.script.classify('5220' + h32).address])
    assert.throws(() => plan(c, { to }), /not a testnet address/);
});

test('coins that are locked, waiting or too small to be worth it are left alone', () => {
  const c = rich(2), [a, b] = coinsOf(c, me.address, me.script);
  assert.equal(plan(c, { locked: new Set([a.key]) }).inputs[0].key, b.key);
  assert.throws(() => plan(c, { locked: new Set([a.key, b.key]) }), /still waiting to be mined/);
  assert.throws(() => plan(rich(0)), /nothing to spend yet/);
  add(c, { scriptPubKey: me.script });
  assert.throws(() => plan(c, { amount: 120 * COIN }), /most one payment can send now is 99\.9999/);
});

test('everything: no change, and nothing is left', async () => {
  const c = rich(3), p = plan(c, { amount: null }), s = await signPayment(c, p, me.priv, sign);
  assert.deepEqual([p.inputs.length, p.change, p.outputs.length], [3, 0, 1]);
  mineTx(c, s.hex, p.fee); assert.equal(value(c, me), 0); assert.equal(value(c, you), 150 * COIN - p.fee);
  // the most it offers can really be sent, and one sat more can't
  const d = rich(3); assert.equal(plan(d, { amount: p.amount }).change, 0); assert.throws(() => plan(d, { amount: p.amount + 1 }), /most one payment/);
});

test('change too small to relay goes to the fee', () => {
  const c = rich(1), two = Math.ceil(weightOf(1, [you.script, me.script]) / 4) * 2, amount = (left) => 50 * COIN - two - left;
  assert.equal(dustOf(me.script), 330);
  assert.deepEqual([plan(c, { amount: amount(330) }).change, plan(c, { amount: amount(329) }).change], [330, 0]);
  assert.equal(plan(c, { amount: amount(329) }).fee, two + 329);
});

test('small change that goes to the fee is allowed at the highest rate too', async () => {
  const c = rich(1), rate = 500, amount = 50 * COIN - Math.ceil(weightOf(1, [you.script, me.script]) / 4) * rate - 329;
  const p = plan(c, { rate, amount }); assert.equal(p.change, 0); await signPayment(c, p, me.priv, sign);
});

test('bad amounts and fee rates are refused', () => {
  const c = rich(1);
  for (const amount of [0, 329, -5, 1.5, NaN]) assert.throws(() => plan(c, { amount }), /smallest payment/);
  for (const rate of [0, 501, NaN]) assert.throws(() => plan(c, { rate }), /fee rate/);
});

test('a bad signature, another key, a changed fee or a spent coin never gets out', async () => {
  const c = rich(1), p = plan(c);
  await assert.rejects(signPayment(c, p, you.priv, sign), /refused the signature/);
  await assert.rejects(signPayment(c, p, me.priv, (m, d) => sign(m, d).with(40, 1).with(41, 1)), /refused the signature/);
  await assert.rejects(signPayment(c, { ...p, fee: p.fee + 1 }, me.priv, sign), /fee/);
  const s = await signPayment(c, p, me.priv, sign);
  mineTx(c, s.hex, p.fee); await assert.rejects(signPayment(c, p, me.priv, sign), /spent in the meantime/);
});

test('a payment waits until it is mined, or until its coin is spent another way', async () => {
  const c = rich(1), p = plan(c), s = await signPayment(c, p, me.priv, sign), other = plan(c, { amount: 2 * COIN });
  const sent = [{ txid: s.txid, inputs: p.inputs.map((i) => i.key) }];
  assert.equal(stillWaiting(c, sent).length, 1);
  const behind = new Chain(k); behind.setGenesis(genesis); assert.equal(stillWaiting(behind, sent).length, 1); // a tab that lacks the coin's block
  mineTx(c, s.hex, p.fee); assert.equal(stillWaiting(c, sent).length, 0);
  c.truncate(c.height - 1); assert.equal(stillWaiting(c, sent).length, 1);
  mineTx(c, (await signPayment(c, other, me.priv, sign)).hex, other.fee); assert.equal(stillWaiting(c, sent).length, 0);
});

test('typed amounts', () => {
  assert.deepEqual(['1', '1.5', '.00000001', '19,542.60292491', '0', '1,5', '0,50', '1,500', '1,50.5', '', '.', '1.123456789', '-1', '1e3', 'x'].map(parseCoins),
    [1e8, 15e7, 1, 1954260292491, 0, null, null, null, null, null, null, null, null, null, null]);
});

test('a payment on its way in: shown only when it could be mined, and only to who gets it', async () => {
  const c = rich(2), p = plan(c), { txid, hex } = await signPayment(c, p, me.priv, sign), tx = k.codec.decode('Transaction', hex);
  const as = (change) => { const t = structuredClone(tx); change(t); return bytesToHex(k.codec.encode('Transaction', t)); }, to = (h, w = you) => paymentTo(c, h, w.script);
  assert.deepEqual(to(hex), { txid, amount: COIN, inputs: p.inputs.map((i) => i.key), from: [me.address] });
  assert.equal(to(hex, me), null); // its change is not a payment
  assert.equal(to(hex, wallet('0b'.repeat(32))), null);
  assert.equal(to(as((t) => { t.outputs[0].value += 1; })), null); // the signature is for another amount
  assert.equal(to(as((t) => { t.witness[0] = []; })), null);
  assert.equal(to(as((t) => { t.inputs[0].prevout.txid = 'ab'.repeat(32); })), null); // no such coin
  for (const junk of ['', 'zz', 'ab'.repeat(70), hex.slice(0, -2), hex + '00']) assert.equal(to(junk), null, junk);
  mineTx(c, hex, p.fee); assert.equal(to(hex), null); // in a block: the history has it now
});

test('a payment on its way in that no block can take yet, or that is slow to check, is not shown', async () => {
  const c = rich(1), p = plan(c), to = (h) => paymentTo(c, h, you.script);
  const signed = async (change, chain = c) => { // the same payment with one thing changed, then signed again
    const t = k.codec.decode('Transaction', (await signPayment(c, p, me.priv, sign)).hex); change(t);
    const coins = t.inputs.map((i) => chain.utxo.get(`${i.prevout.txid}:${i.prevout.vout}`).output);
    t.witness = t.inputs.map((_, i) => [bytesToHex(sign(k.interpreter.sighashTaproot(t, i, coins, 0, { cache: {} }), me.priv))]);
    return bytesToHex(k.codec.encode('Transaction', t));
  };
  assert.ok(to(await signed(() => {}))); assert.ok(to(await signed((t) => { t.lockTime = c.height; })));
  for (const at of [c.height + 1, 4102444800]) assert.equal(to(await signed((t) => { t.lockTime = at; })), null);
  assert.equal(to(await signed((t) => { t.inputs[0].sequence = 60000; })), null);
  add(c, { scriptPubKey: me.script }); const young = [...c.utxo.values()].find((x) => x.height === c.height).outpoint; // a reward one block old
  assert.equal(to(await signed((t) => { t.inputs[0].prevout = young; })), null);
  assert.equal(to((await signed(() => {})).padEnd(10002, '0')), null);
});
