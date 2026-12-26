// Good and bad blocks, given to our chain and to Bitcoin Core: both have to say the same. On regtest, where
// Core enforces BIP54 from block 1 and a difficulty period is 144 blocks. Needs a Core that has BIP54:
//
//   BITCOIND=/path/to/bitcoind node --test test/core-blocks.test.js
//
// Its node is new, offline and in a temporary folder. Set SHOW=1 to see every block's two verdicts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKernel } from '@bitcoin-desktop/schema/codec/kernel.js';
import { Miner } from '@bitcoin-desktop/schema/codec/mine.js';
import { loadOverlays } from '../src/kernel.js';
import { Chain } from '../src/chain.js';
import { genesis } from './helpers/regtest.js';

const { BITCOIND, SHOW } = process.env, PORT = 18497;
const load = async (p) => JSON.parse(await readFile(new URL(import.meta.resolve('@bitcoin-desktop/schema/' + p)), 'utf8'));

async function startCore(now) {
  const dir = mkdtempSync(join(tmpdir(), 't5core-'));
  const p = spawn(BITCOIND, ['-regtest', `-datadir=${dir}`, `-rpcport=${PORT}`, '-listen=0', '-connect=0', '-dnsseed=0', '-server', `-mocktime=${now}`], { stdio: 'ignore' });
  const gone = new Promise((r) => { p.on('exit', r); p.on('error', r); });
  const rpc = async (method, ...params) => {
    const auth = 'Basic ' + Buffer.from(await readFile(join(dir, 'regtest', '.cookie'))).toString('base64');
    const r = await (await fetch(`http://127.0.0.1:${PORT}`, { method: 'POST', headers: { authorization: auth }, body: JSON.stringify({ method, params }) })).json();
    if (r.error) throw new Error(r.error.message);
    return r.result;
  };
  const stop = async () => { p.kill(); await gone; rmSync(dir, { recursive: true }); };
  for (let i = 0; ; i++) {
    try { await rpc('getblockcount'); return { rpc, stop }; } catch (e) { if (i > 100 || p.exitCode !== null) { await stop(); throw e; } }
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('our chain and Bitcoin Core give the same verdict on good and bad blocks', { skip: !BITCOIND && 'set BITCOIND to run it' }, async () => {
  const chainSchema = await load('schema/chain.jsonld');
  Object.assign(chainSchema['@graph'].find((n) => n['@id'] === 'btc:regtest'),
    { difficultyAdjustmentInterval: 144, timewarpFix: true, maxTimewarp: 7200, bip54Height: 1, bip54MaxTxSigops: 2500 });
  const k = createKernel({ core: await load('schema/core.jsonld'), proof: await load('schema/proof.jsonld'), script: await load('schema/script.jsonld'),
    chain: chainSchema, validate: await load('schema/validate.jsonld'), network: 'btc:regtest', overlays: await loadOverlays(['bip54']) });
  const { codec } = k, miner = new Miner(codec, k.params), NOW = genesis.header.time + 1000 * 600;
  const chain = new Chain(k); chain.setGenesis(genesis);
  const core = await startCore(NOW);
  const differ = [], aim = []; let judged = 0, bad = 0;

  // ---- building ----
  const PAD = '00'.repeat(8); // or our coinbases would be 64 bytes at some heights, which BIP54 forbids
  const hexOf = (b) => Buffer.from(codec.encode('Block', b)).toString('hex');
  const next = () => chain.height + 1;
  const mtp = () => k.headers.medianTimePast(chain.headers.slice(-11));
  const setRoot = (b) => { b.header.merkleRoot = codec.merkleRoot(b.transactions.map((t) => codec.txid(t))); };
  // cb changes the coinbase, body the finished block (the Merkle root follows), head the header; lucky: false = without enough work
  function block({ txs = [], time = chain.headers.at(-1).time + 1, extra = 0, cb, body, head, lucky = true } = {}) {
    const height = next();
    const b = miner.assemble({ prevHash: chain.tip, height, bits: 0x207fffff, time, scriptPubKey: '51', transactions: txs, fees: extra });
    Object.assign(b.transactions[0], { lockTime: height - 1 }); Object.assign(b.transactions[0].inputs[0], { sequence: 0xfffffffe, scriptSig: b.transactions[0].inputs[0].scriptSig + PAD });
    cb?.(b.transactions[0], b); setRoot(b); body?.(b); head?.(b.header);
    const target = codec.expandCompact(0x207fffff);
    while ((BigInt('0x' + codec.blockHash(b.header)) <= target) !== lucky) b.header.nonce++;
    return b;
  }
  const NULLID = '0'.repeat(64), SEQ = 0xffffffff;
  const pay = (coins, outs, o = {}) => ({ version: 2, lockTime: 0, witness: coins.some((c) => c.witness) ? coins.map((c) => c.witness ?? []) : [],
    inputs: coins.map((c) => ({ prevout: { txid: c.txid, vout: c.vout }, scriptSig: c.sig ?? '', sequence: c.seq ?? SEQ })),
    outputs: outs.map((s) => (typeof s === 'string' ? { value: 1000, scriptPubKey: s } : s)), ...o });
  let used = 1; // block rewards, oldest first: anyone may spend them (OP_1)
  const reward = (height = used++) => ({ txid: codec.txid(chain.blocks[height].transactions[0]), vout: 0, value: chain.blocks[height].transactions[0].outputs[0].value });
  const push = (hex) => { const n = hex.length / 2; return (n < 76 ? n.toString(16).padStart(2, '0') : n < 256 ? '4c' + n.toString(16).padStart(2, '0') : '4d' + (n & 255).toString(16).padStart(2, '0') + (n >> 8).toString(16).padStart(2, '0')) + hex; };

  // ---- judging: `want` is Core's reason, or null for a valid block ----
  async function judge(name, b, want) {
    const raw = hexOf(b), before = chain.height; let ours = null;
    // the bytes, as from a peer; headers first, as in Net.sync
    try { const got = codec.decode('Block', raw); chain.checkHeaders(before, [got.header], NOW); chain.connect(got); } catch (e) { ours = e.message; }
    // (submitblock puts back a coinbase witness that is missing altogether, so that case can't be tested this way)
    const theirs = await core.rpc('submitblock', raw);
    judged++; if (want) bad++;
    if (SHOW) console.log(`${want ? 'bad ' : 'good'}  ${name}\n        Core: ${theirs ?? 'accepted'}\n        ours: ${ours?.replace(/^(block|header) \d+ [0-9a-f]+… /, '') ?? 'accepted'}`);
    if (!ours !== !theirs) {
      differ.push(`${name}: Core says ${theirs ?? 'valid'}, we say ${ours ?? 'valid'}`);
      if (!ours) chain.truncate(before); else await core.rpc('invalidateblock', codec.blockHash(b.header));
    }
    if (theirs !== want) aim.push(`${name}: made for ${want}, Core says ${theirs}`); // then it doesn't test what it says
    assert.equal(chain.tip, await core.rpc('getbestblockhash'), name);
  }
  const good = (name, o) => judge(name, block(o), null), refuse = (name, want, o) => judge(name, block(o), want);
  async function grow(to, time) { while (chain.height < to) { const b = block(time ? { time: time() } : {}); chain.connect(b); const r = await core.rpc('submitblock', hexOf(b)); assert.equal(r, null); } }
  // coins with these scripts, made in a block of their own
  async function coins(...scripts) { const tx = pay([reward()], [...scripts.map((scriptPubKey) => ({ value: 100000, scriptPubKey })), '6a']); await good('(making coins)', { txs: [tx] }); return scripts.map((_, vout) => ({ txid: codec.txid(tx), vout })); }

  try {
    // ---- time, with BIP54's two rules at the edges of a difficulty period ----
    const step = () => chain.headers.at(-1).time + 600;
    await grow(142, step);
    await good('last block of a period, well ahead', { time: step() + 20000 });
    const late = chain.headers.at(-1).time;
    await refuse('BIP54: a period starting 7,201 s before the last block', 'time-timewarp-attack', { time: late - 7201 });
    await good('BIP54: a period starting 7,200 s before the last block', { time: late - 7200 });
    const start = chain.headers.at(-1).time;
    await grow(286, () => mtp() + 1);
    await refuse('BIP54: a period that ends 1 s before it began', 'time-negative-interval', { time: start - 1 });
    await good('BIP54: a period that ends when it began', { time: start });
    await grow(299, step);
    await refuse('time equal to the median of the last 11', 'time-too-old', { time: mtp() });
    await good('time 1 s after that median', { time: mtp() + 1 });
    await refuse('time 7,201 s in the future', 'time-too-new', { time: NOW + 7201 });
    await refuse('not enough work', 'high-hash', { lucky: false });
    await refuse('another difficulty than the one due', 'bad-diffbits', { head: (h) => { h.bits = 0x207ffffe; } });
    for (const v of [1, 2, 3, 0, -1]) await refuse(`version ${v}`, `bad-version(0x${(v >>> 0).toString(16).padStart(8, '0')})`, { head: (h) => { h.version = v; } });

    // ---- the coinbase ----
    const h = () => next();
    await refuse('BIP54: coinbase locktime 0', 'bad-cb-locktime', { cb: (c) => { c.lockTime = 0; } });
    await refuse('BIP54: coinbase locktime one too low', 'bad-cb-locktime', { cb: (c) => { c.lockTime = h() - 2; } });
    await refuse('BIP54: coinbase locktime one too high', 'bad-txns-nonfinal', { cb: (c) => { c.lockTime = h(); } });
    await refuse('BIP54: coinbase locktime switched off by its sequence', 'bad-cb-sequence', { cb: (c) => { c.inputs[0].sequence = SEQ; } });
    await good('BIP54: coinbase sequence 0', { cb: (c) => { c.inputs[0].sequence = 0; } });
    await refuse('coinbase with another height', 'bad-cb-height', { cb: (c) => { c.inputs[0].scriptSig = miner.coinbaseScriptSig(h() + 1) + PAD; } });
    await refuse('coinbase script of 101 bytes', 'bad-cb-length', { cb: (c) => { c.inputs[0].scriptSig = c.inputs[0].scriptSig.padEnd(202, '0'); } });
    await good('coinbase script of 100 bytes', { cb: (c) => { c.inputs[0].scriptSig = c.inputs[0].scriptSig.padEnd(200, '0'); } });
    await refuse('reward 1 sat too high', 'bad-cb-amount', { extra: 1 });
    { const c = reward(), fee = 777; const tx = () => pay([c], [{ value: c.value - fee, scriptPubKey: '51' }]);
      await refuse('reward and fees, 1 sat too high', 'bad-cb-amount', { txs: [tx()], extra: fee + 1 });
      await good('reward and fees exactly', { txs: [tx()], extra: fee }); }
    await refuse('no transactions', 'bad-txnmrklroot', { body: (b) => { b.transactions = []; } });
    await refuse('no coinbase', 'bad-cb-missing', { body: (b) => { b.transactions = [pay([reward(used)], ['51'])]; setRoot(b); } });
    await refuse('two coinbases', 'bad-cb-multiple', { body: (b) => { b.transactions.push({ ...b.transactions[0], version: 1 }); setRoot(b); } });

    // ---- what a transaction may look like ----
    const one = (name, want, f) => judge(name, block({ txs: [f(reward(want ? used : used++))] }), want);
    await refuse('wrong Merkle root', 'bad-txnmrklroot', { head: (x) => { x.merkleRoot = 'ab'.repeat(32); } });
    await refuse('last transactions repeated (same Merkle root)', 'bad-txns-duplicate', { txs: [pay([reward(used)], ['51']), pay([reward(used + 1)], ['51'])], body: (b) => { b.transactions.push(b.transactions[2]); } });
    await one('no outputs', 'bad-txns-vout-empty', (c) => pay([c], []));
    await one('the same coin twice in one transaction', 'bad-txns-inputs-duplicate', (c) => pay([c, c], ['51']));
    await one('an output above 21 million', 'bad-txns-vout-toolarge', (c) => pay([c], [{ value: 21e14 + 1, scriptPubKey: '51' }]));
    await one('a negative output, made up for by another', 'bad-txns-vout-negative', (c) => pay([c], [{ value: -1, scriptPubKey: '51' }, '51']));
    await one('outputs above 21 million together', 'bad-txns-txouttotal-toolarge', (c) => pay([c], [{ value: 21e14, scriptPubKey: '51' }, '51']));
    await one('an empty prevout next to a real coin', 'bad-txns-prevout-null', (c) => pay([c, { txid: NULLID, vout: SEQ }], ['51']));
    await one('pays out 1 sat more than it has', 'bad-txns-in-belowout', (c) => pay([c], [{ value: c.value + 1, scriptPubKey: '51' }]));
    const at = (n) => (c) => pay([c], ['6a' + '00'.repeat(n - 61)]); // n bytes without witness
    await one('BIP54: a transaction of 64 bytes', 'bad-txns-size', at(64));
    await one('BIP54: 63 bytes', null, at(63));
    await one('BIP54: 65 bytes', null, at(65));
    { const [w] = await coins('0020' + '4ae81572f06e1b88fd5ced7a1a000945432e83e1551e6f721ee9c00b8cc33260'); // P2WSH of OP_1
      await refuse('BIP54: 64 bytes, and a witness', 'bad-txns-size', { txs: [at(64)({ ...w, witness: ['51'] })] });
      await good('BIP54: 64 bytes only with its witness', { txs: [pay([{ ...w, witness: ['51'] }], [''])] }); }
    await refuse('BIP54: a coinbase of 64 bytes', 'bad-txns-size', { cb: (c) => { c.inputs[0].scriptSig = c.inputs[0].scriptSig.slice(0, 6); c.outputs[0].scriptPubKey = '51'; } });

    // ---- coins ----
    await one('a coin that does not exist', 'bad-txns-inputs-missingorspent', () => pay([{ txid: 'ab'.repeat(32), vout: 0 }], ['51']));
    await one('an output number that does not exist', 'bad-txns-inputs-missingorspent', (c) => pay([{ ...c, vout: 1 }], ['51']));
    await refuse('a coin spent in an earlier block', 'bad-txns-inputs-missingorspent', { txs: [pay([reward(1)], ['51'])] });
    await refuse('a coin spent twice in one block', 'bad-txns-inputs-missingorspent', { txs: [pay([reward(used)], ['51']), pay([reward(used)], ['52'])] });
    { const a = pay([reward()], ['51']), b = pay([{ txid: codec.txid(a), vout: 0 }], ['']);
      await refuse('a coin spent before it is made', 'bad-txns-inputs-missingorspent', { txs: [b, a] });
      await good('a coin made and spent in one block', { txs: [a, b] }); }
    await refuse('a block reward spent after 99 blocks', 'bad-txns-premature-spend-of-coinbase', { txs: [pay([reward(h() - 99)], ['51'])] });
    await good('a block reward spent after 100 blocks', { txs: [pay([reward(h() - 100)], ['51'])] });
    await refuse('its own block reward spent', 'bad-txns-premature-spend-of-coinbase', { body: (b) => { b.transactions.push(pay([{ txid: codec.txid(b.transactions[0]), vout: 0 }], ['51'])); setRoot(b); } });

    // ---- time locks ----
    const lock = (name, want, lockTime, seq = 0) => one(name, want, (c) => pay([{ ...c, seq }], ['51'], { lockTime }));
    await lock('locktime at this height', 'bad-txns-nonfinal', h());
    await lock('locktime one below', null, h() - 1);
    await lock('locktime at this height, switched off', null, h(), SEQ);
    await lock('locktime at the median time', 'bad-txns-nonfinal', mtp());
    await lock('locktime 1 s below', null, mtp() - 1);
    { const [c] = await coins('51'); await grow(chain.height + 5, step); const age = h() - chain.txAt.get(c.txid).height;
      await refuse('BIP68: one block too young', 'bad-txns-nonfinal', { txs: [pay([{ ...c, seq: age + 1 }], ['51'])] });
      await good('BIP68: just old enough', { txs: [pay([{ ...c, seq: age }], ['51'])] }); }
    { const [c, d] = await coins('51', '51'); const from = chain.txAt.get(c.txid).height; await grow(chain.height + 12, step);
      const units = () => Math.floor((mtp() - k.headers.medianTimePast(chain.headers.slice(from - 11, from))) / 512);
      await refuse('BIP68: 512 s too young', 'bad-txns-nonfinal', { txs: [pay([{ ...c, seq: 0x400000 | (units() + 1) }], ['51'])] });
      await good('BIP68: just old enough in seconds', { txs: [pay([{ ...c, seq: 0x400000 | units() }], ['51'])] });
      await good('BIP68: not for version 1', { txs: [pay([{ ...d, seq: 60000 }], ['51'], { version: 1 })] }); }

    // ---- scripts ----
    const FAIL = 'block-script-verify-flag-failed';
    const fails = async (name, why, script, ...bads) => { const [c] = await coins(script); for (const [i, x] of bads.entries()) await judge(`${name} (${i + 1})`, block({ txs: [pay([{ ...c, ...x }], ['51', '6a'], x.tx)] }), `${FAIL} (${why[i] ?? why[0]})`); return c; };
    const FALSE = 'Script evaluated without error but finished with a false/empty top stack element';
    await fails('a script that ends false', [FALSE], '00', {});
    { const c = await fails('BIP147: a multisig dummy that is not empty', ['Dummy CHECKMULTISIG argument must be zero'], '0000ae', { sig: '51' });
      await good('BIP147: an empty one', { txs: [pay([{ ...c, sig: '00' }], ['51'])] }); }
    { const n = h() + 20, s = push((n & 255).toString(16).padStart(2, '0') + (n >> 8).toString(16).padStart(2, '0')) + 'b175' + '51';
      const c = await fails('BIP65: locktime below the script\'s', ['Locktime requirement not satisfied'], s, { seq: 0, tx: { lockTime: h() - 1 } });
      await grow(n, step); await good('BIP65: at the script\'s', { txs: [pay([{ ...c, seq: 0 }], ['51'], { lockTime: n })] }); }
    { const c = await fails('BIP112: sequence below the script\'s', ['Locktime requirement not satisfied'], '53b27551', { seq: 1 }); await grow(chain.height + 3, step);
      await good('BIP112: at the script\'s', { txs: [pay([{ ...c, seq: 3 }], ['51'])] }); }
    await fails('BIP66: a signature that is no DER', ['Non-canonical DER signature'], '21' + '02' + '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' + 'ac', { sig: '020101' });
    await fails('BIP341: a signature that is not valid', ['Invalid Schnorr signature'], '5120' + '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', { witness: ['01'.repeat(64)] });
    await fails('BIP141: a witness for a coin without one', ['Witness provided for non-witness script'], '51', { witness: ['01'] });

    // ---- the witness commitment ----
    { const [c] = await coins('0020' + '4ae81572f06e1b88fd5ced7a1a000945432e83e1551e6f721ee9c00b8cc33260'); const txs = [pay([{ ...c, witness: ['51'] }], ['51'])];
      await refuse('BIP141: no commitment', 'unexpected-witness', { txs, cb: (x) => { x.outputs.pop(); x.witness = []; } });
      await refuse('BIP141: a commitment to something else', 'bad-witness-merkle-match', { txs, cb: (x) => { x.outputs[1].scriptPubKey = '6a24aa21a9ed' + '00'.repeat(32); } });
      await refuse('BIP141: a reserved value of 31 bytes', 'bad-witness-nonce-size', { txs, cb: (x) => { x.witness = [['00'.repeat(31)]]; } });
      await refuse('BIP141: the last of two commitments counts', 'bad-witness-merkle-match', { txs, cb: (x) => { x.outputs.push({ value: 0, scriptPubKey: '6a24aa21a9ed' + '00'.repeat(32) }); } });
      await good('BIP141: a right one after a wrong one', { txs, cb: (x) => { x.outputs.splice(1, 0, { value: 0, scriptPubKey: '6a24aa21a9ed' + '00'.repeat(32) }); } }); }

    // ---- size and signature checks of a block ----
    { const c = reward(), fit = (n) => ({ txs: [pay([c], ['6a' + '00'.repeat(n)])] }); const room = (4000000 - k.blocks.blockWeight(block(fit(900000)))) / 4 + 900000;
      await refuse('weight 4,000,004', 'bad-blk-length', fit(room + 1)); await good('weight 4,000,000', fit(room)); }
    { const c = reward(); await refuse('20,001 signature checks in a block', 'bad-blk-sigops', { txs: [pay([c], ['ac'.repeat(20001)])] }); await good('20,000', { txs: [pay([c], ['ac'.repeat(20000)])] }); }

    // ---- BIP54's signature checks per transaction: in branches that never run, so that only the count matters ----
    const LEGACY = 'bad-txns-legacy-sigops', dead = (ops) => `0063${ops}6851`, ms = (n) => 'ae'.repeat(n), cs = (n) => 'ac'.repeat(n);
    const { sha256, hash160 } = await import('@bitcoin-desktop/schema/codec/hash.js'); const hx = (b) => Buffer.from(b).toString('hex'), by = (s) => Uint8Array.from(Buffer.from(s, 'hex'));
    const p2sh = (s) => `a914${hx(hash160(by(s)))}87`, p2wsh = (s) => `0020${hx(sha256(by(s)))}`;
    const counts = async (name, want, list) => { const made = await coins(...list.map((x) => x.spk)); await judge(`BIP54: ${name}`, block({ txs: [pay(made.map((c, i) => ({ ...c, ...list[i] })), ['51'])] }), want); };
    const EXTRA = { sig: '0063ac68' };
    await counts('2,500 checks in the spent script', null, [{ spk: dead(ms(125)) }]);
    await counts('2,501', LEGACY, [{ spk: dead(ms(125) + 'ac') }]);
    await counts('2,501, one of them in the input', LEGACY, [{ spk: dead(ms(125)), ...EXTRA }]);
    await counts('2,500, one of them in the input', null, [{ spk: dead(ms(124) + cs(19)), ...EXTRA }]);
    await counts('2,500 over two inputs', null, [{ spk: dead(ms(62) + cs(10)) }, { spk: dead(ms(62) + cs(10)) }]);
    await counts('2,501 over two inputs', LEGACY, [{ spk: dead(ms(62) + cs(10)) }, { spk: dead(ms(62) + cs(11)) }]);
    await counts('16-key multisigs count 16: 2,500', null, [{ spk: dead('60ae'.repeat(156) + cs(4)) }]);
    await counts('16-key multisigs count 16: 2,501', LEGACY, [{ spk: dead('60ae'.repeat(156) + cs(5)) }]);
    await counts('a key count of 0 or -1 counts 20: 2,500', null, [{ spk: dead('00ae4fae'.repeat(62) + ms(1)) }]);
    await counts('a key count of 0 or -1 counts 20: 2,501', LEGACY, [{ spk: dead('00ae4fae'.repeat(62) + ms(1) + 'ac') }]);
    await counts('the verify kinds count too: 2,501', LEGACY, [{ spk: dead('af'.repeat(125) + 'ad') }]);
    await counts('bytes inside a push do not count', null, [{ spk: dead(ms(125) + '4b' + cs(75)) }]);
    { const s = dead(ms(125)), t = dead(ms(125) + 'ac');
      await counts('P2SH, 2,500', null, [{ spk: p2sh(s), sig: push(s) }]);
      await counts('P2SH, 2,501', LEGACY, [{ spk: p2sh(t), sig: push(t) }]);
      await counts('P2WSH does not count', null, [{ spk: p2wsh(t), witness: [t] }]);
      await counts('P2WSH in P2SH does not count', null, [{ spk: p2sh(p2wsh(t)), sig: push(p2wsh(t)), witness: [t] }]);
      const [a, b] = await coins(s, s); await good('BIP54: 5,000 in one block, 2,500 in each of two transactions', { txs: [pay([a], ['51']), pay([b], ['51'])] }); }
    // the block's own limit is a cost of 80,000: 4 for each check, but 1 for one in a witness
    { const s = dead(cs(100)), [a, b] = await coins(p2sh(s), p2wsh(s)); const c = [{ ...a, sig: push(s) }, { ...b, witness: [s] }];
      await refuse('signature checks that cost 80,004, some in P2SH and in a witness', 'bad-blk-sigops', { txs: [pay(c, [cs(19876)])] });
      await good('80,000', { txs: [pay(c, [cs(19875)])] }); }
    await refuse('BIP54: checks in new outputs do not count here, but do in the block', 'bad-blk-sigops', { txs: [pay([reward(used)], [ms(1001)])] });

    console.log(`${judged} blocks judged (${bad} bad), ${differ.length} different`);
    assert.deepEqual(differ, []); assert.deepEqual(aim, []);
  } finally { await core.stop(); }
});
