#!/usr/bin/env node
// Passes payments from Nostr to a testnet5 node, so the wallet page works without a node of its own.
// Listens for kind 28333 (see src/nostr-tx.js) and gives each payment to the node's POST /tx, which checks
// it fully. Anyone can post there, so it takes at most --max new payments a minute, one at a time.
//
//   node tools/relay-payments.js [--node http://127.0.0.1:3497] [--relays a,b] [--max 30] [--key file]
//
// With --key (a file with a Nostr key as hex, only for this) it also tells the sender what the node said, at most 10
// times a minute. The wallet believes only the key in src/nostr-tx.js (REPLY). Without it, nothing is published.
// The signer is the one of bitcoin-desktop/headers, as in tools/publish-nip333.js.
import { readFile } from 'node:fs/promises';
import { listen, paymentsIn, hashOf, replyEvent } from '../src/nostr-tx.js';
import { NIP333 } from '../src/nip333.js';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const NODE = opt('node', 'http://127.0.0.1:3497'), MAX = Number(opt('max', 30));
const relays = opt('relays', NIP333.relays.join(',')).split(',').map((s) => s.trim());
const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);
const { magic } = JSON.parse(await readFile(new URL('../src/bip54.jsonld', import.meta.url), 'utf8'))['@graph'].find((n) => n['@id'] === 'btc:testnet5');

const KEY = opt('key'), HEADERS_REPO = process.env.HEADERS_REPO ?? `${process.env.HOME}/remote/github.com/bitcoin-desktop/headers`;
// Only these are final. After the others (no peers, a coin it doesn't know yet, a full mempool) the payment may still go
// through, and someone told "refused" could pay twice: then we say nothing.
const FINAL = /malformed|decode failed|too large|outputs exceed inputs|fee is below|signature is not valid/;
let sign = null, answers = []; // the last minute's: { at, ok }
if (KEY) {
  const { parsePrivateKey, publicKey, finalizeEvent } = await import(`${HEADERS_REPO}/publisher/nostr.js`), priv = parsePrivateKey((await readFile(KEY, 'utf8')).trim());
  sign = (hash, ok, why) => finalizeEvent(replyEvent(magic, hash, ok, why, publicKey(priv)), priv);
  log(`answering as ${publicKey(priv)}`);
}
async function answer(hex, ok, said) {
  answers = answers.filter((a) => Date.now() - a.at < 60000);
  if (!sign || (!ok && !FINAL.test(said)) || answers.length >= 10 || (!ok && answers.filter((a) => !a.ok).length >= 5)) return; // junk leaves room for a yes
  answers.push({ at: Date.now(), ok });
  const event = sign(await hashOf(hex), ok, said.match(/"message":"([^"]*)/)?.[1] ?? said);
  for (const l of listeners) l.send(event);
}

const handled = new Map(); // event id + payment -> when: relays give the last minutes' events again each time we ask
const recent = new Map(); // payment -> when it came: every relay sends its own copy
let queue = Promise.resolve(), waiting = 0, told = 0;

async function pass(hex) {
  try {
    const r = await fetch(`${NODE}/tx`, { method: 'POST', body: hex, signal: AbortSignal.timeout(60000) });
    const said = (await r.text()).slice(0, 200);
    log(`${r.ok ? 'passed on' : 'refused'}: ${said}`);
    if (r.ok || r.status === 400) await answer(hex, r.ok, said);
  } catch (e) { log(`the node did not answer: ${e.message}`); }
  waiting--;
}

function onEvent(e) {
  const now = Date.now();
  for (const [h, t] of recent) if (now - t > 60000) recent.delete(h);
  for (const [h, t] of handled) if (now - t > 900000) handled.delete(h);
  for (const hex of paymentsIn(magic, e)) {
    if (recent.has(hex) || handled.has(`${e.id} ${hex}`)) continue;
    if (recent.size >= MAX || waiting >= MAX) {
      if (now - told > 60000) { told = now; log('too many payments: dropping some'); }
      continue;
    }
    recent.set(hex, now); handled.set(`${e.id} ${hex}`, now); waiting++;
    queue = queue.then(() => pass(hex));
  }
}

const listeners = relays.map((url) => listen(url, onEvent, { log }));
