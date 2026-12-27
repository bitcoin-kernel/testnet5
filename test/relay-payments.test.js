// tools/relay-payments.js as a program, with a stand-in relay: through a node, and through sendtx.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashOf } from '../src/nostr-tx.js';

const at = (p) => fileURLToPath(new URL(p, import.meta.url));

// runs it until `last` has been printed -> the lines, without their times
async function run(args, last) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-')), key = join(dir, 'key');
  writeFileSync(key, '11'.repeat(32), { mode: 0o600 });
  const p = spawn(process.execPath, ['--import', new URL('helpers/relay-stand-in.js', import.meta.url).href, at('../tools/relay-payments.js'), '--relays', 'ws://stand-in', '--key', key, ...args]);
  let out = '';
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`did not get to "${last}":\n${out}`)), 15000);
      for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { out += d; if (out.includes(last)) { clearTimeout(t); setTimeout(resolve, 200); } });
    });
  } finally { p.kill(); rmSync(dir, { recursive: true }); }
  return out.trim().split('\n').map((l) => l.replace(/^\[.*?\] /, ''));
}
const replies = (lines) => lines.filter((l) => l.startsWith('posted: ')).map((l) => JSON.parse(l.slice(8))).map((e) => [e.tags.find((t) => t[0] === 'x')[1], e.tags.find((t) => t[0] === 'status')[1]]);

test('through sendtx: each payment once, and only what came round is answered', async () => {
  const lines = await run(['--sendtx', at('helpers/sendtx-stand-in.js'), '--node', 'http://127.0.0.1:1'], 'not known to be passed on');
  assert.deepEqual(lines.filter((l) => l.startsWith('sendtx: ')), ['sendtx: aa tbtc5 {"p2p":true}', 'sendtx: bb tbtc5 {"p2p":true}']);
  assert.ok(lines.includes(`passed on: ${'cc'.repeat(32)}`) && lines.includes('not known to be passed on: no other node has announced it'));
  assert.deepEqual(replies(lines), [[await hashOf('aa'.repeat(60)), 'taken']]);
});

test('through a node, as before: a final refusal is answered too', async () => {
  const got = [];
  const node = http.createServer((q, s) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { got.push([q.method, q.url, b.slice(0, 2)]); s.statusCode = b.startsWith('aa') ? 200 : 400; s.end(b.startsWith('aa') ? 'cc'.repeat(32) : 'malformed'); }); });
  await new Promise((r) => node.listen(0, '127.0.0.1', r));
  try {
    const lines = await run(['--node', `http://127.0.0.1:${node.address().port}`], 'refused: malformed');
    assert.deepEqual(got, [['POST', '/tx', 'aa'], ['POST', '/tx', 'bb']]);
    assert.deepEqual(replies(lines), [[await hashOf('aa'.repeat(60)), 'taken'], [await hashOf('bb'.repeat(60)), 'refused']]);
  } finally { node.close(); }
});
