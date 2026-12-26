// connect(block, { scripts: false }) leaves out scripts and signatures, and nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { k, genesis, miner, same } from './helpers/regtest.js';
import { Chain } from '../src/chain.js';

const REWARD = 50e8;
const build = () => { const c = new Chain(k); c.setGenesis(genesis); for (let i = 0; i < 101; i++) c.connect(next(c, { scriptPubKey: '00' })); return c; }; // `00`: nobody can spend it
const next = (c, o = {}) => miner.mine({ prevHash: c.tip, height: c.height + 1, bits: 0x207fffff, time: c.headers.at(-1).time + 600, scriptPubKey: '51', ...o }).block;
const spend = (c, value = REWARD - 1000, h = 1) => ({ version: 2, lockTime: 0, outputs: [{ value, scriptPubKey: '51' }],
  inputs: [{ prevout: { txid: k.codec.txid(c.blocks[h].transactions[0]), vout: 0 }, scriptSig: '', sequence: 0xffffffff }] });

test('only a script that fails is let through, and the next block is checked in full', () => {
  const c = build(), bad = next(c, { transactions: [spend(c)], fees: 1000 });
  assert.throws(() => c.connect(bad), /script/i);
  c.connect(bad, { scripts: false }); assert.equal(c.height, 102);
  assert.throws(() => c.connect(next(c, { transactions: [spend(c, REWARD - 1000, 2)], fees: 1000 })), /script/i);
});

test('every other rule still counts', () => {
  const c = build(), refused = (o, why) => assert.throws(() => c.connect(next(c, o), { scripts: false }), why);
  refused({ transactions: [spend(c, REWARD + 1)] }, /invalid/);                    // makes coins from nothing
  refused({ transactions: [spend(c), spend(c, REWARD - 2000)], fees: 0 }, /invalid/); // spends a coin twice
  refused({ transactions: [spend(c, REWARD - 1000, 50)], fees: 0 }, /invalid/);    // a reward that is too young
  refused({ fees: 1 }, /invalid/);                                                 // the miner takes too much
  const b = next(c); assert.throws(() => c.connect({ ...b, header: { ...b.header, bits: 0x1d00ffff } }, { scripts: false }), /invalid/); // no work
  assert.equal(c.height, 101);
});

test('a refused block leaves the checker in place', () => {
  const c = build(); assert.throws(() => c.connect(next(c, { fees: 1 }), { scripts: false })); assert.ok(k.blocks.interpreter);
});

test('the coins and indexes come out the same either way', () => {
  const a = build(), b = new Chain(k); b.setGenesis(genesis); for (const x of a.blocks.slice(1)) b.connect(x, { scripts: false }); same(a, b);
});
