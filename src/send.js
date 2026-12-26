// Make a payment from one Taproot address: choose the coins, sign them, and have the engine check the
// result as a node would. Nothing here touches the network or stores anything. The engine's
// `addressToScript` and the signer are passed in, because the page and the tests load them differently.
import { coinsOf, coinsText, MATURITY } from './wallet.js';

export const MAX_RATE = 500;     // sat/vB; more is surely a slip
const MAX_WEIGHT = 400000;       // nodes don't relay a larger transaction
const PAYABLE = /^(76a914.{40}88ac|a914.{40}87|0014.{40}|0020.{64}|5120.{64})$/; // the address types people hold keys for

const size = (n) => (n < 0xfd ? 1 : 3);
// weight of a transaction with `n` Taproot key spends (64-byte signatures) and these output scripts
export const weightOf = (n, scripts) => 4 * (8 + size(n) + 41 * n + size(scripts.length) + scripts.reduce((s, x) => s + 9 + x.length / 2, 0)) + 2 + 66 * n;
// the smallest output nodes relay (Core's GetDustThreshold at 3 sat/vB)
export const dustOf = (script) => 3 * (9 + script.length / 2 + (/^(00|5120)/.test(script) ? 67 : 148));

// Choose coins for a payment, largest first. `amount` in sats, or null for everything that can be spent.
// `locked` holds the coins ('txid:vout') already used by payments that are not mined yet.
// -> { from, to, amount, fee, change, inputs, outputs }
export function planPayment(chain, { address, script, to, amount, rate, locked = new Set() }, addressToScript) {
  const dest = addressToScript(to, chain.k.params);
  if (!dest || !PAYABLE.test(dest)) throw new Error('that is not a testnet address, npub, did:nostr name or a name you saved');
  if (!(rate >= 1 && rate <= MAX_RATE)) throw new Error(`the fee rate must be from 1 to ${MAX_RATE} sat/vB`);
  if (amount !== null && !(Number.isSafeInteger(amount) && amount >= dustOf(dest))) throw new Error(`the smallest payment is ${dustOf(dest)} sats`);
  const fee = (n, scripts) => Math.ceil(Math.ceil(weightOf(n, scripts) / 4) * rate);
  const coins = coinsOf(chain, address, script).filter((c) => c.spendable && !locked.has(c.key) && c.value > 58 * rate).sort((a, b) => b.value - a.value);
  const done = (inputs, pay, change, paid) => ({ from: { address, script }, to, amount: pay, fee: paid, change, inputs,
    outputs: [{ value: pay, scriptPubKey: dest }, ...(change ? [{ value: change, scriptPubKey: script }] : [])] });

  const fits = [];
  let total = 0;
  for (const c of coins) {
    if (weightOf(fits.length + 1, [dest, script]) > MAX_WEIGHT) break;
    fits.push(c); total += c.value;
    if (amount === null || total < amount + fee(fits.length, [dest])) continue;
    const change = total - amount - fee(fits.length, [dest, script]);
    // change too small to be worth an output goes to the fee
    return change >= dustOf(script) ? done(fits, amount, change, total - amount - change) : done(fits, amount, 0, total - amount);
  }
  const most = total - fee(fits.length, [dest]);
  if (amount === null && most >= dustOf(dest)) return done(fits, most, 0, total - most);
  if (!fits.length || most <= 0) throw new Error(locked.size ? 'your other coins are in payments still waiting to be mined' : 'there is nothing to spend yet');
  throw new Error(`the most one payment can send now is ${coinsText(most)}`);
}

// Sign a plan and check it. `sign(hash32, priv)` gives a BIP340 signature; `pause` lets the page breathe.
// -> { txid, hex }
export async function signPayment(chain, plan, priv, sign, pause = async () => {}) {
  const { codec, interpreter, blocks } = chain.k;
  const prevouts = plan.inputs.map(({ key }) => { const c = chain.utxo.get(key); if (!c) throw new Error('a coin was spent in the meantime; please start again'); return c.output; });
  const tx = { version: 2, lockTime: 0, outputs: plan.outputs, witness: [],
    inputs: plan.inputs.map(({ key }) => { const [txid, vout] = key.split(':'); return { prevout: { txid, vout: +vout }, scriptSig: '', sequence: 0xfffffffd }; }) };
  const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  const cache = {};
  for (let i = 0; i < prevouts.length; i++) {
    tx.witness.push([hex(await sign(interpreter.sighashTaproot(tx, i, prevouts, 0, { cache }), priv))]);
    if (i % 20 === 19) await pause();
  }
  // from here on, only the bytes that would be sent
  const raw = hex(codec.encode('Transaction', tx)), sent = codec.decode('Transaction', raw), checked = {};
  const sum = (list) => list.reduce((s, o) => s + o.value, 0);
  if (!blocks.validateTransaction(sent).ok) throw new Error('the engine refused the payment');
  // (up to 22,000 sats more when the change was too small for an output of its own)
  if (sum(prevouts) - sum(sent.outputs) !== plan.fee || codec.txVsize(sent) * MAX_RATE + 22000 < plan.fee) throw new Error('the fee is not the one shown');
  for (let i = 0; i < prevouts.length; i++) {
    const r = interpreter.verifyInput(sent, i, prevouts[i], prevouts, blocks.scriptFlags(chain.height + 1), { cache: checked });
    if (r.ok !== true) throw new Error(`the engine refused the signature of coin ${i + 1}`);
    if (i % 20 === 19) await pause();
  }
  return { txid: codec.txid(sent), hex: raw };
}

// Payments not mined yet: drop one only when a block has it, or has spent one of its coins another way.
// (A coin this chain doesn't know yet proves nothing: another tab may be a block ahead.)
export const stillWaiting = (chain, sent) => sent.filter((p) => !chain.txAt.has(p.txid) && !p.inputs.some((key) => chain.spentBy.has(key)));

// A payment heard of before it is in a block: { txid, amount, inputs } it would pay to `script`, once its coins and
// signatures are checked. null when it couldn't go in the next block, or is that script's own payment. Anyone
// can send us these, so only ones that are quick to check count: small, from coins that take one signature each.
export function paymentTo(chain, hex, script) {
  const { codec, interpreter, blocks } = chain.k, next = chain.height + 1, cache = {};
  if (hex.length > 10000) return null;
  try {
    const tx = codec.decode('Transaction', hex), inputs = tx.inputs.map(({ prevout }) => `${prevout.txid}:${prevout.vout}`);
    const amount = sumOf(tx.outputs.filter((o) => o.scriptPubKey === script)), coins = inputs.map((key) => chain.utxo.get(key));
    const plain = ({ output: { scriptPubKey: s } }, i) => /^0014.{40}$/.test(s) || (/^5120.{64}$/.test(s) && tx.witness[i].length === 1);
    if (!amount || !coins.every((c, i) => c && c.output.scriptPubKey !== script && plain(c, i) && (!c.coinbase || next - c.height >= MATURITY))) return null;
    // time locks: only a block height that has come (as Bitcoin Core's wallet sets it)
    if (tx.lockTime >= next || tx.inputs.some(({ sequence: s }) => !(s & 0x80000000) && s & 0xffff)) return null;
    const outs = coins.map((c) => c.output), flags = blocks.scriptFlags(next);
    if (!blocks.validateTransaction(tx).ok || sumOf(outs) - sumOf(tx.outputs) < codec.txVsize(tx) / 10) return null; // no node takes less than 0.1 sat/vB
    return outs.every((o, i) => interpreter.verifyInput(tx, i, o, outs, flags, { cache }).ok === true) ? { txid: codec.txid(tx), amount, inputs, from: [...new Set(outs.map((o) => chain.addressOf(o.scriptPubKey)))] } : null;
  } catch { return null; }
}
const sumOf = (outputs) => outputs.reduce((s, o) => s + o.value, 0);
