// The chain in memory: every block, validated in full as it is connected, the set of
// unspent coins, and the indexes the API needs (txid -> where it is, address -> txids). The coins
// each block spent are kept too, so a reorg undoes only the blocks above the fork.

// A coinbase that commits to witness data must carry the 32-byte reserved value (BIP141). Without this
// check a peer could strip the coinbase's witness: the block hash doesn't cover it.
const witnessReserved = ({ transactions: [cb] }) => {
  if (!cb.outputs.some((o) => o.scriptPubKey.startsWith('6a24aa21a9ed') && o.scriptPubKey.length >= 76)) return true;
  const w = cb.witness?.[0];
  return w?.length === 1 && w[0].length === 64;
};

export class Chain {
  constructor(k) {
    this.k = k;
    this.addresses = new Map(); // scriptPubKey -> address, or null: most come up more than once
    this.reset();
  }

  reset() {
    this.blocks = [];      // height -> decoded block (genesis at 0)
    this.hashes = [];      // height -> block hash
    this.byHash = new Map();
    this.headers = [];     // height -> header
    this.undo = [];        // height -> [key, coin] of every older coin the block spent
    this.utxo = new Map(); // "txid:vout" -> coin (engine shape)
    this.txAt = new Map(); // txid -> { height, index }
    this.byAddr = new Map(); // address -> Set(txid)
    this.spentBy = new Map(); // "txid:vout" -> { txid, vin, height }
    this.work = 0n;
  }

  get height() { return this.blocks.length - 1; }
  get tip() { return this.hashes[this.height]; }

  // Genesis is fixed by the network; its coinbase is not a coin (as in Core).
  setGenesis(block) {
    const hash = this.k.codec.blockHash(block.header);
    if (hash !== this.k.params.genesisHash) throw new Error(`genesis ${hash} is not ${this.k.params.name}'s`);
    this.#push(block, hash);
    this.#index(block, 0);
  }

  // Validate block (headers, structure, context incl. scripts and BIP54) against the current tip,
  // then connect it. Throws with the failed rules; the chain is unchanged on failure.
  // scripts: false leaves out the scripts and signatures, and nothing else (see assumevalid in browser.js).
  connect(block, { scripts = true } = {}) {
    let hash;
    try { hash = this.#validate(block, scripts); } catch (e) { throw Object.assign(e, { invalid: true }); } // a block that breaks a check is no better than one that fails it
    this.#attach(block, hash);
  }

  // Put back a block that was checked before. Only what ties it to the chain is looked at (its link to the
  // tip and its transactions' merkle root), so a run of these is right when the last hash
  // is the one expected. Witness data isn't covered by that; nothing here uses it afterwards.
  restore(block) {
    const { codec } = this.k, { header, transactions } = block, txids = transactions.map((tx) => codec.txid(tx));
    if (header.prevBlockHash !== this.tip || codec.merkleRoot(txids) !== header.merkleRoot) throw new Error(`block ${this.blocks.length} is not the one that was checked`);
    this.#attach(block, codec.blockHash(header), txids);
  }

  #validate(block, scripts) {
    const k = this.k, height = this.blocks.length;
    const hash = k.codec.blockHash(block.header);
    const window = this.headers.slice(Math.max(0, height - 11), height);
    const hv = k.headers.validateChain([block.header], { startHeight: height, prevContext: window, chainAt: (h) => this.headers[h] })[0];
    const sv = k.blocks.validateBlockStructure(block);
    const { interpreter } = k.blocks;
    let cv;
    if (!scripts) k.blocks.interpreter = null; // the engine then leaves its scripts rule undecided
    try { cv = k.blocks.validateBlockContext(block, { height, utxo: this.utxo, mtp: k.headers.medianTimePast(window) }); }
    finally { k.blocks.interpreter = interpreter; }
    const bad = [...hv.results, ...sv.results, ...cv.results].filter((r) => r.ok === false);
    // The engine also serves nodes with only part of the coin set, so it skips (ok: null) what it can't
    // look up. We hold every coin: one that isn't here doesn't exist or is spent.
    if (cv.spending.valueUnresolved || cv.spending.unverified) bad.push({ error: 'bad-txns-inputs-missingorspent' });
    if (!this.#timeLocksMet(block, k.headers.medianTimePast(window))) bad.push({ error: 'bad-txns-nonfinal' });
    if (!witnessReserved(block)) bad.push({ error: 'bad-witness-nonce-size' });
    if (bad.length) throw new Error(`block ${height} ${hash.slice(0, 16)}… invalid: ${bad.map((r) => r.error || r.rule).join(', ')}`);
    return hash;
  }

  // BIP68 time-based relative locks, which the engine skips: a coin's time is the median time past of the
  // block before the one that made it, and the lock counts in units of 512 s (Core's CalculateSequenceLocks).
  #timeLocksMet(block, mtp) {
    const made = new Set(); // made earlier in this block, so as old as its parent
    for (const [n, tx] of block.transactions.entries()) {
      if (n > 0 && tx.version >>> 0 >= 2) for (const { prevout, sequence } of tx.inputs) {
        if (sequence & 0x80000000 || !(sequence & 0x00400000)) continue;
        const at = made.has(prevout.txid) ? this.blocks.length : this.utxo.get(`${prevout.txid}:${prevout.vout}`)?.height;
        if (at == null) continue; // a missing coin: already refused
        const before = Math.max(at, 1);
        if (this.k.headers.medianTimePast(this.headers.slice(Math.max(0, before - 11), before)) + (sequence & 0xffff) * 512 > mtp) return false;
      }
      made.add(this.k.codec.txid(tx));
    }
    return true;
  }

  // add a block that is known to be valid here
  #attach(block, hash, txids) {
    const height = this.blocks.length, spent = [];
    for (const tx of block.transactions.slice(1)) for (const i of tx.inputs) {
      const key = `${i.prevout.txid}:${i.prevout.vout}`, coin = this.utxo.get(key);
      if (coin) spent.push([key, coin]); // a coin made in this same block is not there yet, and needs no undo
    }
    this.#index(block, height, txids);
    this.k.blocks.applyBlock(this.utxo, block, height);
    this.#push(block, hash);
    this.undo[height] = spent;
  }

  // take the tip off: its coins go, the coins it spent come back, the indexes forget it
  #detach() {
    const height = this.height, block = this.blocks[height], spent = this.undo[height];
    for (const tx of block.transactions) {
      const txid = this.k.codec.txid(tx);
      tx.outputs.forEach((o, n) => { this.utxo.delete(`${txid}:${n}`); this.#untouch(this.addressOf(o.scriptPubKey), txid); });
      for (const i of tx.inputs) {
        const key = `${i.prevout.txid}:${i.prevout.vout}`;
        if (this.spentBy.get(key)?.txid === txid) this.spentBy.delete(key);
        const from = this.#madeIn(block, height, i.prevout);
        if (from) this.#untouch(this.addressOf(from.scriptPubKey), txid);
      }
    }
    for (const tx of block.transactions) this.txAt.delete(this.k.codec.txid(tx)); // last: #madeIn needs them
    const spender = new Map(block.transactions.slice(1).flatMap((tx) => { const txid = this.k.codec.txid(tx); return tx.inputs.map((i) => [`${i.prevout.txid}:${i.prevout.vout}`, txid]); }));
    for (const [key, coin] of spent) { this.utxo.set(key, coin); this.#untouch(this.addressOf(coin.output.scriptPubKey), spender.get(key)); }
    this.byHash.delete(this.hashes[height]);
    this.work -= this.k.headers.work(block.header);
    for (const a of [this.blocks, this.hashes, this.headers, this.undo]) a.length = height;
  }

  // Drop everything above `height` (genesis always stays).
  truncate(height) { while (this.height > Math.max(0, height)) this.#detach(); }

  // Switch to a branch that forks after `fork`: undo our blocks above it, then validate and connect the
  // branch's. If one fails, what connected stays only if it still has more work than we had; otherwise
  // our own blocks, already validated, go back. -> { switched, connected, error }
  reorg(fork, blocks) {
    const ours = this.blocks.slice(fork + 1), hashes = this.hashes.slice(fork + 1), work = this.work;
    let connected = 0, error = null;
    this.truncate(fork);
    try { for (const block of blocks) { this.connect(block); connected++; } } catch (e) { error = e; }
    if (this.work > work) return { switched: true, connected, error };
    this.truncate(fork);
    ours.forEach((b, i) => this.#attach(b, hashes[i]));
    return { switched: false, connected: 0, error };
  }

  // The last height at which we agree with a run of blocks that starts at height `from`; hashAt(i) is the
  // hash of its i-th block. from - 1 when even the first one differs.
  agreesTo(from, count, hashAt) {
    let h = Math.min(this.height, from + count - 1);
    while (h >= from && this.hashes[h] !== hashAt(h - from)) h--;
    return h;
  }

  // Check headers that follow height `fork` (proof of work, difficulty, times, links) before anything
  // is downloaded or any work is counted. Throws on the first bad one.
  checkHeaders(fork, hdrs, now = Math.floor(Date.now() / 1000)) {
    const prevContext = this.headers.slice(Math.max(0, fork - 10), fork + 1);
    const bad = this.k.headers.validateChain(hdrs, { startHeight: fork + 1, prevContext, chainAt: (h) => (h <= fork ? this.headers[h] : null), now })
      .find((v) => v.results.some((r) => r.ok === false));
    if (!bad) return;
    const failed = bad.results.filter((r) => r.ok === false);
    // too far in the future is a matter of time, or of our clock, so it isn't held against the peer
    const invalid = failed.some((r) => r.rule !== 'btc:rule-header-time-future');
    throw Object.assign(new Error(`header ${bad.height} ${bad.hash.slice(0, 16)}… ${invalid ? 'invalid' : 'refused for now'}: ${failed.map((r) => r.error || r.rule).join(', ')}`), { invalid });
  }

  #push(block, hash) {
    this.blocks.push(block); this.hashes.push(hash); this.headers.push(block.header);
    this.byHash.set(hash, this.blocks.length - 1);
    this.work += this.k.headers.work(block.header);
  }

  #index(block, height, txids = block.transactions.map((tx) => this.k.codec.txid(tx))) {
    block.transactions.forEach((tx, index) => {
      const txid = txids[index];
      this.txAt.set(txid, { height, index });
      if (index > 0) tx.inputs.forEach((inp, vin) => {
        const key = `${inp.prevout.txid}:${inp.prevout.vout}`;
        // an older coin, or one made earlier in this same block
        const from = this.utxo.get(key)?.output ?? this.#madeIn(block, height, inp.prevout);
        if (from) { this.#touch(this.addressOf(from.scriptPubKey), txid); this.spentBy.set(key, { txid, vin, height }); }
      });
      for (const o of tx.outputs) this.#touch(this.addressOf(o.scriptPubKey), txid);
    });
  }

  // the output `prevout` names, if a transaction of this block made it
  #madeIn(block, height, { txid, vout }) { const at = this.txAt.get(txid); return at?.height === height ? block.transactions[at.index].outputs[vout] : null; }

  #touch(addr, txid) { if (!addr) return; let s = this.byAddr.get(addr); if (!s) this.byAddr.set(addr, s = new Set()); s.add(txid); }

  #untouch(addr, txid) { const s = this.byAddr.get(addr); if (s?.delete(txid) && !s.size) this.byAddr.delete(addr); }

  addressOf(spk) {
    let a = this.addresses.get(spk);
    if (a === undefined) { try { a = this.k.script.classify(spk).address ?? null; } catch { a = null; } this.addresses.set(spk, a); }
    return a;
  }

  tx(txid) { const at = this.txAt.get(txid); return at ? { ...at, tx: this.blocks[at.height].transactions[at.index] } : null; }

  // a block locator: the tip, then back 1, 2, 4, … to genesis
  locator() {
    const out = []; let step = 1;
    for (let h = this.height; h > 0; h -= step) { out.push(this.hashes[h]); if (out.length >= 10) step *= 2; }
    out.push(this.hashes[0]);
    return out;
  }
}
