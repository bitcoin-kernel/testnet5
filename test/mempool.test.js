// The mempool re-check after a block: it ends, keeps what is still valid, drops what a block spent,
// and of two pool transactions spending the same coin keeps only the first. (It used to loop forever
// once the pool held a valid transaction: deleting and re-adding keys while iterating a live Map.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Net } from '../src/net.js';
import { k as real, mine, genesis, node } from './helpers/regtest.js';

const k = { params: { port: 18353 }, blocks: { validateTransaction: () => ({ ok: true }) } };
const coin = (value) => ({ output: { value } });
const tx = (prev, value) => ({ inputs: [{ prevout: { txid: prev, vout: 0 } }], outputs: [{ value }] });

test('recheck ends and keeps only what is still spendable', () => {
  const chain = { utxo: new Map([['a:0', coin(100)], ['b:0', coin(100)]]) };
  const net = new Net(k, chain, { peers: [], log: () => {} });
  net.mempool.set('t1', tx('a', 90));
  net.mempool.set('t2', tx('b', 90));
  net.mempool.set('t3', tx('c', 90)); // its coin is gone
  net.recheck();
  assert.deepEqual([...net.mempool.keys()], ['t1', 't2']);
});

test('broadcast: an error without peers; a transaction already in the pool goes out again; a rival is refused', () => {
  const chain = { utxo: new Map([['a:0', coin(100)]]) }, out = [];
  const net = new Net({ ...k, codec: { txid: (t) => t.id, txVsize: () => 100 }, blocks: { ...k.blocks, scriptFlags: () => null }, interpreter: { verifyInput: () => ({ ok: true }) } }, chain, { peers: [], log: () => {} });
  const one = { id: 't1', ...tx('a', 90) };
  assert.throws(() => net.broadcast(one), /no peers/); assert.equal(net.mempool.size, 0);
  net.peers.set('p', { send: (cmd, t) => out.push(`${cmd} ${t.id}`) });
  assert.equal(net.broadcast(one), 't1'); assert.equal(net.broadcast(one), 't1');
  assert.deepEqual(out, ['tx t1', 'tx t1']);
  net.peers.clear(); assert.equal(net.broadcast(one), 't1'); // it has it, peers or not
  chain.txAt = new Map([['t9', {}]]); assert.equal(net.broadcast({ id: 't9', ...tx('gone', 1) }), 't9'); assert.ok(!net.mempool.has('t9')); // mined
  net.peers.set('p', { send: () => {} });
  assert.throws(() => net.broadcast({ id: 't2', ...tx('a', 80) }), /conflicts/);
});

test('recheck keeps the first of two spends of one coin', () => {
  const chain = { utxo: new Map([['a:0', coin(100)]]) };
  const net = new Net(k, chain, { peers: [], log: () => {} });
  net.mempool.set('t1', tx('a', 90));
  net.mempool.set('t2', tx('a', 80));
  net.recheck();
  assert.deepEqual([...net.mempool.keys()], ['t1']);
});

test('what comes in needs valid signatures, a fee and a sane size: a forgery cannot hold up a coin', () => {
  const key = '5120' + '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'; // a Taproot coin, not ours
  const chain = [...mine([genesis], 1, '51')], n = node([...chain, ...mine(chain, 1, '', { at: 2, with: { scriptPubKey: key } }).slice(2)]);
  try {
    n.net.peers.set('p', { send() {} });
    const pay = (height, out, witness = []) => ({ version: 2, lockTime: 0, witness: [witness], outputs: [{ value: 50e8 - 1000, scriptPubKey: '0014' + 'ab'.repeat(20), ...out }],
      inputs: [{ prevout: { txid: real.codec.txid(n.chain.blocks[height].transactions[0]), vout: 0 }, scriptSig: '', sequence: 0xffffffff }] });
    for (const w of [[], ['01'.repeat(64)]]) assert.throws(() => n.net.broadcast(pay(2, {}, w)), /signature/);
    assert.throws(() => n.net.broadcast(pay(1, { value: 50e8 })), /fee/);
    assert.throws(() => n.net.broadcast(pay(1, { scriptPubKey: '6a' + '00'.repeat(100000) })), /large/);
    assert.equal(n.net.mempool.size, 0);
    n.net.broadcast(pay(1)); // its script is OP_1 OP_1: anyone may spend it
    assert.equal(n.net.mempool.size, 1);
  } finally { n.done(); }
});
