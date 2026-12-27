#!/usr/bin/env node
// Passes payments from Nostr to a node, so the wallet page works without a node of its own.
// Listens for kind 28333 (see src/nostr-tx.js) and gives each payment to the node's POST /tx, which checks
// it fully. Anyone can post there, so it takes at most --max new payments a minute.
//
//   node tools/relay-payments.js [--node http://127.0.0.1:3497] [--relays a,b] [--max 30] [--key file] [--sendtx path]
//
// With --key (a file with a Nostr key, see signer.js, only for this) it also tells the sender what the node said, at most 10
// times a minute. The wallet believes only the key in src/network.js (replyKey). Without it, nothing is published.
//
// With --sendtx (the index.js of a copy of github.com/bitcoincc/sendtx) no node is needed: payments go straight to the
// network's nodes. Those don't say why they leave one alone, so the sender hears "taken" or nothing.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { listen, paymentsIn, hashOf, replyEvent } from '../src/nostr-tx.js';
import { loadKernel } from '../src/kernel.js';
import { NETWORK } from '../src/network.js';
import { signer } from './signer.js';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const NODE = opt('node', NETWORK.node), MAX = Number(opt('max', 30));
const relays = opt('relays', NETWORK.relays.join(',')).split(',').map((s) => s.trim());
const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);
const { magic } = (await loadKernel(NETWORK)).params;
const { sendtx } = opt('sendtx') ? await import(pathToFileURL(resolve(opt('sendtx')))) : {};

const KEY = opt('key');
// Only these are final. After the others (no peers, a coin it doesn't know yet, a full mempool) the payment may still go
// through, and someone told "refused" could pay twice: then we say nothing.
const FINAL = /malformed|decode failed|too large|outputs exceed inputs|fee is below|signature is not valid/;
let sign = null, answers = []; // the last minute's: { at, ok }
if (KEY) {
  const key = signer(KEY, NETWORK.replyKey);
  sign = (hash, ok, why) => key.sign(replyEvent(magic, hash, ok, why, key.pubkey));
  log(`answering as ${key.pubkey}`);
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
const line = []; // events whose payments still have to go out
const SIDE_BY_SIDE = sendtx ? 4 : 1; // sendtx takes 30 seconds over one that is refused; a node answers at once
let busy = 0, waiting = 0, told = 0;

async function pass(hex) {
  if (sendtx) {
    try {
      log(`passed on: ${await sendtx(hex, NETWORK.short, { p2p: true })}`);
      await answer(hex, true, '');
    } catch (e) { log(`not known to be passed on: ${e.message}`); }
  } else try {
    const r = await fetch(`${NODE}/tx`, { method: 'POST', body: hex, signal: AbortSignal.timeout(60000) });
    const said = (await r.text()).slice(0, 200);
    log(`${r.ok ? 'passed on' : 'refused'}: ${said}`);
    if (r.ok || r.status === 400) await answer(hex, r.ok, said);
  } catch (e) { log(`the node did not answer: ${e.message}`); }
  waiting--;
}

// The payments of one event go in their order: one can spend from the one before it
async function next() {
  if (busy >= SIDE_BY_SIDE || !line.length) return;
  busy++;
  for (const hex of line.shift()) await pass(hex);
  busy--;
  next();
}

function onEvent(e) {
  const now = Date.now();
  for (const [h, t] of recent) if (now - t > 60000) recent.delete(h);
  for (const [h, t] of handled) if (now - t > 900000) handled.delete(h);
  const fresh = [];
  for (const hex of paymentsIn(magic, e)) {
    if (recent.has(hex) || handled.has(`${e.id} ${hex}`)) continue;
    if (recent.size >= MAX || waiting >= MAX) {
      if (now - told > 60000) { told = now; log('too many payments: dropping some'); }
      continue;
    }
    recent.set(hex, now); handled.set(`${e.id} ${hex}`, now); waiting++;
    fresh.push(hex);
  }
  if (fresh.length) { line.push(fresh); next(); }
}

const listeners = relays.map((url) => listen(url, onEvent, { log }));
