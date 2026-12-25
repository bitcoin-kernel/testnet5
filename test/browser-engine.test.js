// The page and the node run the same engine: src/browser.js names the commit package-lock.json has.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('the page uses the engine commit the node is locked to', () => {
  const locked = JSON.parse(read('../package-lock.json')).packages['node_modules/@bitcoin-desktop/schema'].resolved.split('#')[1];
  assert.equal(read('../src/browser.js').match(/bitcoin-desktop\/schema@([^']+)'/)[1], locked);
});
