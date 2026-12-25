// Epoch files in both layouts (src/epoch-file.js), with the committed epoch 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { joinBlocks, splitBlocks } from '../src/epoch-file.js';
import { TESTNET5 } from '../src/params.js';

const magic = TESTNET5.magic;
const old = new Uint8Array(readFileSync(new URL('../epochs/epoch-0.bin', import.meta.url)));
const blocks = splitBlocks(old, magic);

test('the files already published still read as before', () => {
  assert.equal(blocks.length, 2016);
  assert.equal(blocks.reduce((n, b) => n + 4 + b.length, 0), old.length);
});

test('new files: magic, length and block, as Bitcoin Core writes them, and read back the same', () => {
  const file = joinBlocks(blocks, magic);
  assert.equal(file.length, old.length + 4 * 2016);
  assert.equal(Buffer.from(file.subarray(0, 4)).toString('hex'), magic);
  assert.equal(Buffer.from(file).readUInt32LE(4), blocks[0].length);
  assert.deepEqual(splitBlocks(file, magic), blocks);
  assert.deepEqual(splitBlocks(new Uint8Array(0), magic), []);
});

test('a file cut short is refused, in either layout', () => {
  for (const file of [old.subarray(0, 4 + blocks[0].length), joinBlocks(blocks.slice(0, 1), magic)]) {
    assert.equal(splitBlocks(file, magic).length, 1);
    for (let n = 1; n < file.length; n++) assert.throws(() => splitBlocks(file.subarray(0, n), magic), /ends inside block 0/);
  }
});
