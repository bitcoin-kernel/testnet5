// Signing for Nostr with a key from a file (tools/signer.js), and the announcement of a tip read back by the pages' code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyNostrEvent } from '@bitcoin-desktop/schema/codec/nostr.js';
import { k, genesis, mine } from './helpers/regtest.js';
import { pubkeyOf } from './helpers/sign.js';
import { headersEvent, tipIn } from '../src/nip333.js';
import { replyEvent, replyIn } from '../src/nostr-tx.js';
import { signer } from '../tools/signer.js';

const KEY = '07'.repeat(32), PUB = pubkeyOf(KEY);
const withFile = (text, mode, fn) => { const dir = mkdtempSync(join(tmpdir(), 't5key-')), file = join(dir, 'key'); try { writeFileSync(file, text); chmodSync(file, mode); fn(file); } finally { rmSync(dir, { recursive: true }); } };

test('events are signed so that the pages take them', () => withFile(`${KEY}\n`, 0o600, (file) => {
  const s = signer(file, PUB), headers = mine([genesis], 12, '51').slice(1).map((b) => k.codec.encodeHex('BlockHeader', b.header)); assert.equal(s.pubkey, PUB);
  const tip = tipIn(k, verifyNostrEvent, { short: 'x', tipKey: PUB }, s.sign(headersEvent({ short: 'x' }, headers, 12)));
  assert.deepEqual([tip.tip, tip.firstHeight, tip.headers.length], [12, 1, 12]);
  const now = Math.floor(Date.now() / 1000), reply = s.sign(replyEvent('aa', 'bb', false, 'é "why"', PUB, now));
  assert.ok(verifyNostrEvent(reply)); assert.deepEqual(replyIn('aa', PUB, reply), { hash: 'bb', ok: false, why: 'é "why"', at: now });
  assert.ok(!verifyNostrEvent({ ...reply, content: 'x' }));
}));

test('a file that others can read, that has no key or another key is refused, without showing what is in it', () => {
  for (const [text, mode, expected, why] of [[KEY, 0o640, PUB, /chmod 600/], [KEY, 0o604, PUB, /chmod 600/], ['nsec1abc', 0o600, PUB, /not a key/], [KEY + '00', 0o600, PUB, /not a key/], ['', 0o600, PUB, /not a key/], [KEY, 0o600, 'ab'.repeat(32), /expects abab/], [KEY, 0o600, null, /expects null/]])
    withFile(text, mode, (file) => assert.throws(() => signer(file, expected), (e) => why.test(e.message) && (!text || !e.message.includes(text))));
});
