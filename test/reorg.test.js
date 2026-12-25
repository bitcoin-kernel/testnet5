// Switching chains, on real mined regtest blocks and a stand-in peer: the heavier valid branch is taken,
// and nothing a bad peer sends (fake work, an invalid block, missing blocks) costs us our own chain or file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKernel } from '@bitcoin-desktop/schema/codec/kernel.js';
import { Miner } from '@bitcoin-desktop/schema/codec/mine.js';
import { Chain } from '../src/chain.js';
import { Net } from '../src/net.js';
import { BlockFile } from '../src/store.js';

const load = async (p) => JSON.parse(await readFile(new URL(import.meta.resolve('@bitcoin-desktop/schema/' + p)), 'utf8'));
const k = createKernel({
  core: await load('schema/core.jsonld'), proof: await load('schema/proof.jsonld'), script: await load('schema/script.jsonld'),
  chain: await load('schema/chain.jsonld'), validate: await load('schema/validate.jsonld'), network: 'btc:regtest',
});
const miner = new Miner(k.codec, k.params);
const main = k.codec.decode('Block', (await load('test/vectors/genesis-block.json')).hex);
const genesis = { ...main, header: { ...main.header, time: 1296688602, bits: 0x207fffff, nonce: 2 } };
const seen = new WeakMap();
const hash = (b) => { let h = seen.get(b); if (!h) seen.set(b, h = k.codec.blockHash(b.header)); return h; };

// `n` blocks on top of `base` (heights from base.length); `tag` makes branches differ
function mine(base, n, tag, tweak = {}) {
  const out = [...base];
  for (let i = 0; i < n; i++) {
    const prev = out.at(-1), height = out.length;
    out.push(miner.mine({ prevHash: hash(prev), height, bits: 0x207fffff, time: prev.header.time + 600, scriptPubKey: '51' + tag, ...(height === tweak.at ? tweak.with : {}) }).block);
  }
  return out;
}

// a peer that serves `blocks` the way a node does: headers after the first locator hash it knows
const peer = (host, blocks, { withhold = new Set(), startHeight = blocks.length - 1 } = {}) => ({
  host, peerVersion: { startHeight }, asked: 0, closed: false,
  send(cmd, p) { if (cmd === 'getheaders') { this.rounds = (this.rounds ?? 0) + 1; assert.ok(this.rounds < 20, 'sync never ends'); } if (cmd === 'getheaders') this.loc = p.blockLocator; if (cmd === 'getdata') { this.want = p.items.map((i) => i.hash); this.asked += this.want.length; } },
  async waitFor() {
    const at = this.loc.map((h) => blocks.findIndex((b) => hash(b) === h)).find((i) => i >= 0) ?? 0;
    return { payload: { entries: blocks.slice(at + 1, at + 2001).map((b) => ({ header: b.header })) } };
  },
  async collect(_c, _n, { onItem }) {
    for (const h of this.want) { if (withhold.has(h)) throw new Error('collect timeout'); onItem({ payload: blocks.find((b) => hash(b) === h) }); }
  },
  close() { this.closed = true; },
});

// every index of two chains, whatever order it was filled in
const flat = (c) => JSON.stringify([c.utxo, c.txAt, c.spentBy, c.byHash, new Map([...c.byAddr].map(([a, t]) => [a, [...t].sort()]))]
  .map((m) => [...m].sort((a, b) => (a[0] < b[0] ? -1 : 1))));
const same = (a, b) => { assert.ok(flat(a) === flat(b), 'coins and indexes differ'); assert.equal(a.work, b.work); assert.deepEqual(a.undo.slice(1), b.undo.slice(1)); };

// a node already on `blocks`, with its block file
function node(blocks) {
  const dir = mkdtempSync(join(tmpdir(), 't5reorg-'));
  const store = new BlockFile(join(dir, 'blocks.bin')); store.load();
  const chain = new Chain(k);
  blocks.forEach((b, i) => { if (i) chain.connect(b); else chain.setGenesis(b); store.append(Buffer.from(k.codec.encode('Block', b))); });
  const net = new Net(k, chain, { peers: [], log: () => {}, store });
  const from = async (p) => { net.peers.set(p.host, p); return net.sync(); };
  const is = (want) => { // chain, coins and file all agree with `want`
    assert.equal(chain.tip, hash(want.at(-1)));
    assert.deepEqual(chain.hashes, want.map(hash));
    const ref = new Chain(k); want.forEach((b, i) => (i ? ref.connect(b) : ref.setGenesis(b)));
    same(chain, ref);
    store.close();
    assert.deepEqual(new BlockFile(store.path).load().map((r) => hash(k.codec.decode('Block', r.toString('hex')))), want.map(hash));
  };
  return { chain, net, from, is, done: () => rmSync(dir, { recursive: true }) };
}
const run = (name, blocks, fn) => test(name, async () => { const n = node(blocks); try { await fn(n); } finally { n.done(); } });

const ours = mine([genesis], 30, '51');

run('new blocks on our tip are added', ours, async (n) => {
  const longer = mine(ours, 3, '52'); await n.from(peer('a', longer)); n.is(longer);
});
run('a heavier branch is taken', ours, async (n) => {
  const b = mine(ours.slice(0, 29), 4, '52'); await n.from(peer('a', b)); n.is(b);
});
run('a branch that forks deep, between locator steps, is taken from the right place', ours, async (n) => {
  const b = mine(ours.slice(0, 14), 25, '52'); await n.from(peer('a', b)); n.is(b);
});
run('an equal or lighter branch is left alone, and its blocks are not downloaded', ours, async (n) => {
  const p = peer('a', mine(ours.slice(0, 29), 2, '52')); await n.from(p); n.is(ours); assert.equal(p.asked, 0);
});
run('headers that claim work they do not have: our chain stays, no download, the peer is dropped', ours, async (n) => {
  const b = mine(ours.slice(0, 29), 1, '52');
  b.push({ ...b.at(-1), header: { ...b.at(-1).header, prevBlockHash: hash(b.at(-1)), time: b.at(-1).header.time + 600, bits: 0x1a0fffff } });
  const p = peer('a', b);
  await assert.rejects(n.from(p), /header 30 .* invalid/); n.is(ours);
  assert.equal(p.asked, 0); assert.ok(p.closed); assert.equal(n.net.peers.size, 0); assert.ok(n.net.barred.get('a') > Date.now());
});
run('an invalid block in a heavier branch: our chain, coins and file stay, the peer is dropped', ours, async (n) => {
  const p = peer('a', mine(ours.slice(0, 29), 4, '52', { at: 30, with: { fees: 1 } })); // coinbase pays 1 sat too much
  await assert.rejects(n.from(p), /kept our chain/); n.is(ours); assert.ok(p.closed);
});
run('the valid part of a branch is kept when that part alone is heavier', ours, async (n) => {
  const b = mine(ours.slice(0, 29), 5, '52', { at: 33, with: { fees: 1 } });
  await assert.rejects(n.from(peer('a', b)), /block 33 .* invalid/); n.is(b.slice(0, 33));
});
run('a peer that announces a heavier branch but does not send its blocks: our chain stays', ours, async (n) => {
  const b = mine(ours.slice(0, 29), 4, '52');
  await assert.rejects(n.from(peer('a', b, { withhold: new Set([hash(b[31])]) })), /timeout/); n.is(ours);
});
run('headers we already have are read past, to a fork over 2000 blocks after the locator hash', mine([genesis], 8300, '51'), async (n) => {
  const b = mine(n.chain.blocks.slice(0, 6241), 2070, '52'), p = peer('a', b);
  const known = n.chain.locator().find((h) => b.some((x) => hash(x) === h));
  assert.ok(6240 - n.chain.byHash.get(known) > 2000, 'the locator must fall short'); // else this proves nothing
  await n.from(p); n.is(b);
});
run('a peer that repeats a full page of headers we have does not hold sync up', mine([genesis], 2100, '51'), async (n) => {
  const p = peer('a', n.chain.blocks), page = { payload: { entries: n.chain.blocks.slice(1, 2001).map((b) => ({ header: b.header })) } };
  p.waitFor = async () => page;
  await assert.rejects(n.from(p), /repeats headers/); assert.ok(p.closed); assert.equal(n.net.syncing, false);
});
run('a lighter branch is left alone', ours, async (n) => {
  const p = peer('a', mine(ours.slice(0, 27), 2, '52')); await n.from(p); n.is(ours); assert.equal(p.asked, 0);
});
run('a block that breaks the checks instead of failing them counts as invalid', ours, async (n) => {
  const b = mine(ours, 1, '52'), h = hash(b.at(-1)), p = peer('a', b);
  const collect = p.collect; p.collect = function (c, m, o) { return collect.call(this, c, m, { onItem: (x) => o.onItem({ payload: { ...x.payload, transactions: [] } }) }); };
  await assert.rejects(n.from(p)); n.is(ours); assert.ok(p.closed, h);
});
// two spends in one block, the second of a coin the first made (an anyone-can-spend script, so no keys)
const base = mine([genesis], 101, '51');
const coin = base[1].transactions[0], T = '51';
const spend = (txid, value) => ({ version: 2, inputs: [{ prevout: { txid, vout: 0 }, scriptSig: '', sequence: 0xffffffff }], outputs: [{ value, scriptPubKey: '0014' + 'ab'.repeat(20) }, { value: 1000, scriptPubKey: T + '51' }], lockTime: 0 });
const t1 = { ...spend(k.codec.txid(coin), coin.outputs[0].value - 1000) };
t1.outputs = [{ value: coin.outputs[0].value - 1000, scriptPubKey: '5151' }, { value: 1000, scriptPubKey: '0014' + 'cd'.repeat(20) }];
const t2 = spend(k.codec.txid(t1), t1.outputs[0].value - 1000);
const spent = mine(base, 1, '51', { at: 102, with: { transactions: [t1, t2] } });

run('undoing a block with spends brings the coins and every index back', spent, async (n) => {
  const b = mine(base, 2, '52'); await n.from(peer('a', b)); n.is(b);
  assert.ok(n.chain.utxo.has(`${k.codec.txid(coin)}:0`));
});
run('a failed branch leaves a chain with spends exactly as it was', spent, async (n) => {
  await assert.rejects(n.from(peer('a', mine(base, 3, '52', { at: 102, with: { fees: 1 } }))), /kept our chain/); n.is(spent);
});
run('a good branch after a failed one', spent, async (n) => {
  await assert.rejects(n.from(peer('a', mine(base, 3, '52', { at: 102, with: { fees: 1 } }))), /kept our chain/);
  const b = mine(base, 3, '53'); await n.from(peer('b', b)); n.is(b);
});

const id = (tx) => k.codec.txid(tx);
const child = spend(id(t2), 1);
run('undone transactions return to the pool, before the pool transactions that spend them', spent, async (n) => {
  n.net.mempool.set(id(child), { ...child, inputs: [{ ...child.inputs[0], prevout: { txid: id(t2), vout: 1 } }], outputs: [{ value: 500, scriptPubKey: '5151' }] });
  await n.from(peer('a', mine(base, 2, '52')));
  assert.deepEqual([...n.net.mempool.keys()], [id(t1), id(t2), id(child)]);
});
run('a transaction the new branch confirms does not return to the pool', spent, async (n) => {
  await n.from(peer('a', mine(base, 2, '52', { at: 103, with: { transactions: [t1] } })));
  assert.deepEqual([...n.net.mempool.keys()], [id(t2)]);
});
run('the pool is right even when a later block of the branch is bad', spent, async (n) => {
  const rival = { ...t1, outputs: [{ value: 5000, scriptPubKey: '5151' }] }; // spends the coin t1 spent
  const b = mine(base, 3, '52', { at: 103, with: { transactions: [rival] } });
  const bad = mine(b, 1, '52', { at: 105, with: { fees: 1 } });
  await assert.rejects(n.from(peer('a', bad)), /block 105 .* invalid/); n.is(b);
  assert.deepEqual([...n.net.mempool.keys()], []);
});
