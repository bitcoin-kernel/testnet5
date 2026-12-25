// Peers that fail us: the next one is asked, garbage doesn't end the process, and a bad start doesn't either.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { P2pEngine } from '@bitcoin-desktop/schema/codec/p2p.js';
import { Chain } from '../src/chain.js';
import { Net } from '../src/net.js';
import { k, genesis, hash, mine, peer, run } from './helpers/regtest.js';

const ours = mine([genesis], 12, '51'), better = mine(ours, 3, '52');

run('a silent peer that claims the most is passed over for one that delivers', ours, async (n) => {
  const liar = peer('liar', better, { startHeight: 9999, withhold: new Set(better.map(hash)) });
  n.net.peers.set('liar', liar); await n.from(peer('good', better)); n.is(better);
  assert.ok(liar.closed); assert.ok(n.net.barred.get('liar') < Date.now() + 61000); assert.ok(n.net.peers.has('good'));
});
run('a failed write to disk leaves no gap', ours, async (n) => {
  const store = n.net.store, append = store.append.bind(store);
  store.append = () => { throw new Error('ENOSPC'); };
  await assert.rejects(n.from(peer('a', better.slice(0, 14))), /ENOSPC/);
  assert.ok(n.net.peers.has('a')); // not the peer's fault
  store.append = append;
  await n.from(peer('b', better)); n.is(better);
});

run('a reorg right after a failed write leaves file and chain the same', ours, async (n) => {
  const store = n.net.store, append = store.append.bind(store), a = mine(ours, 3, '53'), b = mine(a.slice(0, 14), 3, '54');
  store.append = () => { throw new Error('ENOSPC'); };
  await assert.rejects(n.from(peer('a', a.slice(0, 14))), /ENOSPC/);
  await assert.rejects(n.from(peer('a', a)), /ENOSPC/);
  store.append = append;
  n.net.peers.clear(); await n.from(peer('b', b)); n.is(b);
});

// a real socket on this machine
const load = async (p) => JSON.parse(await readFile(new URL(import.meta.resolve('@bitcoin-desktop/schema/' + p)), 'utf8'));
const p2p = await load('schema/p2p.jsonld');
for (const t of p2p['@graph']) if (t['@type'] === 'ConsensusStruct') k.codec.types.set(t['@id'].split(':').pop(), t);
k.p2p = P2pEngine.fromSchemas(k.codec, p2p, k.schemas.chain, 'btc:regtest');
async function over(reply, fn) {
  const server = createServer((s) => {
    let buf = new Uint8Array(0); s.on('error', () => {});
    const send = (c, p) => s.write(k.p2p.encodeMessage(c, p));
    s.on('data', (d) => {
      const r = k.p2p.decodeStream(Buffer.concat([buf, d])); buf = Buffer.concat([buf, d]).subarray(r.consumed);
      for (const m of r.messages) { if (m.command === 'version') { send('version', k.p2p.buildVersion({ startHeight: 12 })); send('verack'); } if (m.command === 'getheaders') reply(send, s); }
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const chain = new Chain(k); ours.forEach((b, i) => (i ? chain.connect(b) : chain.setGenesis(b)));
  const log = [], net = new Net(k, chain, { peers: ['127.0.0.1'], port: server.address().port, log: (l) => log.push(l) });
  try { await fn(net, log); } finally { net.stop(); server.close(); }
}
const until = async (what) => { for (let i = 0; i < 200 && !what(); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(what()); };

test('a transaction message that does not decode drops the peer, not the process', () => over(
  (send) => { send('headers', { entries: [] }); send('tx', 'abcd'); },
  async (net, log) => { await net.start(); await until(() => net.peers.size === 0); assert.match(log.join(), /garbled tx/); }));
test('garbage while we wait for headers ends the wait at once, and the long bar stands', () => over(
  (send) => send('tx', 'abcd'),
  async (net) => { const t = Date.now(); await net.start(); assert.ok(Date.now() - t < 5000); assert.ok(net.barred.get('127.0.0.1') > Date.now() + 500000); assert.equal(net.syncing, false); }));
test('a message that claims to be huge drops the peer', () => over(
  (send, s) => { send('headers', { entries: [] }); const h = Buffer.from(k.p2p.encodeMessage('tx', 'abcd')); h.writeUInt32LE(0xfffffff0, 16); s.write(h); s.write(Buffer.alloc(6e6)); },
  async (net, log) => { await net.start(); await until(() => net.peers.size === 0); assert.match(log.join(), /too large/); }));
test('a bad first answer does not stop a node that has blocks', () => over(
  (send) => send('headers', { entries: [{ header: { ...better[13].header, bits: 0x1a0fffff }, txCount: 0 }] }),
  async (net) => { await net.start(); assert.match(net.lastError.message, /header 13 .* invalid/); assert.equal(net.syncing, false); }));
