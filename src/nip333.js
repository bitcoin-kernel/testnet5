// The network's tip as NIP-333 says it: the newest kind 33333 event of the publisher we know, for this network, read
// from several relays. Each event is checked here before it counts: Schnorr signature, author, and its 12 headers
// (proof of work, each linking to the one before, the `tip` tag matching). The highest checked tip wins. No request
// to any Bitcoin server. `network` is what network.js has: short, relays, tipKey.

// the announcement of a tip, still to be signed; headers: the last ones as hex, oldest first
export const headersEvent = ({ short }, headers, tip) => ({ kind: 33333, content: headers.join(''),
  tags: [['d', short], ['n', short], ['tip', String(tip)], ['alt', `Bitcoin headers ${tip - headers.length + 1}-${tip}`]] });

// what to ask a relay for
export const tipFilter = ({ short, tipKey }) => ({ kinds: [33333], authors: [tipKey], '#d': [short], limit: 3 });

function ask(url, filter, timeoutMs) {
  return new Promise((resolve) => {
    let ws, done = false; const events = [];
    const finish = () => { if (done) return; done = true; clearTimeout(timer); try { ws.close(); } catch {} resolve(events); };
    const timer = setTimeout(finish, timeoutMs);
    try { ws = new WebSocket(url); } catch { return finish(); }
    ws.onopen = () => ws.send(JSON.stringify(['REQ', 'tip', filter]));
    ws.onmessage = (m) => {
      let msg; try { msg = JSON.parse(m.data); } catch { return; }
      if (msg[0] === 'EVENT' && msg[1] === 'tip') events.push(msg[2]);
      if (msg[0] === 'EOSE') finish();
    };
    ws.onerror = finish; ws.onclose = finish;
  });
}

// -> { tip, hash, relays, created_at, headers } or null
export async function nostrTip(k, verifyNostrEvent, network, { timeoutMs = 6000 } = {}) {
  const answers = await Promise.all(network.relays.map((r) => ask(r, tipFilter(network), timeoutMs).then((evs) => evs.map((e) => ({ e, r })))));
  const ok = new Map(); // event id -> { result, relays }
  for (const { e, r } of answers.flat()) {
    if (ok.has(e.id)) { ok.get(e.id).relays.add(r); continue; }
    const result = tipIn(k, verifyNostrEvent, network, e);
    if (result) ok.set(e.id, { result, relays: new Set([r]) });
  }
  const best = [...ok.values()].sort((a, b) => b.result.tip - a.result.tip || b.result.created_at - a.result.created_at)[0];
  return best ? { ...best.result, relays: best.relays.size } : null;
}

// one event -> { tip, hash, … }, or null when it doesn't check out
export function tipIn(k, verifyNostrEvent, { short, tipKey }, e) {
  try {
    if (e?.kind !== 33333 || e.pubkey !== tipKey) return null;
    if (!e.tags.some((t) => t[0] === 'd' && t[1] === short)) return null;
    if (e.created_at > Date.now() / 1000 + 600) return null; // dated in the future: refused
    if (!verifyNostrEvent(e)) return null;
    const tip = Number(e.tags.find((t) => t[0] === 'tip')?.[1]);
    if (!Number.isInteger(tip) || e.content.length % 160 !== 0) return null;
    const headers = [];
    for (let i = 0; i < e.content.length; i += 160) headers.push(k.codec.decode('BlockHeader', e.content.slice(i, i + 160)));
    for (let i = 0; i < headers.length; i++) {
      if (!k.codec.checkProofOfWork(headers[i])) return null;
      if (i && headers[i].prevBlockHash !== k.codec.blockHash(headers[i - 1])) return null;
    }
    return { tip, hash: k.codec.blockHash(headers.at(-1)), created_at: e.created_at, headers, firstHeight: tip - headers.length + 1 };
  } catch { return null; }
}
