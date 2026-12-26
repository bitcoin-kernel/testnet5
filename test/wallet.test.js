// The wallet's view of an address, on real mined regtest blocks: rewards, their 100-block wait, spends, reorgs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { k, genesis, hash, miner, mine } from './helpers/regtest.js';
import { Chain } from '../src/chain.js';
import { walletView, coinsText, parseCoins, requestText, parseRequest, MATURITY } from '../src/wallet.js';

const REWARD = 50e8;
// these scripts have no address, so the chain here uses the script itself as one
const MINE = '5151', OTHER = '5152';
class Named extends Chain { addressOf(spk) { return spk; } }
const build = (blocks) => { const c = new Named(k); blocks.forEach((b, i) => (i ? c.connect(b) : c.setGenesis(b))); return c; };
const view = (c, spk = MINE, o) => walletView(c, spk, spk, o);

// block `at` on `base` that also spends the reward of block 1: `keep` back to us, the rest (less 1,000 sats) to OTHER
function spendAt(base, keep) {
  const prev = base.at(-1), txid = k.codec.txid(base[1].transactions[0]);
  const tx = { version: 2, inputs: [{ prevout: { txid, vout: 0 }, scriptSig: '', sequence: 0xffffffff }],
    outputs: [{ value: keep, scriptPubKey: MINE }, { value: REWARD - keep - 1000, scriptPubKey: OTHER }], lockTime: 0 };
  return [...base, miner.mine({ prevHash: hash(prev), height: base.length, bits: 0x207fffff, time: prev.header.time + 600, scriptPubKey: '5153', transactions: [tx], fees: 1000 }).block];
}

test('an address nobody has used is empty', () => {
  assert.deepEqual(view(build([genesis]), '5159'), { value: 0, spendable: 0, coins: 0, txs: 0, history: [] });
});

test('a reward counts at once and is spendable with 100 blocks on top', () => {
  const blocks = mine(mine([genesis], 1, '51'), MATURITY, '52');
  const c = build(blocks.slice(0, -1));
  assert.deepEqual([view(c).value, view(c).spendable, view(c).history[0].wait], [REWARD, 0, 1]);
  c.connect(blocks.at(-1));
  assert.deepEqual([view(c).value, view(c).spendable, view(c).history[0].wait], [REWARD, REWARD, 0]);
});

test('a spend shows what left, with the change counted back in, and a reorg undoes it', () => {
  const base = mine(mine([genesis], 1, '51'), MATURITY, '52'), blocks = spendAt(base, 20e8);
  const c = build(blocks), v = view(c);
  assert.deepEqual([v.value, v.spendable, v.coins, v.txs], [20e8, 20e8, 1, 2]);
  assert.deepEqual(v.history.map((h) => [h.height, h.delta, h.coinbase]), [[102, 20e8 - REWARD, false], [1, REWARD, true]]);
  assert.equal(v.history.reduce((s, h) => s + h.delta, 0), v.value);
  assert.deepEqual([v.history[0].others.length, v.history[1].others], [1, []]); // who was paid; a block reward comes from nobody
  assert.equal(view(c, OTHER, { limit: 1e9 }).history[0].delta, 30e8 - 1000);
  c.truncate(101);
  assert.deepEqual([view(c).value, view(c).txs], [REWARD, 1]);
});

test('a coin that arrives and leaves in the same block: both show, and a reorg forgets both', () => {
  const base = mine(mine([genesis], 1, '51'), MATURITY, '52'), prev = base.at(-1);
  const pay = (txid, value, scriptPubKey) => ({ version: 2, inputs: [{ prevout: { txid, vout: 0 }, scriptSig: '', sequence: 0xffffffff }], outputs: [{ value, scriptPubKey }], lockTime: 0 });
  const a = pay(k.codec.txid(base[1].transactions[0]), REWARD - 1000, '5154'), b = pay(k.codec.txid(a), REWARD - 2000, OTHER);
  const c = build(base), before = new Map(c.byAddr);
  c.connect(miner.mine({ prevHash: hash(prev), height: base.length, bits: 0x207fffff, time: prev.header.time + 600, scriptPubKey: '5153', transactions: [a, b], fees: 2000 }).block);
  const v = view(c, '5154');
  assert.deepEqual([v.value, v.coins, v.history.map((h) => h.delta)], [0, 0, [1000 - REWARD, REWARD - 1000]]);
  assert.equal(c.spentBy.get(`${k.codec.txid(a)}:0`).txid, k.codec.txid(b));
  c.truncate(base.length - 1);
  assert.deepEqual([view(c, '5154').txs, c.spentBy.size], [0, 0]);
  assert.deepEqual([...c.byAddr.keys()].sort(), [...before.keys()].sort());
});

test('the history is newest first and cut at the limit; the balance is not', () => {
  const v = view(build(mine([genesis], 8, '51')), MINE, { limit: 3 });
  assert.deepEqual([v.history.map((h) => h.height), v.txs, v.value], [[8, 7, 6], 8, 8 * REWARD]);
});

test('amounts are written exactly', () => {
  assert.deepEqual([0, 1, -1, 1e8, 150000000, -2999999000, 21e14].map(coinsText), ['0', '0.00000001', '-0.00000001', '1', '1.5', '-29.99999', '21,000,000']);
});

test('payment requests: written and read back, and nothing half understood', () => {
  const a = 'tb1phf2wag3s805jz92a7yxpt2nh7vpk89rj0mscnrx9rzlatwr798xqlk2w2w';
  assert.equal(requestText(a, 40000000), `bitcoin:${a}?amount=0.4`); assert.equal(requestText(a, null), `bitcoin:${a}`);
  for (const sats of [1, 40000000, 123456789012, 2099999999999999, null]) assert.deepEqual(parseRequest(requestText(a, sats)), { to: a, sats });
  assert.deepEqual(parseRequest(`BITCOIN:${a.toUpperCase()}?amount=1.50&label=Rent%20%26%20more`), { to: a, sats: 150000000 });
  assert.equal(parseCoins(coinsText(123400000000).replaceAll(',', '')), 123400000000); // how the page fills in the form
  for (const [amount, sats] of [['.5', 5e7], ['1.', 1e8], ['1000', 1e11]]) assert.equal(parseRequest(`bitcoin:${a}?amount=${amount}`).sats, sats);
  assert.equal(parseRequest(`BITCOIN:${a.toUpperCase()}?AMOUNT=2`).sats, 2e8);
  assert.equal(parseRequest(`bitcoin:${a}?label=A%26amount%3D5&amount=1`).sats, 1e8);
  for (const bad of ['', a, `bitcoin:${a}?amount=1&amount=2`, `bitcoin:${a}?amount=.`, 'send', `bitcoin:${a}?amount=1,5`, `bitcoin:${a}?amount=-1`, `bitcoin:${a}?amount=1e3`, `bitcoin:${a}?amount=`, `bitcoin:${a}?amount=0.123456789`, `bitcoin:${a}?req-pin=1`, 'bitcoin:?amount=1', `javascript:${a}`, `bitcoin:${a}<b>`]) assert.equal(parseRequest(bad), null, bad);
});
