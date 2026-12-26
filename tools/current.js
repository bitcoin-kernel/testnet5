// What tools/publish-current.js does at each look: whether there is something new, which blocks the file holds, and the
// order of the uploads. It is handed everything it talks to.
import { createHash } from 'node:crypto';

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

// -> a function that looks once, and uploads if the tip has moved. rpc: asks the node; json(url): what is there, or null
// when there is nothing; put: see r2.js
export function publisher({ rpc, json, put, network, log = () => {} }) {
  let start = null, lastTip = null;

  // the last sealed height in the page's list; null when it can't be read, or isn't about our node's chain
  const listed = async () => {
    try {
      const last = (await json(`${network.page}epochs/index.json`)).epochs.at(-1), [hash] = await rpc([['getblockhash', [last.to]]]);
      if (hash !== last.lastHash) throw new Error(`it has another block ${last.to} than our node`);
      return last.to;
    } catch (e) { log(`the page's list of sealed files: ${e.message}`); return null; }
  };

  return async (now) => {
    const [tip] = await rpc([['getblockcount', []]]);
    const [tipHash] = await rpc([['getblockhash', [tip]]]);
    if (tipHash === lastTip) return;
    start ??= starts((await json(`${network.files}current.json?t=${Date.now()}`))?.from ?? null);
    const from = start(await listed(), now);
    if (tip < from) { log(`tip ${tip} is inside the sealed files; nothing to publish`); lastTip = tipHash; return; }
    const hashes = await rpc(Array.from({ length: tip - from + 1 }, (_, i) => ['getblockhash', [from + i]]));
    const raws = await rpc(hashes.map((h) => ['getblock', [h, 0]]));
    const parts = [];
    for (const hex of raws) { const b = Buffer.from(hex, 'hex'); const len = Buffer.alloc(4); len.writeUInt32LE(b.length); parts.push(len, b); }
    const file = Buffer.concat(parts);
    const meta = { network: network.name, format: 'u32le length + raw block, repeated', file: 'current.bin', from, to: tip,
      lastHash: hashes.at(-1), bytes: file.length, sha256: createHash('sha256').update(file).digest('hex'), built: new Date().toISOString() };
    await put('current.bin', file); // the data first, then the pointer to it
    await put('current.json', JSON.stringify(meta, null, 2) + '\n', { type: 'application/json' });
    lastTip = tipHash;
    log(`published blocks ${from}..${tip} (${file.length} bytes, ${meta.sha256.slice(0, 12)}…)`);
  };
}
