// Testnet5 over P2P: connect to peers, sync headers and blocks from genesis, follow the tip (with
// reorgs by most work), and keep a mempool of transactions peers announce or we broadcast.
import { Peer } from 'bitcoin-kernel-node/src/peer.js';
export const USER_AGENT = '/bitcoin-kernel-testnet5:0.0.1/'; // also the implementation an attestation names

export const PEERS = ['lapis.erisian.com.au', 'carmine.libbitcoin.net', 'wormer.libbitcoin.net'];
const MSG_TX = 1, MSG_BLOCK = 2, WITNESS = 0x40000000;
const BAR_MS = 600000, REST_MS = 60000, MAX_MESSAGE = 4100000; // a full block is 4 MB
const ZERO = '0'.repeat(64);
const invalid = (message) => Object.assign(new Error(message), { invalid: true });
const disk = (write) => { try { write(); } catch (e) { throw Object.assign(e, { disk: true }); } };
const garbled = (m) => m.decoded === false || m.checksumOk === false || m.magicOk === false;

export class Net {
  constructor(k, chain, { peers = PEERS, port = k.params.port, log = console.log, store = null } = {}) {
    Object.assign(this, { k, chain, hosts: peers, port, log, store });
    this.peers = new Map();   // host -> Peer
    this.mempool = new Map(); // txid -> tx
    this.barred = new Map();  // host -> when it may be dialled again
    this.syncing = false;
    this.turn = 0;            // whose turn it is in the regular sync
  }

  async start() {
    await Promise.all(this.hosts.map((h) => this.#connect(h)));
    // with blocks on disk a bad first sync is no reason to stop: exiting would only validate them all again
    try { await this.sync(); } catch (e) { if (this.chain.height < 0) throw e; this.lastError = { at: Date.now(), message: e.message }; this.log(`sync: ${e.message}`); }
    this.timer = setInterval(() => this.sync([...this.peers.values()][this.turn++ % (this.peers.size || 1)]).catch((e) => { this.lastError = { at: Date.now(), message: e.message }; this.log(`sync: ${e.message}`); }), 30000);
    this.redial = setInterval(() => this.hosts.filter((h) => !this.peers.has(h) && !(this.barred.get(h) > Date.now())).forEach((h) => this.#connect(h)), 60000);
  }

  stop() { clearInterval(this.timer); clearInterval(this.redial); for (const p of this.peers.values()) p.close(); }

  async #connect(host) {
    const peer = new Peer(this.k.p2p, this.k.codec);
    try {
      await peer.connect(host, this.port, { userAgent: USER_AGENT });
    } catch (e) { peer.close(); return; }
    peer.host = host;
    // unsolicited messages: block/tx announcements and the transactions we asked for
    peer.listeners.push({ command: 'inv', fn: (m) => this.#receive(peer, m, () => this.#onInv(peer, m.payload)) });
    peer.listeners.push({ command: 'tx', fn: (m) => this.#receive(peer, m, () => this.#onTx(m.payload)) });
    peer.socket.on('data', () => { if (peer.buf.length > MAX_MESSAGE) this.#drop(peer, invalid('message too large')); });
    peer.socket.on('close', () => { if (this.peers.get(host) === peer) this.peers.delete(host); });
    this.peers.set(host, peer);
    this.log(`peer ${host} ${peer.peerVersion?.userAgent ?? ''} at ${peer.peerVersion?.startHeight ?? '?'}`);
  }

  // Handle an unsolicited message. This runs in the socket's data handler, where a throw would end the process.
  #receive(peer, m, handle) {
    if (garbled(m)) { this.#drop(peer, invalid(`garbled ${m.command} message`)); return; }
    try { handle(); } catch (e) { this.log(`${m.command} from ${peer.host}: ${e.message}`); }
  }

  #onInv(peer, inv) {
    const items = inv?.items ?? inv?.inventory ?? [];
    if (items.some((i) => (i.type & ~WITNESS) === MSG_BLOCK)) this.sync(peer).catch((e) => this.log(`sync: ${e.message}`));
    const want = items.filter((i) => (i.type & ~WITNESS) === MSG_TX && !this.mempool.has(i.hash) && !this.chain.txAt.has(i.hash));
    if (want.length) peer.send('getdata', { items: want.map((i) => ({ type: MSG_TX | WITNESS, hash: i.hash })) });
  }

  #onTx(tx) {
    const txid = this.k.codec.txid(tx);
    if (this.chain.txAt.has(txid) || this.mempool.has(txid)) return;
    const why = this.admit(tx);
    if (!why) this.mempool.set(txid, tx);
  }

  // A mempool admission check: well formed, every input an unspent coin (confirmed or in the pool),
  // no double spend against the pool, outputs not above inputs. Scripts are left to the peers.
  check(tx, spent = this.#spent()) {
    if (!this.k.blocks.validateTransaction(tx).ok) return 'malformed';
    let inSum = 0;
    for (const i of tx.inputs) {
      const key = `${i.prevout.txid}:${i.prevout.vout}`;
      if (spent.has(key)) return 'conflicts with the mempool';
      const coin = this.chain.utxo.get(key)?.output ?? this.mempool.get(i.prevout.txid)?.outputs[i.prevout.vout];
      if (!coin) return 'missing or spent input';
      inSum += coin.value;
    }
    return inSum >= tx.outputs.reduce((s, o) => s + o.value, 0) ? null : 'outputs exceed inputs';
  }

  #spent() { return new Set([...this.mempool.values()].flatMap((t) => t.inputs.map((i) => `${i.prevout.txid}:${i.prevout.vout}`))); }

  // Drop pool entries a new block made invalid (spent inputs, double spends). Works from a snapshot:
  // deleting and re-adding keys while iterating the live Map re-queues them, and the loop never ends.
  // What a transaction needs to come in, besides check(): scripts and signatures (without them anyone could
  // hold up anyone's coins with a forgery), Core's size limit and lowest fee, and room.
  admit(tx) {
    const why = this.check(tx);
    if (why) return why;
    const { codec, blocks, interpreter } = this.k, vsize = codec.txVsize(tx), cache = {};
    if (vsize > 100000) return 'too large';
    const coins = tx.inputs.map(({ prevout: { txid, vout } }) => this.chain.utxo.get(`${txid}:${vout}`)?.output ?? this.mempool.get(txid).outputs[vout]);
    const sum = (list) => list.reduce((s, o) => s + o.value, 0);
    if (sum(coins) - sum(tx.outputs) < vsize / 10) return 'the fee is below 0.1 sat/vB';
    if (this.mempool.size >= 5000) return 'the mempool is full';
    const flags = blocks.scriptFlags(this.chain.height + 1);
    return coins.every((c, i) => interpreter.verifyInput(tx, i, c, coins, flags, { cache }).ok === true) ? null : 'a script or signature is not valid';
  }
  recheck() {
    const pool = [...this.mempool], spent = new Set();
    this.mempool.clear();
    for (const [id, tx] of pool) {
      if (this.chain.txAt?.has(id) || this.check(tx, spent)) continue;
      this.mempool.set(id, tx);
      for (const i of tx.inputs) spent.add(`${i.prevout.txid}:${i.prevout.vout}`);
    }
  }

  // Broadcast: admit, then announce to every peer by sending the transaction itself. One already in the
  // pool is sent again, and one in a block needs nothing. A new one would reach nobody without peers: an error.
  broadcast(tx) {
    const txid = this.k.codec.txid(tx), known = this.mempool.has(txid);
    if (this.chain.txAt?.has(txid)) return txid;
    if (!known && !this.peers.size) throw new Error('the node has no peers right now');
    const why = !known && this.admit(tx);
    if (why) throw new Error(why);
    this.mempool.set(txid, tx);
    for (const p of this.peers.values()) p.send('tx', tx);
    return txid;
  }

  // the order to try peers in: the given one, then by the height they claimed (a claim, no more)
  #order(first) {
    const ps = [...this.peers.values()].sort((a, b) => (b.peerVersion?.startHeight ?? 0) - (a.peerVersion?.startHeight ?? 0));
    return first && ps.includes(first) ? [first, ...ps.filter((p) => p !== first)] : ps;
  }

  async #getHeaders(peer, locator) {
    peer.send('getheaders', { version: 70016, blockLocator: locator, hashStop: ZERO });
    const m = await peer.waitFor(['headers'], 30000);
    if (garbled(m)) throw invalid('garbled headers message');
    return (m.payload?.entries ?? []).map((e) => e.header);
  }

  async #getBlocks(peer, hashes) {
    const got = new Map();
    peer.send('getdata', { items: hashes.map((hash) => ({ type: MSG_BLOCK | WITNESS, hash })) });
    await peer.collect('block', hashes.length, { timeoutMs: 120000, onItem: (m) => got.set(this.k.codec.blockHash(m.payload.header), m.payload) });
    return hashes.map((h) => { const b = got.get(h); if (!b) throw new Error(`block ${h} not delivered`); return b; });
  }

  // Bring the chain to the best tip our peers know: headers first, then the blocks, each validated
  // in full as it is connected. A branch that forks below our tip is taken only with more work, and
  // only once all of it is here and valid: until then our own chain and file stay as they are.
  // If a peer fails us, the next one is asked, so one bad or silent peer can't stop us following the chain.
  async sync(first = null) {
    if (this.syncing) return; this.syncing = true;
    try {
      const peers = this.#order(first);
      if (!peers.length) throw new Error('no testnet5 peer reachable');
      for (const [n, peer] of peers.entries()) {
        if (peer.closed && n < peers.length - 1) continue; // it left while we asked another
        try { await this.#syncFrom(peer); return; } catch (e) {
          if (e.disk) throw e; // our trouble, not the peer's
          this.#drop(peer, e);
          if (n === peers.length - 1) throw e;
        }
      }
    } finally { this.syncing = false; }
  }

  async #syncFrom(peer) {
    const tip = this.chain.tip;
    try {
      if (this.chain.height < 0) { const g = (await this.#getBlocks(peer, [this.k.params.genesisHash]))[0]; this.chain.setGenesis(g); this.#keep(); }
      let readTo = -1; // how far such pages have reached: each must get further
      let from = null; // where to read on from, after a full message of headers we already have
      for (;;) {
        const hdrs = await this.#getHeaders(peer, from ?? this.chain.locator());
        from = null;
        if (!hdrs.length) break;
        let fork = this.chain.byHash.get(hdrs[0].prevBlockHash);
        if (fork == null) throw new Error(`peer ${peer.host} sent headers that connect to nothing we have`);
        // the locator is sparse, so the answer can start with blocks we share: the fork is after those
        let known = 0;
        while (known < hdrs.length && this.chain.hashes[fork + 1] === this.#hash(hdrs[known])) { fork++; known++; }
        const fresh = hdrs.slice(known);
        if (!fresh.length) { if (hdrs.length < 2000) break; if (fork <= readTo) throw invalid(`peer ${peer.host} repeats headers we have`); readTo = fork; from = [this.chain.hashes[fork]]; continue; }
        this.chain.checkHeaders(fork, fresh);
        const more = fork < this.chain.height ? await this.#reorg(peer, fork, fresh, hdrs.length === 2000) : await this.#extend(peer, fresh, hdrs.length === 2000);
        if (!more) break;
      }
      this.lastSync = { at: Date.now(), height: this.chain.height }; // for GET /status
    } finally {
      if (this.chain.tip !== tip) this.recheck(); // also when a later block failed: the chain moved
      disk(() => this.store?.sync());
    }
  }

  #hash(header) { return this.k.codec.blockHash(header); }

  // new blocks on our tip; -> whether the peer may have more
  async #extend(peer, fresh, full) {
    for (let i = 0; i < fresh.length; i += 200) {
      for (const b of await this.#getBlocks(peer, fresh.slice(i, i + 200).map((h) => this.#hash(h)))) {
        this.chain.connect(b);
        this.#keep();
        for (const tx of b.transactions.slice(1)) this.mempool.delete(this.k.codec.txid(tx));
      }
    }
    return full;
  }

  // a branch from below our tip, headers already checked; -> whether the peer may have more
  async #reorg(peer, fork, branch, full) {
    const work = (hs) => hs.reduce((s, h) => s + this.k.headers.work(h), 0n);
    const ours = work(this.chain.headers.slice(fork + 1));
    while (full && work(branch) <= ours) { // longer than one headers message: read on until it outweighs ours or ends
      const next = await this.#getHeaders(peer, [this.#hash(branch.at(-1))]);
      if (!next.length) break;
      if (next[0].prevBlockHash !== this.#hash(branch.at(-1))) throw new Error(`peer ${peer.host} changed branch while we read it`); // honest peers reorg too: try again later
      branch = [...branch, ...next];
      this.chain.checkHeaders(fork, branch);
      full = next.length === 2000;
    }
    if (work(branch) <= ours) return false; // not heavier (yet)
    const blocks = [];
    for (let i = 0; i < branch.length; i += 200) blocks.push(...await this.#getBlocks(peer, branch.slice(i, i + 200).map((h) => this.#hash(h))));
    const dropped = this.chain.blocks.slice(fork + 1);
    const { switched, connected, error } = this.chain.reorg(fork, blocks);
    if (!switched) throw invalid(`kept our chain, the branch from ${fork} failed: ${error?.message}`);
    this.log(`reorg: back to ${fork} (dropped ${dropped.length} block(s), connected ${connected})`);
    disk(() => this.store?.truncate(fork));
    this.#keep();
    // returned transactions go first: what is in the pool may spend them
    this.mempool = new Map([...dropped.flatMap((b) => b.transactions.slice(1).map((tx) => [this.k.codec.txid(tx), tx])), ...this.mempool]);
    for (const b of blocks.slice(0, connected)) for (const tx of b.transactions.slice(1)) this.mempool.delete(this.k.codec.txid(tx));
    if (error) throw error; // the valid part had more work than ours; the peer still sent a bad block
    return full;
  }

  // Let go of a peer that failed us: for ten minutes if what it sent was invalid, for one if it was only
  // slow or silent. A new connection also means no late answer can be taken for the next one.
  // The block itself isn't remembered as bad: a peer can spoil a good block's witness without changing its hash.
  #drop(peer, e) {
    const ms = e.invalid ? BAR_MS : REST_MS;
    this.barred.set(peer.host, Math.max(this.barred.get(peer.host) ?? 0, Date.now() + ms)); // never shortens a longer one
    if (this.peers.get(peer.host) === peer) this.peers.delete(peer.host);
    if (peer.socket) peer.socket.destroy(e); else peer.close(); // destroy ends whatever is waiting for it at once
    this.log(`peer ${peer.host} dropped for ${ms / 60000} min: ${e.message}`);
  }

  // Write to disk whatever validated blocks the file doesn't have yet. Going by height means a write
  // that failed (a full disk) is made good by the next one, and leaves no gap.
  #keep() {
    if (!this.store) return;
    for (let h = this.store.ends.length; h <= this.chain.height; h++) disk(() => this.store.append(Buffer.from(this.k.codec.encode('Block', this.chain.blocks[h]))));
  }
}
