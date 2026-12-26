// One place for what a network is: src/network.js and its entry in the schema. The shared code runs on another one too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { genesis, mine } from './helpers/regtest.js';
import { Chain } from '../src/chain.js';
import { loadKernel } from '../src/kernel.js';
import { Net } from '../src/net.js';
import { NETWORK } from '../src/network.js';
import { statusOf } from '../src/status.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('the schema has the entry that network.js names, with BIP54 from block 1', async () => {
  const { params, p2p } = await loadKernel(NETWORK);
  assert.deepEqual([params.name, params.magic, params.port, params.bip54Height, params.genesisHash], [NETWORK.name, '46495645', 18353, 1, '00000000000008c1637e7d3252dc1c333d4546fd6fff6a474b200d674a91d497']);
  assert.ok(p2p);
  await assert.rejects(loadKernel({ ...NETWORK, id: 'btc:nonet' }), /unknown network/);
});

test('regtest: its blocks connect, the node says which network it is, and the BIP54 rules are not there', async () => {
  const k = await loadKernel({ id: 'btc:regtest', bip54: false }), chain = new Chain(k);
  mine([genesis], 5, '51').forEach((b, i) => (i ? chain.connect(b) : chain.setGenesis(b)));
  const s = statusOf({ chain, net: new Net(k, chain, { peers: [], userAgent: '/me/' }) });
  assert.deepEqual([s.network, s.implementation, s.tip.height], ['regtest', '/me/', 5]);
  assert.ok(!JSON.stringify(k.schemas.validate).includes('bip54:'));
  assert.throws(() => new Chain(k).setGenesis(chain.blocks[1]), /is not regtest's/);
});

test('the shared modules name no network of their own', () => {
  // programs and pages, the testnet5 entry with its rules, and where Bitcoin Core keeps its cookie here
  const may = ['network.js', 'notice.js', 'node.js', 'status.js', 'check-blocks.js', 'utxo-hash.js', 'wallet-page.js', 'bip54.js', 'core-rpc.js'];
  for (const name of readdirSync(new URL('../src', import.meta.url)).filter((n) => n.endsWith('.js') && !may.includes(n))) {
    const code = read(`src/${name}`).split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    assert.doesNotMatch(code, /testnet5|tbtc5|network\.js'|r2\.dev|wss:/i, name);
  }
});

test('dashboard.html, which also opens as a file and so loads no modules, has the same settings', () => {
  const html = read('dashboard.html');
  for (const x of [NETWORK.node, `'${NETWORK.short}'`, NETWORK.tipKey, NETWORK.coin, ...NETWORK.relays]) assert.ok(html.includes(x), x);
});
