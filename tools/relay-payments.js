#!/usr/bin/env node
// Passes payments from Nostr to a testnet5 node, so the wallet page works without a node of its own.
// Listens for kind 28333 (see src/nostr-tx.js) and gives each payment to the node's POST /tx, which checks
// it fully. Anyone can post there, so it takes at most --max new payments a minute, one at a time.
//
//   node tools/relay-payments.js [--node http://127.0.0.1:3497] [--relays a,b] [--max 30]
//
// It holds no keys and publishes nothing on Nostr.
import { readFile } from 'node:fs/promises';
import { listen, paymentsIn } from '../src/nostr-tx.js';
import { NIP333 } from '../src/nip333.js';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const NODE = opt('node', 'http://127.0.0.1:3497'), MAX = Number(opt('max', 30));
const relays = opt('relays', NIP333.relays.join(',')).split(',').map((s) => s.trim());
const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);
const { magic } = JSON.parse(await readFile(new URL('../src/bip54.jsonld', import.meta.url), 'utf8'))['@graph'].find((n) => n['@id'] === 'btc:testnet5');

const recent = new Map(); // payment -> when it came: every relay sends its own copy
let queue = Promise.resolve(), waiting = 0, told = 0;

async function pass(hex) {
  try {
    const r = await fetch(`${NODE}/tx`, { method: 'POST', body: hex, signal: AbortSignal.timeout(60000) });
    log(`${r.ok ? 'passed on' : 'refused'}: ${(await r.text()).slice(0, 200)}`);
  } catch (e) { log(`the node did not answer: ${e.message}`); }
  waiting--;
}

function onEvent(e) {
  const now = Date.now();
  for (const [h, t] of recent) if (now - t > 60000) recent.delete(h);
  for (const hex of paymentsIn(magic, e)) {
    if (recent.has(hex)) continue;
    if (recent.size >= MAX || waiting >= MAX) {
      if (now - told > 60000) { told = now; log('too many payments: dropping some'); }
      continue;
    }
    recent.set(hex, now); waiting++;
    queue = queue.then(() => pass(hex));
  }
}

for (const url of relays) listen(url, onEvent, { log });
