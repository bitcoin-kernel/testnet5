// Payments over Nostr, so a browser can send without a node of its own: kind 28333 events with the network's
// magic and the raw transaction, the convention of nostr-protocol/nips#476. The kind is ephemeral: relays
// pass it on to whoever is listening and don't keep it. tools/relay-payments.js is the listening side.
// No Node imports: the same file runs in the browser.

const KIND = 28333;
const MIN_HEX = 120, MAX_HEX = 800000; // the smallest transaction there is, and Core's largest
const hexOf = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

// A payment as a signed event. The key is made here and thrown away: the payment carries its own
// signatures, and a lasting key would link one payment to the next.
export async function paymentEvent(magic, hex, schnorr, now = Math.floor(Date.now() / 1000)) {
  const key = schnorr.utils.randomPrivateKey(), pubkey = hexOf(schnorr.getPublicKey(key));
  const tags = [['magic', magic], ['transactions', hex]];
  const id = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([0, pubkey, now, KIND, tags, '']))));
  return { id: hexOf(id), pubkey, created_at: now, kind: KIND, tags, content: '', sig: hexOf(await schnorr.sign(id, key)) };
}

// The raw transactions (at most 5) an event carries for our network; [] for anything else. Only their shape is checked
// here (the node they go to checks the rest), and so not the event's signature either.
export function paymentsIn(magic, e) {
  const tag = (name) => (Array.isArray(e?.tags) ? e.tags : []).find((t) => Array.isArray(t) && t[0] === name) ?? [];
  if (e?.kind !== KIND || tag('magic')[1] !== magic) return [];
  return tag('transactions').slice(1).filter((h) => typeof h === 'string' && h.length >= MIN_HEX && h.length <= MAX_HEX && h.length % 2 === 0 && /^[0-9a-f]+$/.test(h)).slice(0, 5);
}

// A listening node's answer to a payment, also ephemeral. It names the payment by the hash of its bytes, so it can't
// be turned against another one, and counts only when signed by a key we know: anyone can post on a relay,
// and a false "refused" could make someone pay twice.
export const REPLY_KIND = 28334;
export const hashOf = async (hex) => hexOf(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(hex.match(/../g), (x) => parseInt(x, 16)))));
// without its id and signature
export const replyEvent = (magic, hash, ok, why, pubkey, now = Math.floor(Date.now() / 1000)) => ({ kind: REPLY_KIND, pubkey, created_at: now,
  tags: [['magic', magic], ['x', hash], ['status', ok ? 'taken' : 'refused']], content: ok ? '' : why.slice(0, 100) });
// -> { hash, ok, why, at }, or null. The signature is not checked here: do that when the hash is one of ours.
// from: the public key replies count from; without one none do
export function replyIn(magic, from, e, now = Date.now() / 1000) {
  const tag = (name) => (Array.isArray(e?.tags) ? e.tags : []).find((t) => Array.isArray(t) && t[0] === name)?.[1], status = tag('status');
  if (!from || e?.kind !== REPLY_KIND || e.pubkey !== from || tag('magic') !== magic || !Number.isFinite(e.created_at) || !(Math.abs(now - e.created_at) < 600) || !['taken', 'refused'].includes(status)) return null;
  return { hash: tag('x'), ok: status === 'taken', why: typeof e.content === 'string' ? e.content.slice(0, 100) : '', at: e.created_at };
}

// Give an event to one relay. -> true when the relay says it took it
export const post = (url, event, timeoutMs = 10000) => new Promise((resolve) => {
  let ws;
  const end = (ok) => { clearTimeout(timer); try { ws?.close(); } catch {} resolve(ok); };
  const timer = setTimeout(end, timeoutMs, false);
  try { ws = new WebSocket(url); } catch { return end(false); }
  ws.onopen = () => ws.send(JSON.stringify(['EVENT', event]));
  ws.onmessage = (m) => { let a; try { a = JSON.parse(m.data); } catch { return; } if (a?.[0] === 'OK' && a[1] === event.id) end(a[2] === true); };
  ws.onerror = ws.onclose = () => end(false);
});

// Listen on one relay for good. Asks again every few minutes, which also shows a connection that died
// quietly. When connections keep failing it waits longer each time (up to 10 minutes), so a relay that is down or
// turns us away isn't pestered. `also`: more filters to ask for on the same connection; payments: false
// leaves only those. -> a function that stops it, with .send(event) to post on the same connection
export function listen(url, onEvent, { log = () => {}, again = 300000, first = 5000, also = [], payments = true } = {}) {
  let wait = first, stop = () => {}, send = () => {};
  const open = () => {
    let ws, beat, quiet, ended = false;
    const since = Date.now();
    stop = () => { ended = true; clearInterval(beat); clearTimeout(quiet); try { ws?.close(); } catch {} };
    const end = (why) => {
      if (ended) return;
      ended = true; clearInterval(beat); clearTimeout(quiet); send = () => {};
      try { ws?.close(); } catch {}
      if (Date.now() - since > 60000) wait = first;
      log(`${url}: ${why}; trying again in ${Math.round(wait / 1000)} s`);
      const t = setTimeout(open, wait); stop = () => clearTimeout(t); wait = Math.min(wait * 2, 600000);
    };
    const ask = () => {
      clearTimeout(quiet); quiet = setTimeout(end, 30000, 'no answer');
      try { ws.send(JSON.stringify(['REQ', 'pay', ...(payments ? [{ kinds: [KIND], since: Math.floor(Date.now() / 1000) - 600 }] : []), ...also])); } catch { end('closed'); }
    };
    quiet = setTimeout(end, 30000, 'no connection');
    try { ws = new WebSocket(url); } catch (e) { return end(e.message); }
    ws.onopen = () => { log(`${url}: connected`); send = (event) => { try { ws.send(JSON.stringify(['EVENT', event])); } catch {} }; ask(); beat = setInterval(ask, again); };
    ws.onmessage = (m) => {
      let a; try { a = JSON.parse(m.data); } catch { return; }
      if (a?.[0] === 'EVENT') try { onEvent(a[2]); } catch (e) { log(`${url}: an event we could not read: ${e.message}`); } // whatever a relay sends, it must not stop us
      if (a?.[0] === 'EOSE') clearTimeout(quiet);
      if (a?.[0] === 'OK' && a[2] === false) log(`${url}: did not take our event: ${typeof a[3] === 'string' ? a[3].slice(0, 100) : ''}`);
      if (a?.[0] === 'CLOSED') end(`turned away: ${typeof a[2] === 'string' ? a[2].slice(0, 100) : ''}`);
    };
    ws.onerror = ws.onclose = () => end('closed');
  };
  open();
  return Object.assign(() => stop(), { send: (event) => send(event) });
}
