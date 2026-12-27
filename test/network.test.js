// One place for what a network is: src/network.js and its entry in the schema. The shared code runs on another one too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { verifyNostrEvent } from '@bitcoin-desktop/schema/codec/nostr.js';
import { genesis, mine } from './helpers/regtest.js';
import { signEvent, pubkeyOf } from './helpers/sign.js';
import { Chain } from '../src/chain.js';
import { loadKernel } from '../src/kernel.js';
import { Net } from '../src/net.js';
import { NETWORK } from '../src/network.js';
import { tipIn } from '../src/nip333.js';
import { statusOf } from '../src/status.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('the schema has the entry that network.js names, with BIP54 from block 1', async () => {
  const { params, p2p } = await loadKernel(NETWORK);
  assert.deepEqual([params.name, params.magic, params.port, params.bip54Height, params.genesisHash], [NETWORK.name, '46495645', 18353, 1, '00000000000008c1637e7d3252dc1c333d4546fd6fff6a474b200d674a91d497']);
  assert.ok(p2p);
  await assert.rejects(loadKernel({ ...NETWORK, id: 'btc:nonet' }), /unknown network/);
  await assert.rejects(loadKernel({ ...NETWORK, overlays: ['toString'] }), /no overlay called/);
});

test('testnet5 is data without rules, and BIP54 is rules without a network; what testnet5 asks for must be there', async () => {
  const ids = (path) => JSON.parse(read(path))['@graph'].map((n) => n['@id']);
  assert.deepEqual(ids('node_modules/@bitcoin-desktop/schema/schema/overlays/testnet5.jsonld'), ['btc:testnet5']); assert.ok(ids('src/bip54.jsonld').length === 4 && ids('src/bip54.jsonld').every((id) => id.startsWith('bip54:rule-')));
  assert.doesNotMatch(read('src/bip54.js') + read('src/bip54.jsonld'), /testnet5/i);
  const has = async (network) => JSON.stringify((await loadKernel(network)).schemas.validate).includes('bip54:');
  assert.equal(await has(NETWORK), true); await assert.rejects(has({ ...NETWORK, overlays: ['testnet5'] }), /has BIP54, but its overlays don't/); assert.equal(await has({ id: 'btc:regtest', overlays: ['bip54'] }), true);
});

// a wrong one of these goes unnoticed by the code: replies are ignored, a tip never comes, nothing is skipped
test('the values that nothing else would notice', async () => {
  assert.equal(NETWORK.replyKey, 'c5a38a5976a458080a4892cf47aceb732d27290046b1a09d7d8e1d32a4583ed5');
  assert.equal(NETWORK.tipKey, 'cccccc0a8338a4aba51691f309f2f892c6c58f655a1ec3fc30522c894c166d9c');
  assert.equal(NETWORK.assumeValid, '000000000000001197a0b1f32456b5e51ff3da376b80dd45008e5774b203d427');
  assert.equal(NETWORK.files, 'https://pub-8cae8bad22cf4f44b22188af9b1c0064.r2.dev/testnet5/');
  assert.equal(NETWORK.agent, '/bitcoin-kernel-testnet5:0.0.1/'); assert.equal(NETWORK.peers.length, 3);
  const { params } = await loadKernel(NETWORK);
  assert.deepEqual([params.powLimit, params.coinbaseMaturity], ['0000000000000fffff' + '0'.repeat(46), 100]);
});

test('a tip counts only when the known key signed it, for this network', async () => {
  const k = await loadKernel({ id: 'btc:regtest' }), headers = mine([genesis], 12, '51').slice(1).map((b) => b.header), KEY = '05'.repeat(32);
  const net = { short: 'x', tipKey: pubkeyOf(KEY) }, tags = [['d', 'x'], ['tip', '12']], content = headers.map((h) => k.codec.encodeHex('BlockHeader', h)).join('');
  const good = signEvent({ kind: 33333, tags, content }, KEY), read = (e, n = net) => tipIn(k, verifyNostrEvent, n, e)?.tip ?? null;
  assert.equal(read(good), 12);
  for (const bad of [signEvent({ kind: 33333, tags, content }, '06'.repeat(32)), { ...good, sig: signEvent({ kind: 33333, tags, content: '' }, KEY).sig }, signEvent({ kind: 33333, tags: [['d', 'y'], tags[1]], content }, KEY)]) assert.equal(read(bad), null);
  assert.equal(read(good, { short: 'x' }), null);
});

test('regtest: its blocks connect, the node says which network it is, and the BIP54 rules are not there', async () => {
  const k = await loadKernel({ id: 'btc:regtest' }), chain = new Chain(k);
  mine([genesis], 5, '51').forEach((b, i) => (i ? chain.connect(b) : chain.setGenesis(b)));
  const s = statusOf({ chain, net: new Net(k, chain, { peers: [], userAgent: '/me/' }) });
  assert.deepEqual([s.network, s.implementation, s.tip.height], ['regtest', '/me/', 5]);
  assert.ok(!JSON.stringify(k.schemas.validate).includes('bip54:'));
  assert.throws(() => new Chain(k).setGenesis(chain.blocks[1]), /is not regtest's/);
});

test('the shared modules name no network of their own', () => {
  // programs and pages, the list of overlays, and where Bitcoin Core keeps its cookie here
  const may = ['network.js', 'notice.js', 'node.js', 'status.js', 'check-blocks.js', 'utxo-hash.js', 'wallet-page.js', 'overlays.js', 'core-rpc.js'];
  for (const name of readdirSync(new URL('../src', import.meta.url)).filter((n) => n.endsWith('.js') && !may.includes(n))) {
    const code = read(`src/${name}`).split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    assert.doesNotMatch(code, /testnet5|tbtc5|network\.js'|r2\.dev|wss:/i, name);
  }
});

test('dashboard.html, which also opens as a file and so loads no modules, has the same settings', () => {
  const html = read('dashboard.html');
  for (const x of [NETWORK.node, `'${NETWORK.short}'`, NETWORK.tipKey, ...NETWORK.relays]) assert.ok(html.includes(x), x);
});
