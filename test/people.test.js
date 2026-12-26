// Saved names: one name is one address, and never something that reads as an address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rename, byName, byAddress, isPerson } from '../src/people.js';

test('saving, finding, renaming and removing', () => {
  let l = rename([], '  Dana  K ', 'tb1a', 'npub1a'); l = rename(l, 'Ali', 'tb1b', 'tb1b');
  assert.deepEqual(l, [{ name: 'Ali', address: 'tb1b', as: 'tb1b' }, { name: 'Dana K', address: 'tb1a', as: 'npub1a' }]);
  assert.equal(byName(l, 'dana k ').as, 'npub1a'); assert.equal(byName(l, 'Dana'), undefined); assert.equal(byName(l, ''), undefined);
  assert.equal(byAddress(l, 'tb1b').name, 'Ali'); assert.equal(byAddress(l, undefined), undefined);
  l = rename(l, 'Dana', 'tb1a', 'tb1a'); assert.deepEqual(l.map((p) => p.name), ['Ali', 'Dana']); // the same person
  assert.deepEqual(rename(l, ' ', 'tb1a', 'tb1a').map((p) => p.name), ['Ali']);
});

test('a name belongs to one person, and can’t look like an address or a key', () => {
  const l = rename([], 'Dana', 'tb1a', 'tb1a');
  for (const n of ['Dana', 'DANA', ' dana ', 'Ｄana', 'Da\u200bna\u200d']) assert.throws(() => rename(l, n, 'tb1b', 'tb1b'), /someone else/);
  for (const n of ['tb1qxyz', 'NPUB1abc', 'nsec1abc', 'did:nostr:ab', 'bitcoin:x', 'nostr:x', 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn', 'f'.repeat(64)]) assert.throws(() => rename(l, n, 'tb1b', 'tb1b'), /can’t be a name/, n);
  assert.deepEqual(rename([], '\u200b', 'tb1b', 'tb1b'), []); // nothing to see is no name
  assert.equal(l.length, 1);
  for (const p of [null, 'x', {}, { name: 'x', address: 'y' }, { name: 'x', address: 1, as: 'y' }]) assert.equal(isPerson(p), false);
});
