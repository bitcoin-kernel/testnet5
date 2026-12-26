// A restart leaves out the scripts and signatures that were checked before, and nothing else (src/store.js, src/rules.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { k, genesis, hash, mine, peer, same } from './helpers/regtest.js';
import { Chain } from '../src/chain.js';
import { Net } from '../src/net.js';
import { NETWORK } from '../src/network.js';
import { ruleFiles, rulesOf } from '../src/rules.js';
import { BlockFile } from '../src/store.js';

const raw = (b) => Buffer.from(k.codec.encode('Block', b));
const spend = (b, script) => ({ version: 2, lockTime: 0, outputs: [{ value: 50e8 - 1000, scriptPubKey: '51' + '00'.repeat(30) }], inputs: [{ prevout: { txid: k.codec.txid(b.transactions[0]), vout: 0 }, scriptSig: script, sequence: 0xffffffff }] });
const base = mine([genesis], 101, '51');
// block 102 spends a coin with a script that fails; only a full check can tell
const failing = mine(base, 1, '51', { at: 102, with: { transactions: [spend(base[1], '6a')], fees: 1000 } });
const good = mine(base, 2, '51', { at: 102, with: { transactions: [spend(base[1], '')], fees: 1000 } });

async function folder(fn) {
  const dir = mkdtempSync(join(tmpdir(), 't5fast-')), path = join(dir, 'blocks.bin'), logs = [];
  const write = (blocks) => { const s = new BlockFile(path); s.load(); s.truncate(-1); for (const b of blocks) s.append(raw(b)); s.close(); };
  const note = (height, h, rules = 'r1') => writeFileSync(`${path}.checked`, JSON.stringify({ height, hash: h, rules }));
  const start = (o = {}, rules = 'r1') => { const chain = new Chain(k), store = new BlockFile(path, { rules, log: (l) => logs.push(l) }), skipped = store.putOn(chain, o); return { chain, store, skipped }; };
  try { await fn({ path, write, note, start, logs }); } finally { rmSync(dir, { recursive: true }); }
}

test('scripts are left out only up to the noted block, under the same rules, and never with full', () => folder(({ write, note, start }) => {
  const at = failing.length - 1, from = (o, rules) => { write(failing); const { chain, store, skipped } = start(o, rules); store.close(); return [chain.height, skipped]; };
  assert.deepEqual(from(), [101, -1]); // no note
  note(at, hash(failing[at])); assert.deepEqual(from(), [102, 102]); // this is what is trusted
  assert.deepEqual(from({ full: true }), [101, -1]);
  assert.deepEqual(from({}, 'r2'), [101, -1]);
  assert.deepEqual(from({}, null), [101, -1]);
  note(at - 1, hash(failing[at - 1])); assert.deepEqual(from(), [101, 101]);
  note(at, hash(failing[at - 1])); assert.deepEqual(from(), [101, -1]); // another block there
  note(at + 5, hash(failing[at])); assert.deepEqual(from(), [101, -1]); // no block there
  for (const h of [-1, 1.5, '102', null]) { note(h, hash(failing[at])); assert.deepEqual(from(), [101, -1]); }
}));

test('a damaged note counts as none', () => folder(({ path, write, start }) => {
  for (const text of ['', '{', 'null', '[]', '{"height":102}']) { write(failing); writeFileSync(`${path}.checked`, text); const { chain, store, skipped } = start(); store.close(); assert.deepEqual([chain.height, skipped], [101, -1], text); }
}));

test('everything else is still checked: a changed block is dropped, with all after it', () => folder(({ path, write, note, start, logs }) => {
  write(good); note(103, hash(good[103]));
  const bytes = readFileSync(path), at = bytes.indexOf(Buffer.from(k.codec.encodeHex('Transaction', good[102].transactions[1]), 'hex')); assert.ok(at > 0);
  bytes[at + 50] ^= 1; writeFileSync(path, bytes);
  const { chain, store } = start(); assert.equal(chain.height, 101); assert.match(logs[0], /stored block 102 dropped/); assert.equal(store.ends.length, 102); store.close();
}));

test('everything else is still checked: a block that pays its miner too much is dropped', () => folder(({ write, note, start, logs }) => {
  const greedy = mine(base, 1, '51', { at: 102, with: { fees: 1000 } }); // links and merkle root are right
  write(greedy); note(102, hash(greedy[102])); const { chain, store } = start(); store.close(); assert.equal(chain.height, 101); assert.match(logs[0], /bad-cb-amount/);
}));

test('the node notes its tip after a sync and a reorg, and comes back the same', () => folder(async ({ path, write, start }) => {
  write([genesis]);
  const noted = () => JSON.parse(readFileSync(`${path}.checked`, 'utf8')), one = start();
  const net = new Net(k, one.chain, { peers: [], log: () => {}, store: one.store }), from = (p) => { net.peers.set(p.host, p); return net.sync(); };
  await from(peer('a', good)); assert.deepEqual(noted(), { height: 103, hash: hash(good[103]), rules: 'r1' });
  net.peers.clear(); const other = mine(good.slice(0, 102), 4, '52'); await from(peer('b', other)); assert.deepEqual(noted(), { height: 105, hash: hash(other[105]), rules: 'r1' });
  one.store.close(); assert.ok(!existsSync(`${path}.checked.new`));
  const two = start(); two.store.close(); assert.equal(two.skipped, 105); same(two.chain, one.chain);
}));

test('no note runs ahead of the file', () => folder(({ path, write, start }) => {
  write(base); const { chain, store } = start(); chain.connect(good[102]); store.noteChecked(chain); // not written to disk
  assert.ok(!existsSync(`${path}.checked`)); store.append(raw(good[102])); store.noteChecked(chain); assert.ok(existsSync(`${path}.checked`)); store.close();
}));

test('a note that cannot be written is said once, and the node goes on, to its next peer too', () => folder(async ({ path, write, start, logs }) => {
  write([genesis]); mkdirSync(`${path}.checked.new`); // so writing it fails
  const { chain, store } = start(), net = new Net(k, chain, { peers: [], log: () => {}, store }), silent = { ...peer('silent', good), waitFor: async () => { throw new Error('timeout'); } };
  for (const p of [silent, peer('a', good)]) net.peers.set(p.host, p);
  await net.sync(); assert.equal(chain.height, 103); assert.ok(!net.peers.has('silent')); store.noteChecked(chain);
  assert.equal(logs.length, 1); assert.match(logs[0], /could not note/);
  rmSync(`${path}.checked.new`, { recursive: true }); store.noteChecked(chain); assert.ok(existsSync(`${path}.checked`)); store.close();
}));

test('node.js: the first start checks everything, the next leaves out what was checked, --full does not', () => folder(async ({ path }) => {
  const bytes = readFileSync(new URL('../epochs/epoch-0.bin', import.meta.url)); let at = 0;
  for (let i = 0; i < 100; i++) at += 4 + bytes.readUInt32LE(at);
  writeFileSync(path, bytes.subarray(0, at));
  const run = (...more) => new Promise((done, fail) => { // no node listens on this computer's port 18353, so it stays without peers
    const child = spawn(process.execPath, [new URL('../src/node.js', import.meta.url).pathname, '--api', '0', '--peers', '127.0.0.1', '--data', dirname(path), ...more]); let text = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { text += d; if (/API on/.test(text)) child.kill('SIGTERM'); });
    child.on('error', fail); child.on('exit', () => done(text));
  });
  const before = /up to block 99 were checked before/;
  let text = await run(); assert.match(text, /validated 100 stored blocks/); assert.doesNotMatch(text, before);
  assert.match(await run(), before); text = await run('--full'); assert.match(text, /validated 100/); assert.doesNotMatch(text, before);
}));

test('the fingerprint covers every file the checks use, and changes with each', () => {
  const files = ruleFiles(), seen = new Set(), look = (path) => {
    if (seen.has(path)) return; seen.add(path); assert.ok(files.includes(path), path);
    for (const [, name] of readFileSync(path, 'utf8').matchAll(/(?:from |import\()'([^']+)'/g)) if (!name.startsWith('node:')) look(name.startsWith('.') ? resolve(dirname(path), name) : new URL(import.meta.resolve(name)).pathname);
  };
  for (const f of files.filter((x) => /\/(chain|kernel)\.js$/.test(x))) look(f);
  assert.ok(seen.size > 8 && files.some((f) => f.endsWith('schema/validate.jsonld')) && readdirSync(new URL('../src', import.meta.url)).filter((f) => f.endsWith('.jsonld')).every((name) => files.some((f) => f.endsWith(`src/${name}`))));
  const id = rulesOf(NETWORK), dir = mkdtempSync(join(tmpdir(), 't5rules-'));
  try {
    assert.equal(rulesOf(NETWORK), id); assert.notEqual(rulesOf({ ...NETWORK, id: 'btc:other' }), id); assert.notEqual(rulesOf({ ...NETWORK, overlays: ['testnet5'] }), id);
    for (const [i, f] of files.entries()) { const copy = join(dir, basename(f)); copyFileSync(f, copy); assert.equal(rulesOf(NETWORK, files.with(i, copy)), id); writeFileSync(copy, readFileSync(f, 'utf8') + ' '); assert.notEqual(rulesOf(NETWORK, files.with(i, copy)), id, f); }
  } finally { rmSync(dir, { recursive: true }); }
});
