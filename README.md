# bitcoin-kernel / testnet5

A Bitcoin **testnet5** ([BIP95](https://github.com/bitcoin/bips/blob/master/bip-0095.md)) node and wallet in plain JavaScript, on the [bitcoin-kernel](https://bitcoin-kernel.com/) engine. It checks every block from genesis, in a browser tab or on Node. There is no build step.

| | |
|---|---|
| [Node in a tab](https://bitcoin-kernel.com/testnet5/) | downloads the chain and checks every rule on every block |
| [Wallet](https://bitcoin-kernel.com/testnet5/wallet.html) | receives and sends, from the blocks your own tab checked |
| Node on your machine | follows the network over P2P and serves an esplora-compatible API |

Test coins only: the wallet keeps its key unencrypted in the browser.

## Run it

```sh
npm install
node src/node.js --api 3497   # sync, follow the tip, serve http://127.0.0.1:3497
npm test
```

The first sync checks the whole chain, which takes about 6.5 minutes at block 10,000. The API answers when it is done.

Then open `dashboard.html` in a browser on the same machine: a read-only view of the node (`?api=` for another address), or run `node src/status.js` for a few lines in the terminal.

Tools can use the API in place of a public explorer: `GITMARK_EXPLORER=http://127.0.0.1:3497` for [gitmark](https://git-mark.com/), `FUND_AGENT_TBTC5_API=http://127.0.0.1:3497` for [fund-agent](https://github.com/blocktrails/fund-agent). `src/api.js` lists its calls.

## The wallet

- **Receive:** a Taproot address, and payment requests with an amount as a QR code or a link (`wallet.html#bitcoin:<address>?amount=…`).
- **Send** to an address, or to a Nostr name (`npub1…`, or `did:nostr:…` as on [did-nostr.com](https://did-nostr.com/)). The key in the name is the address, so nothing is looked up. You can give people names of your own; these stay in the browser.
- **How a payment goes out:** the tab signs and checks it, then hands it to Nostr relays (kind 28333, as proposed in nostr-protocol/nips#476) or, by choice, to your own node. A node that listens there passes it on and answers whether it took it.
- **Incoming payments** show as on their way once their coins and signatures are checked. They count only when they are in a block. While the wallet is open in the background it can show a notice.
- **It can be installed** like an app. It needs the internet to open.
- **Fast loading** is on by default: scripts and signatures up to block 10,000 are skipped, and everything else is checked. Settings turns it off; `?assumevalid=<block hash>` picks another block and comes first. This is like Bitcoin Core's `-assumevalid`, but without its condition of two weeks of work on top. If the chain doesn't contain the block, everything is checked.

## How the page gets its blocks

1. **Sealed files,** one per finished difficulty period (2,016 blocks), listed in `epochs/index.json`. From epoch 3 on they have the layout of Bitcoin Core's block files.
2. **`current.bin`,** with every block after the last sealed file. It is rebuilt when the tip moves, and a tab that has most of it fetches only the new end.
3. **The tip** is announced on Nostr as a signed [NIP-333](https://github.com/bitcoin-desktop/headers) event. The tab checks its signature, its author, and the proof of work and links of its 12 headers.

These files are transport, not trust: the tab checks every block itself. No Bitcoin server is asked anything.

A first visit to the node page downloads about 47 MB and takes about 2.5 minutes. The browser keeps the blocks and remembers what it checked, so later visits take a few seconds; a button checks everything again.

## The node

- Validated blocks are kept in `data/blocks.bin`. A restart checks them again and then asks peers for newer ones. Scripts and signatures it checked before are left out, so this takes about 20 seconds at block 10,000. After a change of the engine or the rules everything is checked again, as with `--full`.
- It switches to a branch with more work when there is one.
- A payment enters its mempool only if its coins exist, its scripts and signatures are valid and it pays at least 0.1 sat/vB.
- All unspent coins are held in memory. That works because the chain is small.

## Publishing

What the pages load comes from four programs next to a Bitcoin Core testnet5 node and this one. To publish for yourself, put your own keys, relays and file address in `src/network.js`.

| | |
|---|---|
| `tools/publish-nip333.js --key <file>` | announces the tip on Nostr; `--dry-run` only shows it |
| `tools/publish-current.js` | uploads `current.bin` when the tip moves |
| `tools/relay-payments.js [--key <file>]` | hands payments from Nostr to the node; with a key it also answers the sender. `--sendtx <path>`, the `index.js` of a copy of [sendtx](https://github.com/bitcoincc/sendtx), needs no node |
| `tools/publish-epoch.js` | once a difficulty period is over: makes its file, uploads it, checks the public copy and adds it to the list; then commit `epochs/index.json`. `--dry-run` only makes the file |

A key file holds a Nostr key as 64 hex digits and must be readable only by you.

## How it is checked

- `npm test` runs the rules on real testnet5 headers and blocks, on tampered copies, and on small chains made for the tests.
- It also clicks through the pages in a headless browser: sending, receiving, reloading, a switch of branches. This needs Chrome or Chromium (`CHROME=/path/to/it` picks one) and is skipped without; `npm run test:pages` runs only these.
- `BITCOIND=/path/to/bitcoind npm run test:core` gives good and bad blocks to this node and to an offline Bitcoin Core that has BIP54, and compares the verdicts.
- `node src/check-blocks.js` checks every block of a local Bitcoin Core testnet5 node and compares the coin set.
- `node src/utxo-hash.js --height 2016,4032` prints the hash of the coin set at those heights, as Bitcoin Core's `hash_serialized_3`; `--dump <dir>` writes the snapshot files as `dumptxoutset` does.

## What is where

| | |
|---|---|
| `src/` | the chain, P2P, API and wallet code; `src/browser.js` is the node in a tab |
| `src/wallet-page.js`, `src/notice.js` | the only wallet code that touches the page; `wallet.js`, `send.js`, `payments.js` and `wallet-store.js` don't |
| `src/network.js` | which network this is: its name in the schema, and its relays, keys and file addresses. The shared code is handed these |
| `src/bip54.js`, `src/bip54.jsonld` | the BIP54 rules, for any network that uses them |
| `src/overlays.js` | puts these on top of the engine, as `network.js` asks |
| `tools/` | publishing: sealed files, `current.bin`, the tip on Nostr, payments from Nostr |
| `epochs/` | the list of sealed files, and the first three |

All other consensus rules come from the engine, [`bitcoin-desktop/schema`](https://github.com/bitcoin-desktop/schema), and so does [testnet5 itself, as data](https://github.com/bitcoin-desktop/schema/blob/gh-pages/schema/overlays/testnet5.jsonld): first block, difficulty, port, and BIP54 from block 1. The connection to a peer comes from [`bitcoin-kernel/node`](https://github.com/bitcoin-kernel/node).

**After a change in `src/`,** run `npm run stamp`. The pages name the exact version of each file they load, so a browser never mixes a new page with old files.

## The network

| | |
|---|---|
| Message start | `0x46495645` (`FIVE`) |
| P2P port | `18353` |
| Genesis | `00000000000008c1637e7d3252dc1c333d4546fd6fff6a474b200d674a91d497` |
| Minimum difficulty | `0x1a0fffff` (about 1,048,560), with no 20-minute exception |
| [BIP54](https://github.com/bitcoin/bips/blob/master/bip-0054.md) | from block 1: timewarp fix, no 64-byte transactions, coinbase tied to its height, a limit on legacy signature checks |

More: [testnet-5.github.io](https://testnet-5.github.io/).

## Licence

[AGPL-3.0](LICENSE), like the rest of bitcoin-kernel.
