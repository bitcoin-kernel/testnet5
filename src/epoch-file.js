// The blocks of an epoch file. From epoch 3 on the files have Bitcoin Core's block file layout: for each
// block the network's magic, a 4-byte little-endian length, then its raw bytes. Epochs 0 to 2 and the open
// epoch (current.bin) have only the length and the block. Read as a length, a network's magic would be
// far more than a block can have, so each record says which of the two it is.
const bytesOf = (hex) => Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16));

// raw blocks (Uint8Array) -> the file, in Core's layout. magic: k.params.magic
export function joinBlocks(blocks, magic) {
  const out = new Uint8Array(blocks.reduce((n, b) => n + 8 + b.length, 0)), view = new DataView(out.buffer);
  let at = 0;
  for (const b of blocks) { out.set(bytesOf(magic), at); view.setUint32(at + 4, b.length, true); out.set(b, at + 8); at += 8 + b.length; }
  return out;
}

// the file, in either layout -> raw blocks
export function splitBlocks(buf, magic) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), out = [];
  const marker = new DataView(bytesOf(magic).buffer).getUint32(0, true);
  for (let at = 0; at < buf.length;) {
    if (at + 4 <= buf.length && view.getUint32(at, true) === marker) at += 4;
    const end = at + 4 <= buf.length ? at + 4 + view.getUint32(at, true) : Infinity;
    if (end > buf.length) throw new Error(`the file ends inside block ${out.length}`);
    out.push(buf.subarray(at + 4, end));
    at = end;
  }
  return out;
}
