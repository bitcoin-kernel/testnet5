// Making and publishing a sealed file, and when current.bin moves on to start after it (tools/publish-*.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitBlocks } from '../src/epoch-file.js';
import { NETWORK } from '../src/network.js';
import { publisher, starts } from '../tools/current.js';
import { makePublic, nextEpoch } from '../tools/publish-epoch.js';
import { put } from '../tools/r2.js';
import { k, genesis, hash, mine } from './helpers/regtest.js';

const chain = mine([genesis], 34, '51'), network = { short: 'x', files: 'http://files/' }, HEX = (b) => k.codec.encodeHex('Block', b);
const node = (blocks) => async (calls) => calls.map(([m, [x]]) => (m === 'getblockcount' ? blocks.length - 1 : m === 'getblockhash' ? hash(blocks[x]) : HEX(blocks.find((b) => hash(b) === x))));
const next = (o = {}) => nextEpoch({ k, rpc: node(chain), epochs: [], network, depth: 5, interval: 10, ...o });

test('files follow one another, hold the right blocks, and wait for blocks on top', async () => {
  const epochs = [];
  for (const [from, to] of [[0, 9], [10, 19], [20, 29]]) {
    const { entry, name, file } = await next({ epochs });
    assert.deepEqual([entry.epoch, entry.from, entry.to, entry.lastHash, entry.bytes, entry.file], [epochs.length, from, to, hash(chain[to]), file.length, `http://files/${name}`]);
    assert.deepEqual(splitBlocks(file, k.params.magic).map((b) => Buffer.from(b).toString('hex')), chain.slice(from, to + 1).map(HEX));
    epochs.push(entry);
  }
  assert.deepEqual(await next({ epochs }), { wait: 10, epoch: 3, to: 39 });
  assert.equal((await next({ epochs: epochs.slice(0, 2), rpc: node(chain.slice(0, 34)) })).wait, 1); // 29 with 4 on top
});

test('no file when the node is on another branch than the list, or changes branch meanwhile', async () => {
  const { entry } = await next(), other = mine(chain.slice(0, 5), 30, '52');
  await assert.rejects(next({ epochs: [entry], rpc: node(other) }), /block 10 does not follow/);
  const [a, b] = [node(chain), node(mine(chain.slice(0, 15), 20, '52'))]; let n = 0;
  await assert.rejects(nextEpoch({ k, network, depth: 5, interval: 200, epochs: [], rpc: (calls) => (n++ < 3 ? swap.a : swap.b)(calls) }), /does not follow/);
  await assert.rejects(next({ epochs: [{ ...entry, to: 8 }] }), /ends at block 8/);
});
// 210 blocks, and a branch that leaves them at block 50
const long = mine([genesis], 209, '51'), swap = { a: node(long), b: node(mine(long.slice(0, 50), 180, '52')) };

test('a public file is compared, never replaced, and the upload is checked', async () => {
  const made = await next(), url = made.entry.file, other = Buffer.from('other');
  const bucket = (start, broken) => { const files = new Map(start ? [[url, start]] : []), puts = []; return { files, puts, io: { get: async (u) => files.get(u.split('?')[0]) ?? null, put: async (name, b) => { puts.push(name); files.set(`http://files/${name}`, broken ? other : b); } } }; };
  const empty = bucket(); await makePublic(made, empty.io); assert.deepEqual(empty.puts, [made.name]); assert.ok(empty.files.get(url).equals(made.file));
  await makePublic(made, empty.io); assert.equal(empty.puts.length, 1); // again: nothing to do
  const taken = bucket(other); await assert.rejects(makePublic(made, taken.io), /another file/); assert.equal(taken.puts.length, 0);
  await assert.rejects(makePublic(made, bucket(null, true).io), /not what was uploaded/);
  await assert.rejects(makePublic(made, { get: async () => { throw new Error('HTTP 500'); }, put: () => assert.fail('uploaded') }), /500/);
});

test('current.bin starts later only when the new list has been public for 15 minutes', () => {
  const MIN = 60000, at = starts(100);
  assert.deepEqual([at(99, 0), at(199, MIN), at(199, 15 * MIN), at(199, 16 * MIN), at(199, 17 * MIN)], [100, 100, 100, 200, 200]);
  const late = starts(100); late(99, 5 * MIN); assert.deepEqual([late(199, 20 * MIN), late(199, 34 * MIN), late(199, 35 * MIN)], [100, 100, 200]);
  const back = starts(100); // the old list again, from a cache: the time starts anew
  assert.deepEqual([back(199, 0), back(99, 14 * MIN), back(199, 15 * MIN), back(199, 29 * MIN), back(199, 30 * MIN)], [100, 100, 100, 100, 200]);
  const lost = starts(100); assert.deepEqual([lost(null, 0), lost(199, 1), lost(null, 5 * MIN), lost(199, 16 * MIN)], [100, 100, 100, 200]); // it could not be read for a while
  assert.equal(starts(null)(199, 0), 200); assert.throws(() => starts(null)(null), /no list/);
  assert.equal(starts(200)(99, 0), 100); // a list that ends earlier: at once
});

test('the list in this folder has no gaps, and later files are at the public address', () => {
  const { epochs } = JSON.parse(readFileSync(new URL('../epochs/index.json', import.meta.url), 'utf8'));
  epochs.forEach((e, i) => assert.deepEqual([e.epoch, e.from, e.to], [i, i * 2016, i * 2016 + 2015]));
  for (const e of epochs.slice(3)) assert.equal(e.file, `${NETWORK.files}${NETWORK.short}-epoch-${e.epoch}.dat`);
});

test('current.bin: the right blocks, uploaded before what points to them, once for each tip', async () => {
  const net = { name: 'n', page: 'http://page/', files: 'http://files/' }, puts = [], list = { epochs: [{ to: 9, lastHash: hash(chain[9]) }] }; let blocks = chain.slice(0, 21), there = null, fail = null;
  const json = async (url) => (url.startsWith('http://page/epochs/index.json') ? list : there);
  const put = async (name, body) => { if (name === fail) throw new Error('no upload'); puts.push([name, body]); }, make = () => publisher({ rpc: (c) => node(blocks)(c), json, put, network: net });
  const last = () => { const [[a, file], [b, text]] = puts.splice(0), m = JSON.parse(text); assert.deepEqual([a, b, m.file, m.bytes, m.lastHash, puts.length], ['current.bin', 'current.json', 'current.bin', file.length, hash(blocks.at(-1)), 0]); assert.deepEqual(splitBlocks(file, k.params.magic).map((x) => Buffer.from(x).toString('hex')), blocks.slice(m.from).map(HEX)); return [m.from, m.to]; };
  let once = make(); await once(0); assert.deepEqual(last(), [10, 20]); await once(0); assert.equal(puts.length, 0);
  blocks = chain.slice(0, 22); fail = 'current.json'; await assert.rejects(once(0)); puts.length = 0; fail = null; await once(0); assert.deepEqual(last(), [10, 21]); // tried again
  // a new file is listed; a restart meanwhile goes on from what is public
  list.epochs.push({ to: 19, lastHash: hash(chain[19]) }); there = { from: 10, to: 21 }; once = make(); await once(0); assert.deepEqual(last(), [10, 21]);
  blocks = chain.slice(0, 23); await once(16 * 60000); assert.deepEqual(last(), [20, 22]);
  list.epochs.push({ to: 21, lastHash: 'another chain' }); blocks = chain.slice(0, 24); await once(17 * 60000); blocks = chain.slice(0, 25); puts.length = 0; await once(99 * 60000); assert.deepEqual(last(), [20, 24]);
});

test('an upload: signed, whole, its keys not on the command line, and anything but a yes is an error', async () => {
  const home = process.env.HOME, dir = mkdtempSync(join(tmpdir(), 't5r2-')), body = Buffer.alloc(3e6, 7); let code = 200, seen;
  const server = http.createServer(async (q, r) => { const parts = []; for await (const c of q) parts.push(c); seen = { url: q.url, method: q.method, body: Buffer.concat(parts), ...q.headers }; r.writeHead(code, { location: '/' }).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); const o = { endpoint: `http://127.0.0.1:${server.address().port}/bucket` };
  try {
    process.env.HOME = dir; await assert.rejects(put('x', body, o)); mkdirSync(join(dir, '.aws'));
    writeFileSync(join(dir, '.aws/credentials'), '[other]\naws_access_key_id = no\n[r2]\naws_access_key_id = id1\naws_secret_access_key = secret1\n');
    await put('x', body, { ...o, maxAge: 5 });
    assert.deepEqual([seen.method, seen.url, seen['cache-control'], seen.body.equals(body)], ['PUT', '/bucket/testnet5/x', 'public, max-age=5', true]); assert.match(seen.authorization, /^AWS4-HMAC-SHA256 Credential=id1\//);
    for (code of [302, 403, 500]) await assert.rejects(put('x', body, o), (e) => e.message.includes(`HTTP ${code}`) && !e.message.includes('secret1'));
  } finally { process.env.HOME = home; server.close(); rmSync(dir, { recursive: true }); }
});
