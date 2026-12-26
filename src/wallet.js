// What a wallet shows for one address, worked out from the validated chain alone (src/chain.js).

export const MATURITY = 100; // a block reward can be spent once 100 blocks are on top of it

// The unspent coins of an address: { key: 'txid:vout', value, spendable }. An address is found by name in
// the chain's index, and its outputs are told apart by their script.
export function coinsOf(chain, address, scriptPubKey) {
  const out = [];
  for (const txid of chain.byAddr.get(address) ?? []) chain.tx(txid).tx.outputs.forEach((o, n) => {
    const key = `${txid}:${n}`, coin = o.scriptPubKey === scriptPubKey && chain.utxo.get(key);
    if (coin) out.push({ key, value: o.value, spendable: !coin.coinbase || chain.height - coin.height >= MATURITY });
  });
  return out;
}

// -> { value, spendable, coins, txs, history }. Values in sats. The history is newest first, at most
// `limit` rows; `delta` is what the transaction added to the address, or took from it.
export function walletView(chain, address, scriptPubKey, { limit = 50 } = {}) {
  const ids = [...(chain.byAddr.get(address) ?? [])].map((txid) => ({ txid, ...chain.txAt.get(txid) }))
    .sort((a, b) => b.height - a.height || b.index - a.index);
  const coins = coinsOf(chain, address, scriptPubKey), sum = (list) => list.reduce((t, c) => t + c.value, 0);
  const history = ids.slice(0, limit).map(({ txid, height, index }) => {
    const { tx } = chain.tx(txid), coinbase = index === 0;
    let delta = 0;
    const paidBy = new Set();
    for (const o of tx.outputs) if (o.scriptPubKey === scriptPubKey) delta += o.value;
    if (!coinbase) for (const { prevout } of tx.inputs) {
      const from = chain.tx(prevout.txid).tx.outputs[prevout.vout];
      if (from.scriptPubKey === scriptPubKey) delta -= from.value;
      paidBy.add(chain.addressOf(from.scriptPubKey));
    }
    const others = delta < 0 ? tx.outputs.filter((o) => o.scriptPubKey !== scriptPubKey).map((o) => chain.addressOf(o.scriptPubKey)) : [...paidBy]; // who was paid, or who paid
    return { txid, height, time: chain.headers[height].time, coinbase, delta, others, wait: coinbase ? Math.max(0, MATURITY - (chain.height - height)) : 0 };
  });
  return { value: sum(coins), spendable: sum(coins.filter((c) => c.spendable)), coins: coins.length, txs: ids.length, history };
}

// sats -> "1.5", exact and without trailing zeros
export function coinsText(sats) {
  const s = String(Math.abs(sats)).padStart(9, '0'), frac = s.slice(-8).replace(/0+$/, '');
  return (sats < 0 ? '-' : '') + Number(s.slice(0, -8)).toLocaleString('en-US') + (frac ? `.${frac}` : '');
}

// "1.5" -> sats, or null when it isn't an amount. "1,5" and "1,500" could mean two things, so they are
// refused; commas are read only in full, as this page writes them: "1,500.25".
export function parseCoins(text) {
  const t = String(text).trim(), m = (/^\d{1,3}(,\d{3})+\./.test(t) ? t.replaceAll(',', '') : t).match(/^(\d{1,8})?(?:\.(\d{0,8}))?$/);
  return m && (m[1] || m[2]) ? Number((m[1] ?? '') + (m[2] ?? '').padEnd(8, '0')) : null;
}

// A payment request as a bitcoin: URI (BIP21), with an amount or without.
export const requestText = (address, sats) => `bitcoin:${address}${sats ? `?amount=${coinsText(sats).replaceAll(',', '')}` : ''}`;

// -> { to, sats: a number or null }, or null when it isn't a request we understand in full
export function parseRequest(text) {
  const m = String(text).trim().match(/^bitcoin:([a-z0-9]{14,100})(?:\?(.*))?$/i);
  if (!m) return null;
  const params = [...new URLSearchParams(m[2] ?? '')].map(([name, value]) => [name.toLowerCase(), value]);
  const [amount = null, ...more] = params.filter(([name]) => name === 'amount').map(([, value]) => value);
  if (more.length || params.some(([name]) => name.startsWith('req-'))) return null; // something it requires, and we don't know
  if (amount !== null && !/^(\d{1,8}\.?|\d{0,8}\.\d{1,8})$/.test(amount)) return null;
  return { to: /^TB1/.test(m[1]) ? m[1].toLowerCase() : m[1], sats: amount === null ? null : parseCoins(amount.replace(/^\./, '0.').replace(/\.$/, '')) };
}
