#!/usr/bin/env node
// Build the sealed epoch files the browser node starts from: one file per closed difficulty period
// (2016 blocks), in Bitcoin Core's block file layout (src/epoch-file.js), blocks in height order.
// epochs/index.json lists each file's heights, last block hash and sha256. The tab still validates every
// block, so the files are transport, not trust; the index just catches a torn download.
//
// A file never changes once it is listed: this only adds the epochs that are missing. Epochs 0 to 2 are
// in this repo; later ones are served from our bucket. To publish, in this order, or tabs get stuck:
//   1. upload the file, and check its SHA-256 at the public URL
//   2. commit the new index, then wait for the page to be deployed and 10 minutes for caches
//   3. only then pull in the checkout tools/publish-current.js runs from: current.bin then starts later
// Run this in another checkout than that one, as it reads the index there.
//
//   node tools/build-epochs.js [--depth 100] [--rpc http://127.0.0.1:18352] [--cookie <path>]
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { joinBlocks } from '../src/epoch-file.js';
import { TESTNET5 } from '../src/params.js';

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const RPC = arg('--rpc', 'http://127.0.0.1:18352');
const COOKIE = arg('--cookie', `${process.env.HOME}/testnet5-rehearsal/data/testnet5/.cookie`);
const auth = 'Basic ' + Buffer.from((await readFile(COOKIE, 'utf8')).trim()).toString('base64');
async function rpcBatch(calls) {
  const r = await fetch(RPC, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify(calls.map(([method, params], id) => ({ jsonrpc: '1.0', id, method, params }))) });
  return (await r.json()).sort((a, b) => a.id - b.id).map((x) => { if (x.error) throw new Error(x.error.message); return x.result; });
}

const INTERVAL = 2016;
const DEPTH = Number(arg('--depth', 100)); // blocks on top before an epoch is sealed, as a listed file never changes
const PUBLIC = 'https://pub-8cae8bad22cf4f44b22188af9b1c0064.r2.dev/testnet5/';
const dir = new URL('../epochs/', import.meta.url);
const index = JSON.parse(await readFile(new URL('index.json', dir), 'utf8'));
const [tip] = await rpcBatch([['getblockcount', []]]);
const last = index.epochs.at(-1);
if (last && (await rpcBatch([['getblockhash', [last.to]]]))[0] !== last.lastHash) throw new Error(`the node has another block at ${last.to} than epoch ${last.epoch}`);
for (let e = index.epochs.length; (e + 1) * INTERVAL - 1 + DEPTH <= tip; e++) {
  const from = e * INTERVAL, to = from + INTERVAL - 1;
  const hashes = await rpcBatch(Array.from({ length: INTERVAL }, (_, i) => ['getblockhash', [from + i]]));
  const blocks = [];
  for (let i = 0; i < INTERVAL; i += 100) blocks.push(...(await rpcBatch(hashes.slice(i, i + 100).map((h) => ['getblock', [h, 0]]))).map((hex) => Buffer.from(hex, 'hex')));
  const file = joinBlocks(blocks, TESTNET5.magic);
  const name = `tbtc5-epoch-${e}.dat`;
  await writeFile(new URL(name, dir), file);
  index.epochs.push({ epoch: e, file: PUBLIC + name, format: 'as Bitcoin Core block files: magic + u32le length + raw block, repeated', from, to,
    lastHash: hashes.at(-1), bytes: file.length, sha256: createHash('sha256').update(file).digest('hex') });
  console.log(`epochs/${name}: blocks ${from}..${to}, ${file.length} bytes; upload it to ${PUBLIC}${name}`);
}
await writeFile(new URL('index.json', dir), JSON.stringify(index, null, 2) + '\n');
console.log(`epochs/index.json: ${index.epochs.length} sealed epoch(s); tip was ${tip}`);
