// A plain BIP340 signer for the tests (fixed nonces: never for real keys), and Nostr events signed with it.
import { publicKeyFromPrivate, N } from '@bitcoin-desktop/schema/codec/secp256k1.js';
import { sha256, taggedHash, hexToBytes, bytesToHex } from '@bitcoin-desktop/schema/codec/hash.js';

const big = (b) => BigInt('0x' + bytesToHex(b)), bytes = (n) => hexToBytes(n.toString(16).padStart(64, '0'));
const even = (d) => { const P = publicKeyFromPrivate(bytes(d)); return P[0] === 2 ? [d, P.slice(1)] : [N - d, P.slice(1)]; };
export const sign = (msg, priv) => {
  const [d, P] = even(BigInt('0x' + priv)), [r, R] = even(big(taggedHash('test/nonce', bytes(d), msg)) % N);
  const e = big(taggedHash('BIP0340/challenge', R, P, msg)) % N;
  return Uint8Array.from([...R, ...bytes((r + e * d) % N)]);
};
export const pubkeyOf = (priv) => bytesToHex(publicKeyFromPrivate(hexToBytes(priv)).slice(1));

// { kind, tags, content, created_at? } -> the whole event
export function signEvent({ kind, tags, content = '', created_at = Math.floor(Date.now() / 1000) }, priv) {
  const pubkey = pubkeyOf(priv), id = sha256(new TextEncoder().encode(JSON.stringify([0, pubkey, created_at, kind, tags, content])));
  return { id: bytesToHex(id), pubkey, created_at, kind, tags, content, sig: bytesToHex(sign(id, priv)) };
}
