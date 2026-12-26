// A Nostr public key as a place to pay: `did:nostr:<64 hex>` (did-nostr.com) or `npub1…` (NIP-19). The key is
// used as the Taproot output key, as the wallet does with its own keys. Nothing is looked up anywhere.
const CHARS = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l', P = 2n ** 256n - 2n ** 32n - 977n;

const checksum = (values) => {
  let c = 1;
  for (const v of values) {
    const top = c >>> 25; c = ((c & 0x1ffffff) << 5) ^ v;
    [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach((g, i) => { if ((top >> i) & 1) c ^= g; });
  }
  return c;
};
export function npubOf(key) {
  const bits = [...key].map((d) => parseInt(d, 16).toString(2).padStart(4, '0')).join('').padEnd(260, '0');
  const data = bits.match(/.{5}/g).map((b) => parseInt(b, 2)), head = [...'npub'].map((c) => c.charCodeAt(0));
  const sum = checksum([...head.map((c) => c >> 5), 0, ...head.map((c) => c & 31), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  return `npub1${[...data, ...[25, 20, 15, 10, 5, 0].map((n) => (sum >>> n) & 31)].map((v) => CHARS[v]).join('')}`;
}
export const didOf = (key) => `did:nostr:${key}`;

// Is there a point with this x on the curve? If not, nobody can have the secret key, and coins sent there are lost.
function onCurve(key) {
  const x = BigInt(`0x${key}`), a = (x ** 3n + 7n) % P;
  let r = 1n;
  for (let b = a, e = (P - 1n) / 2n; e; e >>= 1n) { if (e & 1n) r = (r * b) % P; b = (b * b) % P; }
  return x < P && r === 1n;
}

// -> the public key as hex, or null when the text isn't a Nostr name; throws when it is one, but not a usable one
export function nostrKey(text) {
  const t = String(text).trim().replace(/^nostr:/i, '');
  if (/^nsec1/i.test(t)) throw new Error('that is a secret key: don’t give it to anyone. Paste an npub or did:nostr here');
  let key;
  if (/^did:nostr:/i.test(t)) {
    key = t.match(/^did:nostr:([0-9a-f]{64})$/i)?.[1].toLowerCase();
    if (!key) throw new Error('a did:nostr name has 64 characters, 0-9 and a-f, after did:nostr:');
  } else if (/^npub1/i.test(t)) {
    const low = t === t.toUpperCase() ? t.toLowerCase() : t, bits = [...low.slice(5, 57)].map((c) => CHARS.indexOf(c).toString(2).padStart(5, '0')).join('');
    key = /^[01]{260}$/.test(bits) ? bits.slice(0, 256).match(/.{4}/g).map((b) => parseInt(b, 2).toString(16)).join('') : '';
    if (!key || npubOf(key) !== low) throw new Error('that npub has a typing mistake in it');
  } else return null;
  if (!onCurve(key)) throw new Error('that is not a real Nostr key: check it for a typing mistake');
  return key;
}
