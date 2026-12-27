// Loaded before tools/relay-payments.js: a relay that gives two payments, twice, and prints what is posted to it.
import { NETWORK } from '../../src/network.js';
import { bytesToHex } from '@noble/hashes/utils';
import { schnorr } from '@noble/curves/secp256k1';

NETWORK.replyKey = bytesToHex(schnorr.getPublicKey('11'.repeat(32)));
const event = { id: 'e', kind: 28333, tags: [['magic', '46495645'], ['transactions', 'aa'.repeat(60), 'bb'.repeat(60)]] };
globalThis.WebSocket = class {
  constructor() { setTimeout(() => this.onopen()); }
  send(s) {
    const m = JSON.parse(s);
    if (m[0] === 'EVENT') console.log(`posted: ${JSON.stringify(m[1])}`);
    else for (const a of [['EVENT', 'pay', event], ['EVENT', 'pay', event], ['EOSE', 'pay']]) setTimeout(() => this.onmessage({ data: JSON.stringify(a) }));
  }
  close() {}
};
