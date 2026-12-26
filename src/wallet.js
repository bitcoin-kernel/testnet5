// What a wallet shows for one address, worked out from the validated chain alone (src/chain.js).

export const MATURITY = 100; // a block reward can be spent once 100 blocks are on top of it

// -> { value, spendable, coins, txs, history }. Values in sats. The history is newest first, at most
// `limit` rows; `delta` is what the transaction added to the address, or took from it.
export function walletView(chain, address, scriptPubKey, { limit = 50 } = {}) {
  const ids = [...(chain.byAddr.get(address) ?? [])].map((txid) => ({ txid, ...chain.txAt.get(txid) }))
    .sort((a, b) => b.height - a.height || b.index - a.index);
  let value = 0, spendable = 0, coins = 0;
  for (const { txid } of ids) chain.tx(txid).tx.outputs.forEach((o, n) => {
    if (o.scriptPubKey !== scriptPubKey) return;
    const coin = chain.utxo.get(`${txid}:${n}`);
    if (!coin) return; // spent
    value += o.value; coins++;
    if (!coin.coinbase || chain.height - coin.height >= MATURITY) spendable += o.value;
  });
  const history = ids.slice(0, limit).map(({ txid, height, index }) => {
    const { tx } = chain.tx(txid), coinbase = index === 0;
    let delta = 0;
    for (const o of tx.outputs) if (o.scriptPubKey === scriptPubKey) delta += o.value;
    if (!coinbase) for (const { prevout } of tx.inputs) {
      const from = chain.tx(prevout.txid).tx.outputs[prevout.vout];
      if (from.scriptPubKey === scriptPubKey) delta -= from.value;
    }
    return { txid, height, time: chain.headers[height].time, coinbase, delta, wait: coinbase ? Math.max(0, MATURITY - (chain.height - height)) : 0 };
  });
  return { value, spendable, coins, txs: ids.length, history };
}

// sats -> "1.5", exact and without trailing zeros
export function coinsText(sats) {
  const s = String(Math.abs(sats)).padStart(9, '0'), frac = s.slice(-8).replace(/0+$/, '');
  return (sats < 0 ? '-' : '') + Number(s.slice(0, -8)).toLocaleString('en-US') + (frac ? `.${frac}` : '');
}
