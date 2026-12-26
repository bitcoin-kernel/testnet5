// Names for people you pay, typed by yourself and kept in this browser: [{ name, address, as }], where `as` is
// what you paid: an address, npub or did:nostr name. These functions only work on such a list.
const plain = (name) => String(name).normalize('NFKC').replace(/\p{Cf}/gu, '').trim().replace(/\s+/g, ' ');
// (invisible characters are left out: they would make two names look the same)
const same = (a, b) => plain(a).toLowerCase() === plain(b).toLowerCase();

export const isPerson = (p) => [p?.name, p?.address, p?.as].every((x) => typeof x === 'string' && x);
export const byName = (people, name) => people.find((p) => same(p.name, name));
export const byAddress = (people, address) => people.find((p) => p.address === address);

// Give the owner of `address` this name, or none when it is empty. -> the new list; throws when the name can't be used
export function rename(people, name, address, as) {
  const called = plain(name), others = people.filter((p) => p.address !== address);
  if (!called) return others;
  // or it could be taken for something else in the To field
  if (called.length > 30 || /^(tb1|npub1|nsec1|nostr:|did:|bitcoin:)/i.test(called)) throw new Error('that can’t be a name: use up to 30 letters, and not an address or a key');
  if (byName(others, called)) throw new Error(`you already call someone else ${called}`);
  return [...others, { name: called, address, as }].sort((a, b) => a.name.localeCompare(b.name));
}
