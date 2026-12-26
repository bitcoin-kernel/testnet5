// Signs Nostr events with a key from a file: 64 hex digits, readable only by its owner. The key is never logged.
// A mistake in signing can give a key away, so that part is noble's audited code.
import { readFileSync, statSync } from 'node:fs';
import { schnorr } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

// expected: the public key that the pages believe (network.js). With another one everything would seem to work, and nobody would listen
export function signer(file, expected) {
  if (statSync(file).mode & 0o077) throw new Error(`others on this computer can read ${file}: chmod 600 it`);
  const key = readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error(`${file} is not a key as 64 hex digits`);
  const pubkey = bytesToHex(schnorr.getPublicKey(key));
  if (pubkey !== expected) throw new Error(`${file} has the key of ${pubkey}; src/network.js expects ${expected}`);
  // { kind, tags, content, created_at? } -> the whole event
  const sign = ({ kind, tags, content, created_at = Math.floor(Date.now() / 1000) }) => {
    const id = bytesToHex(sha256(utf8ToBytes(JSON.stringify([0, pubkey, created_at, kind, tags, content]))));
    return { id, pubkey, created_at, kind, tags, content, sig: bytesToHex(schnorr.sign(id, key)) };
  };
  return { pubkey, sign };
}
