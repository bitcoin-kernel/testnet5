// Real mined regtest blocks, a stand-in peer, and a node with its block file, for the chain and peer tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKernel } from '@bitcoin-desktop/schema/codec/kernel.js';
import { Miner } from '@bitcoin-desktop/schema/codec/mine.js';
import { Chain } from '../../src/chain.js';
import { Net } from '../../src/net.js';
import { BlockFile } from '../../src/store.js';

const load = async (p) => JSON.parse(await readFile(new URL(import.meta.resolve('@bitcoin-desktop/schema/' + p)), 'utf8'));
export const k = createKernel({
  core: await load('schema/core.jsonld'), proof: await load('schema/proof.jsonld'), script: await load('schema/script.jsonld'),
  chain: await load('schema/chain.jsonld'), validate: await load('schema/validate.jsonld'), network: 'btc:regtest',
});
export const miner = new Miner(k.codec, k.params);
const main = k.codec.decode('Block', (await load('test/vectors/genesis-block.json')).hex);
export const genesis = { ...main, header: { ...main.header, time: 1296688602, bits: 0x207fffff, nonce: 2 } };
const seen = new WeakMap();
export const hash = (b) => { let h = seen.get(b); if (!h) seen.set(b, h = k.codec.blockHash(b.header)); return h; };

// `n` blocks on top of `base` (heights from base.length); `tag` makes branches differ
export function mine(base, n, tag, tweak = {}) {
  const out = [...base];
  for (let i = 0; i < n; i++) {
    const prev = out.at(-1), height = out.length;
    out.push(miner.mine({ prevHash: hash(prev), height, bits: 0x207fffff, time: prev.header.time + 600, scriptPubKey: '51' + tag, ...(height === tweak.at ? tweak.with : {}) }).block);
  }
  return out;
}

// a peer that serves `blocks` the way a node does: headers after the first locator hash it knows
export const peer = (host, blocks, { withhold = new Set(), startHeight = blocks.length - 1 } = {}) => ({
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
export const same = (a, b) => { assert.ok(flat(a) === flat(b), 'coins and indexes differ'); assert.equal(a.work, b.work); assert.deepEqual(a.undo.slice(1), b.undo.slice(1)); };

// a node already on `blocks`, with its block file
export function node(blocks) {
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
export const run = (name, blocks, fn) => test(name, async () => { const n = node(blocks); try { await fn(n); } finally { n.done(); } });
