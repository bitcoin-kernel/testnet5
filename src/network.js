// The network that the node, the pages and the tools here run on. Its consensus settings (magic, port, first block,
// difficulty) are data in the schema: the entry called `id`, in the engine's testnet5 overlay. This is the rest. Only programs
// and pages read this file; the modules they share are handed what they need.
export const NETWORK = {
  id: 'btc:testnet5',
  name: 'testnet5', // what the pages keep in a browser is stored under this name: with another one, keys and payments would seem gone
  short: 'tbtc5', // its coin, and what it is called on Nostr and in file names
  agent: '/bitcoin-kernel-testnet5:0.0.1/', // what the node calls itself, to peers and in attestations
  overlays: ['testnet5', 'bip54'], // what it adds to the engine (overlays.js): its own entry, and the BIP54 rules
  page: 'https://bitcoin-kernel.com/testnet5/', // where these pages are, with the list of sealed files (epochs/index.json)
  files: 'https://pub-8cae8bad22cf4f44b22188af9b1c0064.r2.dev/testnet5/', // the newest blocks (current.json), and epochs from 3 on
  faucets: 'https://testnet-5.github.io/#faucets', // our list of them, so that this needs no change when one goes
  explorer: 'https://testnet5.info/testnet5/tx/', // + a transaction id
  node: 'http://127.0.0.1:3497', // the API of a node on one's own computer: `node src/node.js`
  peers: ['lapis.erisian.com.au', 'carmine.libbitcoin.net', 'wormer.libbitcoin.net'],
  relays: ['wss://relay.primal.net', 'wss://purplerelay.com', 'wss://nostr.stakey.net', 'wss://soloco.nl'],
  tipKey: 'cccccc0a8338a4aba51691f309f2f892c6c58f655a1ec3fc30522c894c166d9c', // signs the tip on Nostr (tools/publish-nip333.js)
  replyKey: 'c5a38a5976a458080a4892cf47aceb732d27290046b1a09d7d8e1d32a4583ed5', // signs a node's answers to payments (tools/relay-payments.js); null: none
  assumeValid: '000000000000001197a0b1f32456b5e51ff3da376b80dd45008e5774b203d427', // block 10,000, for the wallet's fast loading
};
