#!/usr/bin/env node
// The node: sync from genesis over P2P, validating every block in full, follow the tip,
// and serve an esplora-compatible API. Nothing is trusted but proof of work and the rules.
//
//   node src/node.js [--api 3497] [--host 127.0.0.1] [--peers host1,host2] [--data ./data] [--full]
//
// Blocks are kept in <data>/blocks.bin. On start they are read back and validated again, then only
// newer blocks are fetched over P2P. Scripts and signatures that were checked before by the same rules are left out,
// unless --full is given.
import { loadKernel } from './kernel.js';
import { Chain } from './chain.js';
import { Net } from './net.js';
import { NETWORK } from './network.js';
import { serveApi } from './api.js';
import { BlockFile } from './store.js';
import { rulesOf } from './rules.js';

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const log = (s) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);

const k = await loadKernel(NETWORK);
const chain = new Chain(k);
const store = new BlockFile(new URL('blocks.bin', new URL(arg('--data', '../data/').replace(/\/?$/, '/'), import.meta.url)).pathname, { rules: rulesOf(NETWORK), log });
const net = new Net(k, chain, { peers: arg('--peers', NETWORK.peers.join(',')).split(','), userAgent: NETWORK.agent, log, store });

const t0 = Date.now();
const skipped = store.putOn(chain, { full: process.argv.includes('--full') });
if (chain.height >= 0) {
  log(`validated ${chain.height + 1} stored blocks in ${((Date.now() - t0) / 1000).toFixed(1)} s (${(store.bytes() / 1e6).toFixed(2)} MB on disk)${skipped >= 0 ? `; scripts and signatures up to block ${skipped} were checked before (--full checks them again)` : ''}`);
  store.sync(); store.noteChecked(chain);
}

// also in the middle of a first sync: what it checked so far is not checked again
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { net.stop(); try { store.sync(); store.noteChecked(chain); } catch {} store.close(); process.exit(0); });

await net.start();
log(`synced to ${chain.height} (${chain.tip.slice(0, 16)}…) in ${((Date.now() - t0) / 1000).toFixed(1)} s: ${chain.utxo.size} coins, ${net.peers.size} peers`);

let last = chain.height;
setInterval(() => { if (chain.height !== last) { log(`tip ${chain.height} ${chain.tip.slice(0, 16)}…, ${net.mempool.size} in mempool`); last = chain.height; } }, 5000);

serveApi({ k, chain, net, store, started: t0, port: Number(arg('--api', new URL(NETWORK.node).port)), host: arg('--host', '127.0.0.1'), log });
