// Payments on their way, out and in: handing a signed one to Nostr relays or to a node, what a node answered, and
// payments heard of that are for a key here. No page code: this keeps what happened in the store (wallet-store.js)
// and says it in words; the page shows it.
import { NIP333 } from './nip333.js';
import { paymentEvent, post, hashOf, replyIn } from './nostr-tx.js';
import { paymentTo } from './send.js';

export const replied = ({ ok, why }) => ok ? 'A testnet5 node has it. It is done once it is mined.'
  : `A testnet5 node refused it: ${why}. To try again, open it below and press Send again: making a new payment could pay twice.`;

// magic: the network's, as hex. verify: checks a Nostr event's signature. nodeUrl: the API of the person's own node
export function payments({ store, magic, schnorr, verify, nodeUrl, relays = NIP333.relays }) {
  const replyTo = (txid) => store.sent().find((p) => p.txid === txid)?.reply;

  // Every relay sends a copy of a reply. The newest counts, but a yes always wins: the payment may go through.
  function keepReply(txid, reply) {
    const old = replyTo(txid);
    if (!old || (reply.ok ? !old.ok || reply.at > old.at : !old.ok && reply.at > old.at)) store.keepSent(store.sent().map((p) => p.txid === txid ? { ...p, reply } : p));
  }

  // An event that may be a node's reply to a payment sent here. -> that payment's txid, or null
  async function answered(event) {
    const r = replyIn(magic, event), sent = r ? store.sent().filter((p) => typeof p?.hex === 'string') : [];
    const txid = sent[(await Promise.all(sent.map((p) => hashOf(p.hex)))).indexOf(r?.hash)]?.txid;
    if (!txid || !verify(event)) return null;
    keepReply(txid, { ok: r.ok, why: r.why, at: r.at });
    return txid;
  }

  // Give a signed payment to the Nostr relays, for a node that listens there. A relay's yes doesn't say that a node
  // has it: only a block does. -> { text: what to tell the person, before: when the last reply came until now }
  async function overNostr({ txid, hex }) {
    const before = replyTo(txid)?.at, event = await paymentEvent(magic, hex, schnorr);
    const took = (await Promise.all(relays.map((url) => post(url, event)))).filter(Boolean).length;
    const reply = replyTo(txid); // it can be here before the slowest relay
    const text = reply && reply.at !== before ? replied(reply) : took ? `Handed to ${took} of ${relays.length} Nostr relays, for a testnet5 node to pass on. If it isn't mined within an hour, open it below and send it again.`
      : 'No Nostr relay said that it took it, so it may not have gone out. It is kept below: open it to send it again, use your own node, or copy it.';
    return { text, before };
  }

  // Give it to the node on this computer. -> what to tell the person
  async function toOwnNode({ txid, hex }) {
    const ask = (path, o) => fetch(nodeUrl + path, { signal: AbortSignal.timeout(60000), ...o });
    let r, said;
    try { r = await ask('/tx', { method: 'POST', body: hex }); said = await r.text(); }
    catch { return 'No answer from a testnet5 node on this computer. The payment is kept below: open it to send it another way.'; }
    const yes = (text) => { keepReply(txid, { ok: true, why: '', at: Math.floor(Date.now() / 1000) }); return text; };
    if (r.ok && said === txid) return yes('Your node has it. It is done once it is mined.');
    if (await ask(`/tx/${txid}`).then((x) => x.ok, () => false)) return yes('Your node already has it.');
    return `Your node refused it: ${said.slice(0, 300)}`;
  }

  // A payment heard of. It is kept if it is valid on this chain and pays one of `owned` (script -> address).
  // -> [{ from, to, txid, amount, inputs, at, known: whether it was kept before }]
  function incoming(chain, hex, owned) {
    const found = [];
    for (const [script, to] of owned) {
      const p = paymentTo(chain, hex, script), list = store.coming();
      if (!p) continue;
      const kept = { ...p, to, at: Date.now() };
      found.push({ ...kept, known: list.some((x) => x.txid === p.txid && x.to === to) });
      store.keepComing([...list.filter((x) => x.to !== to || !x.inputs.some((i) => p.inputs.includes(i))), kept]);
    }
    return found;
  }

  return { answered, overNostr, toOwnNode, incoming };
}
