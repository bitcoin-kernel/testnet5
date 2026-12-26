#!/usr/bin/env node
// Publish the next sealed epoch file: every block of a finished difficulty period (2016 blocks), in Bitcoin Core's block
// file layout (src/epoch-file.js). It builds the file from a local Bitcoin Core node, uploads it, downloads it again to
// compare, and only then adds it to epochs/index.json. The pages still validate every block, so the files are transport,
// not trust.
//
//   node tools/publish-epoch.js [--depth 100] [--dry-run] [--rpc http://127.0.0.1:18352] [--cookie <path>]
//
// A listed file never changes, so an epoch waits for --depth blocks on top, and a file that is already public is never
// replaced: when it is the same (an earlier try that broke off) this goes on from there, otherwise it stops.
// --dry-run builds the file and leaves everything else as it is. Afterwards commit epochs/index.json. The rest follows
// by itself: once the page has the new list, tools/publish-current.js starts current.bin after the new file.
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { joinBlocks } from '../src/epoch-file.js';
import { rpcBatch } from '../src/core-rpc.js';
import { loadKernel } from '../src/kernel.js';
import { NETWORK } from '../src/network.js';
import { put } from './r2.js';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

// The next epoch after those in `epochs`, from a node. -> { entry, name, file }, or { wait: blocks still to come }
export async function nextEpoch({ k, rpc, epochs, network, depth = 100, interval = 2016 }) {
  const last = epochs.at(-1), epoch = epochs.length, from = epoch * interval, to = from + interval - 1;
  if (last && last.to !== from - 1) throw new Error(`the list ends at block ${last.to}, not ${from - 1}`);
  const [tip] = await rpc([['getblockcount', []]]);
  if (to + depth > tip) return { wait: to + depth - tip, epoch, to };
  const hashes = [], blocks = [];
  for (let i = 0; i < interval; i += 100) {
    const some = await rpc(Array.from({ length: Math.min(100, interval - i) }, (_, n) => ['getblockhash', [from + i + n]]));
    hashes.push(...some); blocks.push(...(await rpc(some.map((h) => ['getblock', [h, 0]]))).map((hex) => Buffer.from(hex, 'hex')));
  }
  // one chain, on top of the last file: also if the node changed branch meanwhile
  let prev = last?.lastHash ?? '0'.repeat(64);
  for (const [i, b] of blocks.entries()) {
    const header = k.codec.decode('BlockHeader', b.subarray(0, 80).toString('hex'));
    if (header.prevBlockHash !== prev || k.codec.blockHash(header) !== hashes[i]) throw new Error(`block ${from + i} does not follow the one before it; the last listed one is ${last?.lastHash}`);
    prev = hashes[i];
  }
  const file = Buffer.from(joinBlocks(blocks, k.params.magic)), name = `${network.short}-epoch-${epoch}.dat`;
  return { name, file, entry: { epoch, file: network.files + name, format: 'as Bitcoin Core block files: magic + u32le length + raw block, repeated', from, to, lastHash: prev, bytes: file.length, sha256: sha256(file) } };
}

// Make sure that the public file is this one. get(url) -> its bytes, or null when there is none
export async function makePublic({ name, file, entry }, { get, put, log = () => {} }) {
  const now = () => `${entry.file}?check=${Date.now()}`, there = await get(now()); // not a cache's answer from before
  if (there && sha256(there) !== entry.sha256) throw new Error(`${entry.file} is there already and is another file. If no list has it, delete it in the bucket and run this again`);
  if (there) return log(`${entry.file} is there already, and is the same`);
  await put(name, file, { maxAge: 86400 });
  const back = await get(now());
  if (!back || sha256(back) !== entry.sha256) throw new Error(`what came back from ${entry.file} is not what was uploaded. Delete it in the bucket and run this again`);
  log(`uploaded ${entry.file}, and it came back the same`);
}

const download = async (url) => {
  const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(300000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
  const list = new URL('../epochs/index.json', import.meta.url), index = JSON.parse(await readFile(list, 'utf8'));
  const next = await nextEpoch({ k: await loadKernel(NETWORK), rpc: rpcBatch, epochs: index.epochs, network: NETWORK, depth: Number(arg('--depth', 100)) });
  if (next.wait) console.log(`epoch ${next.epoch} ends at block ${next.to}: ${next.wait} blocks to go`);
  else {
    await writeFile(new URL(`../epochs/${next.name}`, import.meta.url), next.file); // git leaves these out
    console.log(`epochs/${next.name}: blocks ${next.entry.from} to ${next.entry.to}, ${next.entry.bytes} bytes, sha256 ${next.entry.sha256}`);
    if (process.argv.includes('--dry-run')) console.log('dry run: not uploaded, not listed');
    else {
      await makePublic(next, { get: download, put, log: console.log });
      index.epochs.push(next.entry); await writeFile(list, JSON.stringify(index, null, 2) + '\n');
      console.log('added to epochs/index.json: commit it, and the rest follows');
    }
  }
}
