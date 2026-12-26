// Nostr names as places to pay: read exactly, or refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressToScript } from '@bitcoin-desktop/schema/codec/script.js';
import { publicKeyFromPrivate } from '@bitcoin-desktop/schema/codec/secp256k1.js';
import { bytesToHex } from '@bitcoin-desktop/schema/codec/hash.js';
import { k } from './helpers/regtest.js';
import { nostrKey, npubOf, didOf } from '../src/nostr-name.js';

// the example of the did:nostr spec, and the one of NIP-19
const DID = '124c0fa99407182ece5a24fad9b7f6674902fc422843d3128d38a0afbee0fdd2', NIP19 = '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e';

test('did:nostr and npub are the same key, as in the specs', () => {
  assert.equal(npubOf(DID), 'npub1zfxql2v5quvzanj6ynadndlkvays9lzz9ppaxy5d8zs2l0hqlhfq8fdyst');
  assert.equal(npubOf(NIP19), 'npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg');
  for (const key of [DID, NIP19]) for (const t of [didOf(key), ` ${npubOf(key)}\n`, npubOf(key).toUpperCase(), `nostr:${npubOf(key)}`, didOf(key.toUpperCase())]) assert.equal(nostrKey(t), key, t);
});

test('every real key is taken, and pays the Taproot address with that key', () => {
  for (let i = 1; i <= 40; i++) {
    const key = bytesToHex(publicKeyFromPrivate(Uint8Array.from({ length: 32 }, (_, n) => (i * 37 + n * 11) & 127)).slice(1));
    assert.equal(nostrKey(didOf(key)), key); assert.equal(nostrKey(npubOf(key)), key);
    assert.equal(addressToScript(k.script.classify(`5120${key}`).address, k.params), `5120${key}`);
  }
});

test('mistakes and secrets are refused, and an address is left alone', () => {
  const npub = npubOf(DID);
  for (let i = 5; i < npub.length; i++) assert.throws(() => nostrKey(npub.slice(0, i) + (npub[i] === 'q' ? 'p' : 'q') + npub.slice(i + 1)), /typing mistake/);
  for (const bad of [npub.slice(0, -1), `${npub}q`, `N${npub.slice(1)}`, 'npub1', `did:nostr:${DID.slice(1)}`, `did:nostr:${DID}0`, `did:nostr:${DID}#key1`, `did:nostr:${npub}`]) assert.throws(() => nostrKey(bad), bad);
  assert.throws(() => nostrKey(didOf('0'.repeat(63) + '5')), /not a real Nostr key/); // no point has x = 5
  assert.throws(() => nostrKey(didOf('f'.repeat(64))), /not a real Nostr key/);
  assert.throws(() => nostrKey('nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5'), /secret key/); // the NIP-19 example
  for (const other of ['', DID, k.script.classify(`5120${DID}`).address, 'did:web:example.com']) assert.equal(nostrKey(other), null);
});
