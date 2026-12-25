// Rules the engine skips when it can't look something up. This node holds the whole coin set, so a skip
// must never let a block through: missing coins, time-based relative locks, a stripped coinbase witness.
import assert from 'node:assert/strict';
import { k, genesis, hash, mine, peer, run } from './helpers/regtest.js';

const base = mine([genesis], 102, '51');
const id = (tx) => k.codec.txid(tx), cb = (h) => base[h].transactions[0];
const tx = (txid, value, sequence = 0xffffffff) => ({ version: 2, inputs: [{ prevout: { txid, vout: 0 }, scriptSig: '', sequence }], outputs: [{ value, scriptPubKey: '5151' }, { value: 0, scriptPubKey: '6a' + '20' + 'ab'.repeat(32) }], lockTime: 0 });
const withTx = (chain, ...transactions) => mine(chain, 1, '51', { at: chain.length, with: { transactions } });
const refused = async (n, chain, why) => { await assert.rejects(n.from(peer('a', chain)), why); n.is(base); };

run('a coin that never existed', base, (n) => refused(n, withTx(base, tx('ee'.repeat(32), 1000)), /inputs-missingorspent/));
run('such a block cannot pay its miner extra', base, (n) => refused(n,
  mine(base, 1, '51', { at: base.length, with: { transactions: [tx('ee'.repeat(32), 1000)], fees: 9e14 } }), /inputs-missingorspent/));
run('a coin that an earlier block spent', base, async (n) => {
  const a = withTx(base, tx(id(cb(1)), 1000)); await n.from(peer('a', a)); n.is(a);
});
run('a coin that an earlier block spent, spent again', base, async (n) => {
  const a = withTx(base, tx(id(cb(1)), 1000)), b = withTx(a, tx(id(cb(1)), 2000));
  await assert.rejects(n.from(peer('a', b)), /inputs-missingorspent/); n.is(a);
});

// Blocks are 600 s apart. The coin is from height 1, so its time is genesis's. The next block (103) sees
// a median time of height 97: 97 * 600 = 58200 s later, which is 113 whole units of 512 s.
const TIME = 0x00400000;
run('a time lock that has passed', base, async (n) => { const b = withTx(base, tx(id(cb(1)), 1000, TIME | 113)); await n.from(peer('a', b)); n.is(b); });
run('a time lock one unit too long', base, (n) => refused(n, withTx(base, tx(id(cb(1)), 1000, TIME | 114)), /nonfinal/));
run('a time lock on a coin from the same block', base, (n) => {
  const a = tx(id(cb(1)), 1000); return refused(n, withTx(base, a, tx(id(a), 500, TIME | 1)), /nonfinal/);
});

const segwit = () => { // a block that commits to witness data, with only the coinbase's witness
  const at = base.length, commit = '6a24aa21a9ed' + 'e2f61c3f71d1defd3fa999dfa36953755c690689799962b48bebd836974e8cf9';
  const bl = structuredClone(mine(base, 1, '51').at(-1)); // the commitment for a block with only a coinbase
  bl.transactions[0].outputs.push({ value: 0, scriptPubKey: commit }); bl.transactions[0].witness = [['0'.repeat(64)]];
  bl.header.merkleRoot = k.codec.merkleRoot([id(bl.transactions[0])]);
  for (bl.header.nonce = 0; BigInt('0x' + k.codec.blockHash(bl.header)) > BigInt('0x' + k.params.powLimit); bl.header.nonce++);
  assert.equal(at, base.length); return bl;
};
run('a coinbase witness is kept', base, async (n) => { const b = [...base, segwit()]; await n.from(peer('a', b)); n.is(b); });
run('a block whose coinbase witness was stripped', base, (n) => {
  const bl = segwit(), bare = structuredClone(bl); delete bare.transactions[0].witness;
  assert.equal(hash(bare), hash(bl)); return refused(n, [...base, bare], /witness/);
});
run('a header three hours in the future is refused for now, and only a short rest for the peer', base, async (n) => {
  const late = structuredClone(mine(base, 1, '51').at(-1)); late.header.time = Math.floor(Date.now() / 1000) + 10800;
  for (late.header.nonce = 0; BigInt('0x' + k.codec.blockHash(late.header)) > BigInt('0x' + k.params.powLimit); late.header.nonce++);
  await assert.rejects(n.from(peer('a', [...base, late])), /refused for now/); n.is(base);
  assert.ok(n.net.barred.get('a') < Date.now() + 61000);
});
