// The pages name the exact version of every file they load.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PAGES, partsOf, stamped } from '../tools/stamp.js';

for (const page of PAGES) test(`${page}: the versions in its import map are up to date`, () => {
  const html = readFileSync(new URL(`../${page}`, import.meta.url), 'utf8');
  for (const name of ['browser.js', 'chain.js', 'bip54.js', 'nip333.js', 'nostr-tx.js', 'bip54.jsonld', 'overlays.js', 'testnet5.jsonld']) assert.ok(partsOf(html).includes(name), name);
  assert.ok(html.indexOf('type="importmap"') < html.indexOf('type="module"'), 'the map must come first');
  assert.ok(stamped(html) === html, 'run: node tools/stamp.js');
});
