// What the wallet keeps in this browser, besides the keys (the keyring has those). Anything damaged or of another
// shape reads as if it were not there. `storage` is the browser's localStorage, or a stand-in; each network's
// wallet has its own part of it, under the network's `name`.
import { isPerson } from './people.js';

const keysOf = (name) => ({
  chosen: `${name}-wallet-key`, // the name of the key in use
  sent: `${name}-wallet-sent`, // payments signed here and not mined yet: [{ from, txid, hex, to, amount, fee, inputs, reply }]
  coming: `${name}-wallet-coming`, // payments to a key here, heard of on Nostr: [{ from, to, txid, amount, inputs, at }]
  people: `${name}-wallet-people`, // names typed here for people paid: see people.js
  settings: `${name}-wallet-settings`, // { full: check every signature, via, rate, notices, saved: [addresses whose key was backed up] }
});
const DAY = 86400000;

export function walletStore(storage, name) {
  const KEYS = keysOf(name);
  const read = (key, ok, other) => { try { const v = JSON.parse(storage.getItem(key)); return ok(v) ? v : other; } catch { return other; } };
  const write = (key, value) => storage.setItem(key, JSON.stringify(value));
  const settings = () => {
    const s = { full: false, via: 'nostr', rate: 2, notices: false, ...read(KEYS.settings, (v) => v && typeof v === 'object', {}) };
    return { ...s, saved: Array.isArray(s.saved) ? s.saved : [] };
  };
  return {
    keys: KEYS,
    settings,
    set: (change) => write(KEYS.settings, { ...settings(), ...change }),
    chosen: () => storage.getItem(KEYS.chosen),
    choose: (name) => storage.setItem(KEYS.chosen, name),
    sent: () => read(KEYS.sent, Array.isArray, []),
    keepSent: (list) => write(KEYS.sent, list),
    coming: () => read(KEYS.coming, Array.isArray, []).filter((p) => Date.now() - p?.at < DAY && Array.isArray(p.inputs)),
    keepComing: (list) => write(KEYS.coming, list.slice(-20)),
    people: () => read(KEYS.people, Array.isArray, []).filter(isPerson),
    keepPeople: (list) => write(KEYS.people, list),
  };
}
