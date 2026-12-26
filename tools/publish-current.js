#!/usr/bin/env node
// Publish the open epoch: every block after the last sealed epoch file, as one file
// (u32le length + raw block, repeated), plus a small JSON describing it. The browser node fetches
// these two after the sealed files, so it reaches the tip with one request to our bucket instead of one
// per block to anyone's server. Uploads only when the tip has moved.
//
//   node tools/publish-current.js [--every 10] [--once] [--rpc …] [--cookie …]
//
// The bucket and its keys: see r2.js.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { rpcBatch } from '../src/core-rpc.js';
import { NETWORK } from '../src/network.js';
import { put } from './r2.js';

const SETTLE = 15 * 60000;

// Where the file starts: after the last sealed file that every visitor knows of. The list visitors get counts, not the one
// in this folder, and a new one only after 15 minutes: caches keep the old list for 10, and with it a later start
// would leave a gap. -> a function (listed: the last sealed height in the page's list, or null when it can't be read)
// that gives the first height. was: where the public file starts now, or null when there is none
export function starts(was) {
  let from = was, seen = null, since = 0;
  return (listed, now = Date.now()) => {
    if (listed == null) { if (from == null) throw new Error('no list of sealed files yet'); return from; }
    if (from == null || listed + 1 < from) from = listed + 1; // an earlier start never leaves a gap
    if (listed + 1 === from) { seen = null; return from; }
    if (seen !== listed) { seen = listed; since = now; }
    if (now - since >= SETTLE) { from = listed + 1; seen = null; }
    return from;
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
  const EVERY = Number(arg('--every', 10)), log = (s) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
  const json = async (url) => { const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(30000) }); if (r.status === 404) return null; if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`); return r.json(); };
  let start = null, lastTip = null;

  // the last sealed height in the page's list; null when it can't be read, or isn't about our node's chain
  const listed = async () => {
    try {
      const last = (await json(`${NETWORK.page}epochs/index.json`)).epochs.at(-1), [hash] = await rpcBatch([['getblockhash', [last.to]]]);
      if (hash !== last.lastHash) throw new Error(`it has another block ${last.to} than our node`);
      return last.to;
    } catch (e) { log(`the page's list of sealed files: ${e.message}`); return null; }
  };

  const once = async () => {
    const [tip] = await rpcBatch([['getblockcount', []]]);
    const [tipHash] = await rpcBatch([['getblockhash', [tip]]]);
    if (tipHash === lastTip) return;
    start ??= starts((await json(`${NETWORK.files}current.json?t=${Date.now()}`))?.from ?? null);
    const from = start(await listed());
    if (tip < from) { log(`tip ${tip} is inside the sealed files; nothing to publish`); lastTip = tipHash; return; }
    const hashes = await rpcBatch(Array.from({ length: tip - from + 1 }, (_, i) => ['getblockhash', [from + i]]));
    const raws = await rpcBatch(hashes.map((h) => ['getblock', [h, 0]]));
    const parts = [];
    for (const hex of raws) { const b = Buffer.from(hex, 'hex'); const len = Buffer.alloc(4); len.writeUInt32LE(b.length); parts.push(len, b); }
    const file = Buffer.concat(parts);
    const meta = { network: NETWORK.name, format: 'u32le length + raw block, repeated', file: 'current.bin', from, to: tip,
      lastHash: hashes.at(-1), bytes: file.length, sha256: createHash('sha256').update(file).digest('hex'), built: new Date().toISOString() };
    await put('current.bin', file); // the data first, then the pointer to it
    await put('current.json', JSON.stringify(meta, null, 2) + '\n', { type: 'application/json' });
    lastTip = tipHash;
    log(`published blocks ${from}..${tip} (${file.length} bytes, ${meta.sha256.slice(0, 12)}…)`);
  };

  const loop = async () => { try { await once(); return EVERY; } catch (e) { log(`error: ${e.message}`); return Math.max(EVERY, 60); } }; // -> seconds to wait
  let wait = await loop();
  // one at a time: an upload can take longer than EVERY
  while (!process.argv.includes('--once')) { await new Promise((r) => setTimeout(r, wait * 1000)); wait = await loop(); }
}
