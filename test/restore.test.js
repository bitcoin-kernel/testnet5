// restore(block) puts back blocks that were checked before (a wallet opened again).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { k, genesis, miner, same } from './helpers/regtest.js';
import { Chain } from '../src/chain.js';

const next = (c, o = {}) => miner.mine({ prevHash: c.tip, height: c.height + 1, bits: 0x207fffff, time: c.headers.at(-1).time + 600, scriptPubKey: '51', ...o }).block;
const spend = (c, h) => ({ version: 2, lockTime: 0, outputs: [{ value: 50e8 - 1000, scriptPubKey: '51' }],
  inputs: [{ prevout: { txid: k.codec.txid(c.blocks[h].transactions[0]), vout: 0 }, scriptSig: '', sequence: 0xffffffff }] });
const start = () => { const c = new Chain(k); c.setGenesis(genesis); return c; };
const build = () => { const c = start(); for (let i = 0; i < 101; i++) c.connect(next(c)); c.connect(next(c, { transactions: [spend(c, 1)], fees: 1000 })); return c; };

test('the chain comes out the same, and goes on the same', () => {
  const a = build(), b = start(); for (const x of a.blocks.slice(1)) b.restore(x); same(a, b);
  const more = next(a, { transactions: [spend(a, 2)], fees: 1000 }); a.connect(more); b.connect(more); same(a, b);
  a.truncate(100); b.truncate(100); same(a, b);
});

test('a block that was changed or is out of place is refused', () => {
  const a = build(), b = start(), [, one, two] = a.blocks;
  assert.throws(() => b.restore(two), /not the one/);
  assert.throws(() => b.restore({ ...one, transactions: two.transactions }), /not the one/);
  assert.equal(b.height, 0); b.restore(one); assert.equal(b.height, 1);
});
