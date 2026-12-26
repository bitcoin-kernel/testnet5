#!/usr/bin/env node
// Announces the tip on Nostr (NIP-333, kind 33333): the last 12 block headers of a local Bitcoin Core node, signed.
// A validator first: every header in the window passes the engine's header rules, with the network's own, before
// anything is signed.
//
//   node tools/publish-nip333.js --key <file> [--relays a,b] [--poll 10] [--once] [--dry-run]
//
// The key file is described in signer.js; --dry-run needs none and publishes nothing.
import { loadKernel } from '../src/kernel.js';
import { rpcBatch } from '../src/core-rpc.js';
import { NETWORK } from '../src/network.js';
import { headersEvent } from '../src/nip333.js';
import { post } from '../src/nostr-tx.js';
import { signer } from './signer.js';

const HEADERS_COUNT = 12;
const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const log = (m) => console.log(`[${new Date().toISOString()}] ${NETWORK.short}: ${m}`);
const relays = opt('relays', NETWORK.relays.join(',')).split(',').map((s) => s.trim()), POLL = Number(opt('poll', 10));

if (!opt('key') && !flag('dry-run')) { console.error('a key is needed: --key <file>, or --dry-run'); process.exit(2); }
const key = flag('dry-run') ? null : signer(opt('key'), NETWORK.tipKey);
if (key) log(`publishing as ${key.pubkey}`);

const k = await loadKernel(NETWORK);

// the window plus what the rules need to judge it: 11 headers before (median time) and the period's first
async function validatedWindow(tip) {
  const start = tip - HEADERS_COUNT + 1;
  const iv = k.params.difficultyAdjustmentInterval;
  const want = new Set();
  for (let h = Math.max(0, start - 11); h <= tip; h++) want.add(h);
  for (let h = start; h <= tip; h++) { want.add(Math.max(0, h - (h % iv) - iv)); want.add(h - (h % iv)); }
  const heights = [...want].sort((a, b) => a - b);
  const hashes = await rpcBatch(heights.map((h) => ['getblockhash', [h]]));
  const hexes = await rpcBatch(hashes.map((h) => ['getblockheader', [h, false]]));
  const at = new Map(heights.map((h, i) => [h, k.codec.decode('BlockHeader', hexes[i])]));
  const hexAt = new Map(heights.map((h, i) => [h, hexes[i]]));
  const window = Array.from({ length: HEADERS_COUNT }, (_, i) => at.get(start + i));
  const prevContext = Array.from({ length: 11 }, (_, i) => at.get(start - 11 + i)).filter(Boolean);
  const res = k.headers.validateChain(window, { startHeight: start, prevContext, now: Math.floor(Date.now() / 1000), chainAt: (h) => at.get(h) ?? null });
  const failures = res.flatMap((r) => r.results.filter((x) => x.ok === false).map((x) => `${r.height}:${x.label}:${x.error}`));
  return { hexes: window.map((_, i) => hexAt.get(start + i)), res, failures, start };
}

let lastPublished = -1;
async function tick() {
  const [tip] = await rpcBatch([['getblockcount', []]]);
  if (tip === lastPublished) return;
  const w = await validatedWindow(tip);
  if (w.failures.length) throw new Error(`NOT publishing tip ${tip}: ${w.failures.join(' ')}`);
  const passed = w.res.reduce((n, r) => n + r.results.filter((x) => x.ok === true).length, 0), event = headersEvent(NETWORK, w.hexes, tip);
  if (!key) console.log(JSON.stringify({ ...event, content: `${event.content.length / 2} bytes`, start: w.start, rules_passed: passed }, null, 1));
  else {
    const signed = key.sign(event), took = (await Promise.all(relays.map((url) => post(url, signed)))).filter(Boolean).length;
    if (!took) throw new Error(`no relay took tip ${tip}`);
    log(`published tip ${tip} (${signed.id.slice(0, 12)}…, ${passed} rules passed): ${took} of ${relays.length} relays took it`);
  }
  lastPublished = tip;
}

if (flag('once') || !key) { await tick(); process.exit(0); }
// After a failure (the node is still starting, no relay answers) it waits longer each time, up to 5 minutes
for (let wait = POLL; ; await new Promise((r) => setTimeout(r, wait * 1000))) {
  try { await tick(); wait = POLL; } catch (e) { wait = Math.min(wait * 2, 300); log(`${e.message}; trying again in ${wait} s`); }
}
