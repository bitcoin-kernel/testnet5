// The node in a browser tab, for the network it is handed (see network.js). Blocks come in bulk, as sealed epoch files (one per completed
// difficulty period), listed in epochs/index.json; the tab validates every block with the bitcoin-kernel
// engine and BIP54, so the files are transport, not trust. Validated blocks are kept in IndexedDB,
// so a reload downloads only what is new. With `quick` that is also all it validates; without, everything again.
//
// Blocks after the last sealed file come the same way, as one "current" file on our R2 bucket. We look there
// every 10 minutes, and when a page passes on an announcement from Nostr (announced); once we have most of it,
// only its new end is fetched. Blocks are never fetched one by one. The network height comes from Nostr: the
// signed NIP-333 headers event, checked in the tab (src/nip333.js). No Bitcoin server is asked at all.
// the same commit as in package-lock.json (test/browser-engine.test.js)
const ENGINE = 'https://cdn.jsdelivr.net/gh/bitcoin-desktop/schema@0e409c38ce4171ace38e3f508f2200f8f083e803';
const { createKernel } = await import(`${ENGINE}/codec/kernel.js`);
const { bip54 } = await import('./bip54.js');
const { Chain } = await import('./chain.js');
const { nostrTip, tipIn } = await import('./nip333.js');
const { splitBlocks } = await import('./epoch-file.js');
export const { addressToScript } = await import(`${ENGINE}/codec/script.js`);
export const { verifyNostrEvent } = await import(`${ENGINE}/codec/nostr.js`);

const EPOCHS = new URL('../epochs/', import.meta.url);

// What counts as checked: raise the number when a rule here changes, so that every browser checks its blocks again.
const RULES = `1 ${ENGINE}`;

const json = async (url, options) => { const r = await fetch(url, options); if (!r.ok) throw new Error(`${url}: ${r.status}`); return r.json(); };
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export async function loadKernel(network) {
  const s = (p) => json(`${ENGINE}/${p}`);
  const [core, proof, script, chain, validate, overlay] = await Promise.all([
    s('schema/core.jsonld'), s('schema/proof.jsonld'), s('schema/script.jsonld'), s('schema/chain.jsonld'), s('schema/validate.jsonld'),
    network.bip54 ? json(import.meta.resolve('./bip54.jsonld')) : null]);
  return createKernel({ core, proof, script, chain, validate, network: network.id, overlays: overlay ? [bip54(overlay)] : [] });
}

// ---- IndexedDB: height -> raw block hex, and 'checked' -> the last block this browser checked:
// { height, hash, rules, assumed: the block hash its signatures were taken as valid up to, or null } ----
function openDb(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`${name}-node`, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('blocks');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
const store = (db, mode, fn) => new Promise((resolve, reject) => {
  const t = db.transaction('blocks', mode); fn(t.objectStore('blocks'));
  t.oncomplete = () => resolve(); t.onerror = () => reject(t.error);
});
const allCached = (db) => new Promise((resolve, reject) => {
  const out = []; const req = db.transaction('blocks').objectStore('blocks').openCursor();
  req.onsuccess = () => { const c = req.result; if (!c) return resolve(out); out[c.key] = c.value; c.continue(); };
  req.onerror = () => reject(req.error);
});

// Let the tab do other work, then go on. A message, not setTimeout: browsers hold timers back in hidden tabs,
// to about one a minute.
const channel = new MessageChannel();
const turn = () => new Promise((r) => { channel.port1.onmessage = r; channel.port2.postMessage(0); });

export class BrowserNode {
  // assumeValid: a block hash. Scripts and signatures up to that block are taken as valid, as in Bitcoin
  // Core's -assumevalid; every other rule is still checked. If the chain turns out not to contain the
  // block, everything is checked again from the start, signatures too.
  // quick: don't check again what this browser checked before, under the same rules and assumption.
  constructor({ network, onUpdate = () => {}, log = () => {}, assumeValid = null, quick = false } = {}) {
    Object.assign(this, { network, onUpdate, log, quick, leftOut: null, assumeValid: /^[0-9a-f]{64}$/.test(assumeValid ?? '') ? assumeValid : null });
    this.stats = { cached: 0, fromEpochs: 0, epochBytes: 0, bytes: 0, validateMs: 0 };
    this.networkTip = null;
    this.sizes = []; // height -> the block's size in bytes
  }

  async start() {
    this.busy = true; // from the start: an announcement that comes meanwhile must not begin a second load beside this one
    this.k = await loadKernel(this.network);
    this.chain = new Chain(this.k);
    try { this.db = await openDb(this.network.name); } catch { this.db = null; } // private windows: no cache, still works
    // the network's tip, from the NIP-333 headers event on Nostr relays
    this.checkTip();
    const sealed = json(new URL('index.json', EPOCHS));
    // how far the files go, and how big they are
    Promise.all([sealed, json(new URL('current.json', this.network.files))]).then(([{ epochs }, m]) => {
      this.currentTo ??= m.to;
      this.toCheck = epochs.reduce((sum, e) => sum + (e.to < m.from ? e.bytes : 0), m.bytes);
    }).catch(() => {});
    // 1. the local copy: put back as far as it was checked before, each later block validated again
    const cached = this.db ? await allCached(this.db) : [];
    let h = this.quick ? await this.#putBack(cached, cached.checked) : 0;
    for (; h < cached.length && cached[h]; h++) {
      try { this.#connect(cached[h], h); } catch (e) { this.log(`cached block ${h} dropped: ${e.message}`); break; }
      this.stats.cached++;
      await this.#breathe();
    }
    await this.#save([], h < cached.length ? h : null); // null: another tab may have stored more by now
    // 2. the sealed epochs we do not have yet
    await this.#sealedFiles(await sealed);
    // 3. the open epoch, then again every 10 minutes
    await this.tail();
    if (this.assumedAway) return this.#startAgain();
    this.busy = false;
    this.onUpdate(this);
    this.timer = setInterval(() => {
      this.checkTip();
      this.look();
    }, 600000);
    this.#catchUp();
  }

  // The blocks of the listed epochs that we do not have yet, one file each
  async #sealedFiles(index) {
    for (const e of index.epochs) {
      if (this.chain.height >= e.to) continue;
      this.log(`epoch ${e.epoch}: blocks ${e.from}..${e.to}, ${(e.bytes / 1e6).toFixed(2)} MB`);
      const buf = new Uint8Array(await (await fetch(new URL(e.file, EPOCHS))).arrayBuffer());
      const digest = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)));
      if (digest !== e.sha256) throw new Error(`${e.file}: sha256 ${digest.slice(0, 12)}… is not the index's (torn download?)`);
      this.stats.epochBytes += buf.length;
      const blocks = splitBlocks(buf, this.k.params.magic).map(hex);
      await this.#rejoin(e.from, blocks);
      const batch = [];
      for (let i = this.chain.height + 1 - e.from; i < blocks.length; i++) {
        const height = e.from + i;
        this.#connect(blocks[i], height);
        this.stats.fromEpochs++;
        batch.push([height, blocks[i]]);
        await this.#breathe();
      }
      if (this.chain.tip !== e.lastHash) throw new Error(`epoch ${e.epoch} ends at ${this.chain.tip}, the index says ${e.lastHash}`);
      await this.#save(batch);
    }
  }

  // Look for new blocks, one look at a time.
  look() {
    return this.looking ??= this.tail().then(() => (this.assumedAway ? this.#startAgain() : this.onUpdate(this))).catch((e) => this.log(e.message)).finally(() => { this.looking = null; });
  }

  // A Nostr event that may announce a new tip. It only says when to look: the blocks come from the file.
  announced(event) {
    const t = this.k && tipIn(this.k, verifyNostrEvent, this.network, event);
    if (t && t.tip > (this.networkTip ?? 0)) this.#tipIs({ ...t, relays: 1 });
  }

  #tipIs(t) {
    this.nostr = t; this.networkTip = t.tip;
    this.onUpdate(this);
    this.#catchUp();
  }

  // The announcement often comes before the file is up, so look a few times. After that the timer does.
  async #catchUp() {
    for (const seconds of [0, 5, 10, 15, 30, 60]) {
      await new Promise((r) => setTimeout(r, seconds * 1000));
      if (this.busy || this.chain.height >= (this.networkTip ?? 0)) return;
      await this.look();
    }
  }

  // The chain doesn't contain the block we were told to assume valid, or no longer does.
  get assumedAway() { return !!this.assumeValid && !this.chain.byHash.has(this.assumeValid); }

  #startAgain() {
    this.log('the assumed block is not in this chain: checking everything');
    clearInterval(this.timer);
    Object.assign(this, { assumeValid: null, leftOut: null, stats: { cached: 0, fromEpochs: 0, epochBytes: 0, bytes: 0, validateMs: 0 } });
    return this.start();
  }

  // signatures are being left out: the first load hasn't come to the assumed block yet
  get skipping() { return this.busy && this.assumedAway; }
  // signatures were left out up to this height; null when none were
  get assumedTo() { return this.chain?.byHash.get(this.leftOut) ?? null; }

  // The height being worked towards: the furthest one the files or Nostr tell of.
  get target() { return Math.max(this.networkTip ?? 0, this.currentTo ?? 0); }

  // How much of the first load is done, 0 to 1: by bytes, since a few blocks hold most of the work. null: not known yet.
  get progress() { return this.toCheck ? Math.min(1, this.stats.bytes / this.toCheck) : null; }

  // Ask the relays for the signed headers event; it counts only once checked (signature, author, PoW, links).
  async checkTip() {
    try {
      const t = await nostrTip(this.k, verifyNostrEvent, this.network);
      if (t && t.tip >= (this.networkTip ?? 0)) this.#tipIs(t); // a slow answer can be older than an announcement
    } catch (e) { this.log(`nostr: ${e.message}`); }
  }

  // Blocks after the last sealed epoch, from one file (network.files, rebuilt by tools/publish-current.js). Only fetched when it has blocks we lack.
  async tail() {
    const meta = await json(new URL('current.json', this.network.files), { cache: 'no-cache', signal: AbortSignal.timeout(30000) }); // an answer that never comes would hold up every later look
    this.currentTo = meta.to;
    if (meta.to <= this.chain.height) return;
    // it starts after a sealed file that our list didn't have yet: this page was opened long ago, or loads slowly
    if (meta.from > this.chain.height + 1) await this.#sealedFiles(await json(new URL('index.json', EPOCHS), { cache: 'no-cache' }));
    if (meta.from > this.chain.height + 1) throw new Error(`current.json starts at ${meta.from}; we are at ${this.chain.height}`);
    if (meta.to <= this.chain.height) return;
    const { from, blocks } = await this.#newPart(meta) ?? await this.#wholeFile(meta), batch = [];
    if (!blocks) { this.log('current.bin changed under us; trying again later'); return; }
    if (!await this.#rejoin(from, blocks)) return;
    for (let i = this.chain.height + 1 - from; i < blocks.length; i++) {
      const height = from + i;
      this.#connect(blocks[i], height);
      this.stats.fromCurrent = (this.stats.fromCurrent ?? 0) + 1;
      batch.push([height, blocks[i]]);
      await this.#breathe();
    }
    await this.#save(batch);
    this.log(`current: validated to ${this.chain.height}`);
  }

  async #wholeFile(meta) {
    const buf = new Uint8Array(await (await fetch(new URL(meta.file, this.network.files), { cache: 'no-cache', signal: AbortSignal.timeout(600000) })).arrayBuffer());
    const digest = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)));
    return digest === meta.sha256 ? { from: meta.from, blocks: splitBlocks(buf, this.k.params.magic).map(hex) } : {};
  }

  // Only the end of the file, from our own tip on: the file is tens of MB, a new block often a few kB. null when
  // that part doesn't start with our tip (the network switched branches) or isn't what was asked for.
  async #newPart(meta) {
    const { height, tip } = this.chain, { codec, params } = this.k;
    let at = 0; // where our tip starts; before each block is its length, in 4 bytes
    for (let h = meta.from; h < height; h++) at += 4 + this.sizes[h];
    if (height < meta.from || !(at < meta.bytes)) return null;
    try {
      const r = await fetch(new URL(meta.file, this.network.files), { cache: 'no-store', signal: AbortSignal.timeout(600000), headers: { Range: `bytes=${at}-${meta.bytes - 1}` } });
      if (r.status !== 206) { r.body?.cancel(); return null; }
      const blocks = splitBlocks(new Uint8Array(await r.arrayBuffer()), params.magic).map(hex);
      return blocks.length === meta.to - height + 1 && codec.blockHash(codec.decode('BlockHeader', blocks[0].slice(0, 160))) === tip ? { from: height, blocks } : null;
    } catch { return null; }
  }

  // Hand the tab back a few times a second while blocks are checked, so the page can draw and take clicks.
  async #breathe() {
    if (performance.now() - (this.breathed ?? 0) < 200) return;
    this.onUpdate(this);
    await turn();
    this.breathed = performance.now();
  }

  // If the file's blocks (from height `from` on) leave our chain before our tip, the network switched
  // branches: switch too, if theirs is valid and has more work. -> false when it doesn't have more yet.
  async #rejoin(from, blocks) {
    const { codec } = this.k, ours = this.chain.height;
    const fork = this.chain.agreesTo(from, blocks.length, (i) => codec.blockHash(codec.decode('BlockHeader', blocks[i].slice(0, 160))));
    if (fork >= ours || fork < from - 1) return true;
    // ten more blocks than ours: enough to outweigh them, few enough not to hold up the tab
    const { switched, error } = this.chain.reorg(fork, blocks.slice(fork + 1 - from, ours + 11 - from).map((b) => codec.decode('Block', b)));
    if (!switched) { if (error) throw error; return false; }
    for (let h = fork + 1; h <= this.chain.height; h++) this.sizes[h] = blocks[h - from].length / 2;
    this.log(`reorg: our blocks from ${fork + 1} to ${ours} were replaced`);
    await this.#save(blocks.slice(fork + 1 - from, this.chain.height + 1 - from).map((b, i) => [fork + 1 + i, b]), fork + 1);
    return true;
  }

  // Blocks checked before go back without being checked again. -> the height to go on from: 0 when there is
  // nothing to go by, or when they don't lead to the block that was noted. `opening` is true meanwhile.
  async #putBack(cached, checked) {
    if (checked?.rules !== RULES || (checked.assumed !== null && checked.assumed !== this.assumeValid)) return 0;
    this.opening = true;
    try {
      for (let h = 0; h <= checked.height; h++) {
        const block = this.k.codec.decode('Block', cached[h]);
        if (h === 0) this.chain.setGenesis(block); else this.chain.restore(block);
        this.stats.bytes += this.sizes[h] = cached[h].length / 2;
        await this.#breathe();
      }
      if (this.chain.tip !== checked.hash) throw new Error(`they end at ${this.chain.tip}`);
      this.leftOut = checked.assumed;
      this.stats.cached = checked.height + 1;
      return checked.height + 1;
    } catch (e) {
      this.log(`stored blocks are not as they were checked, checking them again: ${e.message}`);
      this.chain.reset(); this.stats.bytes = 0;
      return 0;
    } finally { this.opening = false; }
  }

  // Store checked blocks ([height, hex] pairs) and note how far we are; dropFrom: first drop what is stored from there on.
  async #save(batch, dropFrom = null) {
    if (!this.db) return;
    const { height, tip: hash } = this.chain;
    await store(this.db, 'readwrite', (s) => {
      if (dropFrom !== null) s.delete(IDBKeyRange.bound(dropFrom, Infinity));
      for (const [h, b] of batch) s.put(b, h);
      if (height >= 0) s.put({ height, hash, rules: RULES, assumed: this.leftOut }, 'checked');
    });
  }

  // Check every stored block again on the next load.
  async forget() {
    const db = this.db ?? await openDb(this.network.name);
    this.db = null; // this page stores nothing more, or it would note them as checked again
    await store(db, 'readwrite', (s) => s.delete('checked'));
  }

  #connect(blockHex, height) {
    const t0 = performance.now();
    const block = this.k.codec.decode('Block', blockHex);
    if (this.skipping) this.leftOut = this.assumeValid;
    if (height === 0) this.chain.setGenesis(block); else this.chain.connect(block, { scripts: !this.skipping });
    this.stats.bytes += this.sizes[height] = blockHex.length / 2;
    this.stats.validateMs += performance.now() - t0;
  }

  balance(address) {
    let value = 0, coins = 0, mature = 0;
    for (const txid of this.chain.byAddr.get(address) ?? []) {
      this.chain.tx(txid).tx.outputs.forEach((o, n) => {
        const coin = this.chain.utxo.get(`${txid}:${n}`);
        if (!coin || this.chain.addressOf(o.scriptPubKey) !== address) return;
        value += o.value; coins++;
        if (!coin.coinbase || this.chain.height - coin.height >= 100) mature += o.value;
      });
    }
    return { value, coins, mature, txs: this.chain.byAddr.get(address)?.size ?? 0 };
  }
}
