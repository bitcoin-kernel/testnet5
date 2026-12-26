// Blocks on disk for the Node node: one append-only file, each block as a 4-byte little-endian length
// then its raw bytes (with witness), the same format as epoch files 0 to 2. Only validated blocks are
// written; on start they are read back and validated again, so the file is a cache, not a trust anchor.
// Next to it is a note of the last block that was checked in full, and by which rules (see rules.js). Up to there
// a restart leaves out the scripts and signatures, the slow part, and checks everything else.
// A reorg truncates the file at the fork. Writes are synchronous so the file never runs ahead of the chain.
import { openSync, readFileSync, writeFileSync, renameSync, writeSync, ftruncateSync, fsyncSync, closeSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export class BlockFile {
  constructor(path, { rules = null, log = () => {} } = {}) {
    this.path = path;
    this.log = log;
    this.rules = rules; // without them no note is kept or believed
    this.ends = []; // height -> byte offset just past that block
  }

  // -> raw blocks (Buffers), height order. A torn last record (crash mid-write) is cut off.
  load() {
    mkdirSync(dirname(this.path), { recursive: true });
    if (!existsSync(this.path)) { this.fd = openSync(this.path, 'w+'); return []; }
    const buf = readFileSync(this.path), out = [];
    let at = 0;
    while (at + 4 <= buf.length) {
      const n = buf.readUInt32LE(at);
      if (at + 4 + n > buf.length) break;
      out.push(buf.subarray(at + 4, at + 4 + n));
      at += 4 + n; this.ends.push(at);
    }
    this.fd = openSync(this.path, 'r+');
    if (at < buf.length) ftruncateSync(this.fd, at);
    return out;
  }

  get size() { return this.ends.at(-1) ?? 0; }

  append(raw) {
    const rec = Buffer.alloc(4 + raw.length);
    rec.writeUInt32LE(raw.length); raw.copy(rec, 4);
    for (let at = 0; at < rec.length;) at += writeSync(this.fd, rec, at, rec.length - at, this.size + at); // a disk that fills up can take a part
    this.ends.push(this.size + rec.length);
  }

  // keep blocks 0..height
  truncate(height) {
    if (height + 1 >= this.ends.length) return; // nothing above it here: after a failed write the file is behind the chain
    this.ends.length = Math.max(0, height + 1);
    ftruncateSync(this.fd, this.size);
  }

  // drop everything from `height` on (a stored block that no longer validates)
  dropFrom(height) { this.truncate(height - 1); }

  sync() { fsyncSync(this.fd); }

  // Note that every block up to the chain's tip was checked in full. After sync(), so it never runs ahead of the file.
  // It only saves time at the next start, so failing to write it is said once and stops nothing.
  noteChecked({ height, tip }) {
    if (!this.rules || height < 0 || height >= this.ends.length || tip === this.noted) return;
    const file = `${this.path}.checked`;
    try {
      writeFileSync(`${file}.new`, JSON.stringify({ height, hash: tip, rules: this.rules }) + '\n'); renameSync(`${file}.new`, file); // all of it or nothing
      this.noted = tip; this.failing = false;
    } catch (e) { if (!this.failing) this.log(`could not note the checked blocks, so the next start may be slower: ${e.message}`); this.failing = true; }
  }

  // -> { height, hash } from the note, or null when there is none for these rules
  checked() {
    try {
      const { height, hash, rules } = JSON.parse(readFileSync(`${this.path}.checked`, 'utf8'));
      return this.rules && rules === this.rules && Number.isInteger(height) && height >= 0 && typeof hash === 'string' ? { height, hash } : null;
    } catch { return null; }
  }

  // Put the stored blocks on an empty chain, checking them again; one that fails is dropped with all after it.
  // full: scripts and signatures too, whatever the note says. -> the height up to which those were left out, or -1
  putOn(chain, { full = false } = {}) {
    const { codec } = chain.k, stored = this.load(), note = full ? null : this.checked();
    // the note counts only when the block it names is still here: the links between the blocks tie all earlier ones to it
    const skip = note && stored[note.height]?.length > 80 && codec.blockHash(codec.decode('BlockHeader', stored[note.height].subarray(0, 80).toString('hex'))) === note.hash ? note.height : -1;
    for (let h = 0; h < stored.length; h++) {
      try {
        const block = codec.decode('Block', stored[h].toString('hex'));
        if (h === 0) chain.setGenesis(block); else chain.connect(block, { scripts: h > skip });
      } catch (e) { this.log(`stored block ${h} dropped: ${e.message}`); this.dropFrom(h); break; }
    }
    return Math.min(skip, chain.height);
  }
  close() { try { fsyncSync(this.fd); closeSync(this.fd); } catch {} }
  bytes() { return existsSync(this.path) ? statSync(this.path).size : 0; }
}
