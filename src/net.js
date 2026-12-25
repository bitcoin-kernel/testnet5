// Testnet5 over P2P: connect to peers, sync headers and blocks from genesis, follow the tip (with
// reorgs by most work), and keep a mempool of transactions peers announce or we broadcast.
import { Peer } from 'bitcoin-kernel-node/src/peer.js';
export const USER_AGENT = '/bitcoin-kernel-testnet5:0.0.1/'; // also the implementation an attestation names

export const PEERS = ['lapis.erisian.com.au', 'carmine.libbitcoin.net', 'wormer.libbitcoin.net'];
const MSG_TX = 1, MSG_BLOCK = 2, WITNESS = 0x40000000;
const BAR_MS = 600000;
const ZERO = '0'.repeat(64);

export class Net {
  constructor(k, chain, { peers = PEERS, port = k.params.port, log = console.log, store = null } = {}) {
    Object.assign(this, { k, chain, hosts: peers, port, log, store });
    this.peers = new Map();   // host -> Peer
    this.mempool = new Map(); // txid -> tx
    this.barred = new Map();  // host -> when it may be dialled again
    this.syncing = false;
  }

  async start() {
    await Promise.all(this.hosts.map((h) => this.#connect(h)));
    if (!this.peers.size) throw new Error('no testnet5 peer reachable');
    await this.sync();
    this.timer = setInterval(() => this.sync().catch((e) => { this.lastError = { at: Date.now(), message: e.message }; this.log(`sync: ${e.message}`); }), 30000);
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
    peer.listeners.push({ command: 'inv', fn: (m) => this.#onInv(peer, m.payload) });
    peer.listeners.push({ command: 'tx', fn: (m) => this.#onTx(m.payload) });
    peer.socket.on('close', () => { if (this.peers.get(host) === peer) this.peers.delete(host); });
    this.peers.set(host, peer);
    this.log(`peer ${host} ${peer.peerVersion?.userAgent ?? ''} at ${peer.peerVersion?.startHeight ?? '?'}`);
  }

  #onInv(peer, inv) {
    const items = inv?.items ?? inv?.inventory ?? [];
    if (items.some((i) => (i.type & ~WITNESS) === MSG_BLOCK)) this.sync().catch((e) => this.log(`sync: ${e.message}`));
    const want = items.filter((i) => (i.type & ~WITNESS) === MSG_TX && !this.mempool.has(i.hash) && !this.chain.txAt.has(i.hash));
    if (want.length) peer.send('getdata', { items: want.map((i) => ({ type: MSG_TX | WITNESS, hash: i.hash })) });
  }

  #onTx(tx) {
    const txid = this.k.codec.txid(tx);
    if (this.chain.txAt.has(txid) || this.mempool.has(txid)) return;
    const why = this.check(tx);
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
  recheck() {
    const pool = [...this.mempool], spent = new Set();
    this.mempool.clear();
    for (const [id, tx] of pool) {
      if (this.chain.txAt?.has(id) || this.check(tx, spent)) continue;
      this.mempool.set(id, tx);
      for (const i of tx.inputs) spent.add(`${i.prevout.txid}:${i.prevout.vout}`);
    }
  }

  // Broadcast: admit, then announce to every peer by sending the transaction itself.
  broadcast(tx) {
    const why = this.check(tx);
    if (why) throw new Error(why);
    const txid = this.k.codec.txid(tx);
    this.mempool.set(txid, tx);
    for (const p of this.peers.values()) p.send('tx', tx);
    return txid;
  }

  #peer() {
    const ps = [...this.peers.values()].sort((a, b) => (b.peerVersion?.startHeight ?? 0) - (a.peerVersion?.startHeight ?? 0));
    if (!ps.length) throw new Error('no peers');
    return ps[0];
  }

  async #getHeaders(peer, locator) {
    peer.send('getheaders', { version: 70016, blockLocator: locator, hashStop: ZERO });
    return ((await peer.waitFor(['headers'], 30000)).payload?.entries ?? []).map((e) => e.header);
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
  async sync() {
    if (this.syncing) return; this.syncing = true;
    const tip = this.chain.tip;
    let peer;
    try {
      peer = this.#peer();
      if (this.chain.height < 0) { const g = (await this.#getBlocks(peer, [this.k.params.genesisHash]))[0]; this.chain.setGenesis(g); this.#keep(g); }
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
        if (!fresh.length) { if (hdrs.length < 2000) break; if (fork <= readTo) throw Object.assign(new Error(`peer ${peer.host} repeats headers we have`), { invalid: true }); readTo = fork; from = [this.chain.hashes[fork]]; continue; }
        this.chain.checkHeaders(fork, fresh);
        const more = fork < this.chain.height ? await this.#reorg(peer, fork, fresh, hdrs.length === 2000) : await this.#extend(peer, fresh, hdrs.length === 2000);
        if (!more) break;
      }
      this.lastSync = { at: Date.now(), height: this.chain.height }; // for GET /status
    } catch (e) {
      if (e.invalid && peer) this.#bar(peer, e);
      throw e;
    } finally {
      if (this.chain.tip !== tip) this.recheck(); // also when a later block failed: the chain moved
      this.syncing = false; this.store?.sync();
    }
  }

  #hash(header) { return this.k.codec.blockHash(header); }

  // new blocks on our tip; -> whether the peer may have more
  async #extend(peer, fresh, full) {
    for (let i = 0; i < fresh.length; i += 200) {
      for (const b of await this.#getBlocks(peer, fresh.slice(i, i + 200).map((h) => this.#hash(h)))) {
        this.chain.connect(b);
        this.#keep(b);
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
    if (!switched) throw Object.assign(new Error(`kept our chain, the branch from ${fork} failed: ${error?.message}`), { invalid: true });
    this.log(`reorg: back to ${fork} (dropped ${dropped.length} block(s), connected ${connected})`);
    this.store?.truncate(fork);
    for (const b of blocks.slice(0, connected)) this.#keep(b);
    // returned transactions go first: what is in the pool may spend them
    this.mempool = new Map([...dropped.flatMap((b) => b.transactions.slice(1).map((tx) => [this.k.codec.txid(tx), tx])), ...this.mempool]);
    for (const b of blocks.slice(0, connected)) for (const tx of b.transactions.slice(1)) this.mempool.delete(this.k.codec.txid(tx));
    if (error) throw error; // the valid part had more work than ours; the peer still sent a bad block
    return full;
  }

  // A peer that sent an invalid header or block is dropped, and not dialled again for ten minutes.
  // The block itself isn't remembered as bad: a peer can spoil a good block's witness without changing its hash.
  #bar(peer, e) {
    this.barred.set(peer.host, Date.now() + BAR_MS);
    if (this.peers.get(peer.host) === peer) this.peers.delete(peer.host);
    peer.close();
    this.log(`peer ${peer.host} dropped for ten minutes: ${e.message}`);
  }

  // a block that just validated and connected goes to disk, as the raw bytes it came as
  #keep(block) { this.store?.append(Buffer.from(this.k.codec.encode('Block', block))); }
}
