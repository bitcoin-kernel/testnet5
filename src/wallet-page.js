// The wallet page: draws wallet.html and answers its buttons. What it shows is worked out in wallet.js and send.js,
// what it keeps is in wallet-store.js, and payments on their way are in payments.js.
import { byName, byAddress, rename } from './people.js';
import { nostrKey, npubOf, didOf } from './nostr-name.js';
import { walletView, coinsText, parseCoins, requestText, parseRequest } from './wallet.js';
import { planPayment, signPayment, stillWaiting, MAX_RATE } from './send.js';
import { walletStore } from './wallet-store.js';
import { payments } from './payments.js';
import { notice, canNotify } from './notice.js';
import { pace, paceText } from './pace.js';
import { tipFilter } from './nip333.js';
import { NETWORK } from './network.js';
import { paymentsIn, listen, REPLY_KIND } from './nostr-tx.js';

const $ = (id) => document.getElementById(id);
const fmt = (n) => Number(n).toLocaleString();
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const store = walletStore(localStorage, NETWORK.name), { settings, set, people, coming, sent: waiting, keepSent: keep } = store;
let ring, node, me, api, schnorr, pay, plan, all = false, drawn = 0, listed = '', pause, listening, request, owned = new Map(); // owned: script -> address, for every key here
const open = new Set(); // the rows of the activity list that are unfolded

const say = (text) => { $('sendnote').textContent = text; $('sendnote').hidden = !text; };
const problem = (id, e) => { $(id).textContent = e?.message ?? ''; $(id).hidden = !e; };

const fours = (address) => el('span', { className: 'fours' }, ...address.match(/.{1,4}/g).map((textContent) => el('span', { textContent }))); // easier to check; copies without gaps

$('apart').hidden = !navigator.standalone; // iPhone and iPad only: other browsers share the keys with the app

// ---- tabs ----
const TABS = ['wallet', 'send', 'receive', 'settings'];
function show() {
  // a payment link: wallet.html#bitcoin:<address>?amount=… (after the #, so it isn't sent to the web server)
  const raw = location.hash.slice(1); let link = raw, bad = false;
  try { link = decodeURIComponent(raw); } catch {}
  if (/^bitcoin:/i.test(link)) { // as it is, or encoded as a whole: some programs do that
    const r = parseRequest(raw) ?? parseRequest(link);
    if (r) request = r; else bad = true;
    if (me || bad) history.replaceState(null, '', r ? '#send' : '#wallet'); // without a key it stays, so a reload keeps it
  }
  const want = location.hash.slice(1), tab = !me || want === 'add' ? 'add' : TABS.includes(want) ? want : 'wallet';
  $('tabs').hidden = !me;
  for (const s of document.querySelectorAll('[data-tab]')) s.hidden = s.dataset.tab !== tab;
  for (const a of $('tabs').children) { if (a.hash === `#${tab}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
  $('keytitle').textContent = me ? 'Add a key' : request ? 'First, a key to pay with' : `Your ${NETWORK.name} wallet`;
  if (tab !== 'settings') hideKey();
  if (tab !== 'add') $('key').value = '';
  if (bad) say('This payment link can’t be read. Ask for a new one, or for the address and the amount.');
  if (me && request && !$('back').disabled) { form(); empty(); fill(request); request = null; say(FROMLINK); } // while a payment goes out, it waits
}
const FROMLINK = 'Filled in from a payment link. Nothing is sent until you review it: make sure it came from who you want to pay.';
function fill({ to, sats }) {
  $('to').value = to;
  if (sats) $('amount').value = coinsText(sats).replaceAll(',', ''); else if (all) $('amount').value = '';
  all = false; preview();
}
const go = (tab) => { if (location.hash !== `#${tab}`) history.pushState(null, '', `#${tab}`); show(); scrollTo(0, 0); };
addEventListener('hashchange', show);
addEventListener('pagehide', hideKey); // or the browser's Back button could bring the page back with the key on it
addEventListener('pagehide', () => { listening?.forEach((stop) => stop()); listening = null; });
addEventListener('pageshow', () => { if (node) onUpdate(node); }); // back again: listen again
addEventListener('storage', (ev) => { if (ev.key === store.keys.settings) drawSettings(); if (ev.key === store.keys.people) drawPeople(); if (me) draw(); }); // changed in another tab
document.addEventListener('click', (ev) => { if (ev.target.closest?.('a[href^="#"]')) say(''); });

// ---- keys ----
function choose(name) {
  const keys = ring.list(), key = keys.find((k) => k.name === name) ?? keys[0];
  owned = new Map(keys.map((k) => { const { tb1p, xonly } = ring.info(k.priv); return [`5120${xonly}`, tb1p]; }));
  problem('err');
  if (!key) return show();
  store.choose(key.name);
  const { tb1p, xonly } = ring.info(key.priv);
  me = { priv: key.priv, address: tb1p, script: `5120${xonly}` };
  $('address').replaceChildren(fours(tb1p)); const npub = npubOf(xonly); $('npub').textContent = `${npub.slice(0, 9)}…${npub.slice(-4)}`;
  $('name').textContent = key.name; $('brief').textContent = `${tb1p.slice(0, 10)}…${tb1p.slice(-6)}`;
  $('keys').replaceChildren(...keys.map((k) => new Option(k.name, k.name, false, k.name === key.name)));
  $('keys').hidden = keys.length < 2;
  hideKey(); drawQr(); form(); say(''); show(); draw();
}

// Add a key under a name nobody has: the keyring replaces a key that has the same name.
function addKey(text) {
  const keys = ring.list(), priv = ring.bytesToHex(ring.parsePrivateKey(text));
  let name = keys.find((k) => k.priv === priv)?.name;
  if (!name) {
    name = NETWORK.name;
    for (let n = 2; keys.some((k) => k.name === name); n++) name = `${NETWORK.name}-${n}`;
    ring.add(name, priv);
    if (ring.get(name)?.priv !== priv) throw new Error('this browser did not keep the key');
  }
  const asked = request; if (asked) history.replaceState(null, '', '#send'); // or Back would fill it in again
  choose(name); go(asked ? 'send' : 'wallet');
}

// The address, or a request when an amount is typed. The link opens this page with the Send form filled in.
const wanted = () => parseCoins($('want').value) || null;
const payLink = () => `${location.origin}${location.pathname}#${requestText(me.address, wanted())}`;
function drawQr() {
  const sats = wanted();
  $('wantnote').textContent = sats ? `The QR code and the link ask for ${coinsText(sats)}.` : $('want').value.trim() ? 'Type an amount like 0.5, with a dot.' : '';
  if (!globalThis.qrcode) return; // it is an extra: without it there is still the address
  const q = globalThis.qrcode(0, 'M'); if (sats) q.addData(requestText(me.address, sats)); else q.addData(me.address.toUpperCase(), 'Alphanumeric'); q.make();
  const n = q.getModuleCount(); let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) d += `M${x} ${y}h1v1h-1z`;
  $('qr').innerHTML = `<svg viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><path fill="#17211b" d="${d}"/></svg>`;
  $('qr').hidden = false;
}

function hideKey() { $('backup').hidden = $('shown').hidden = true; $('sure').hidden = false; $('secret').textContent = ''; $('show').textContent = 'Show'; }
const askKey = () => { hideKey(); $('backup').hidden = false; $('show').textContent = 'Hide'; };
const remind = () => { $('remind').hidden = settings().saved.includes(me.address); };

// ---- the wallet ----
function draw() {
  const chain = node?.chain;
  if (!me) return;
  remind();
  if (!chain || chain.height < 0) return;
  drawn = Date.now();
  const v = walletView(chain, me.address, me.script);
  if (!node.busy) { const was = waiting(), left = stillWaiting(chain, was); if (left.length < was.length) { keep(left); say(''); } }
  const mine = waiting().filter((p) => p.from === me.address), out = mine.reduce((s, p) => s + p.amount + p.fee, 0);
  // one is over when a block has it or spent its coins
  const due = node.busy ? [] : coming().filter((p) => p.to === me.address && p.inputs.every((i) => chain.utxo.has(i))), dueSum = due.reduce((s, p) => s + p.amount, 0);
  $('value').textContent = coinsText(v.value);
  $('detail').textContent = [node.busy ? `So far, up to block ${fmt(chain.height)}` : '', v.value > v.spendable ? `${coinsText(v.value - v.spendable)} in block rewards still waiting` : '',
    out ? `${coinsText(out)} on its way out` : '', dueSum ? `${coinsText(dueSum)} on its way in` : '', !node.busy && node.assumedTo != null ? `Signatures checked only after block ${fmt(node.assumedTo)}` : ''].filter(Boolean).join(' · ');
  $('needcoins').hidden = !!(node.busy || v.value || out || dueSum);
  $('review').disabled = $('all').disabled = node.busy;
  preview();
  const known = people(), next = JSON.stringify([known, me.address, mine, due.map((p) => p.txid), v.history, v.txs, node.busy]);
  if (next === listed) return drawPace(); // or an unfolded row would be rebuilt under the pointer
  listed = next;
  $('waiting').replaceChildren(...mine.map(waitingRow), ...due.map((p) => activity({ id: p.txid, cls: 'wait', what: knownAs('On its way in', 'from', p.from, known), when: 'Not in a block yet', sats: p.amount,
    more: [el('small', { textContent: 'Seen on Nostr, and its signatures are valid. The sender can still replace it until it is in a block.' })] })));
  $('rows').replaceChildren(...v.history.map((h) => activity({ id: h.txid, cls: h.delta > 0 ? 'in' : '', what: h.coinbase ? 'Block reward' : h.delta < 0 ? knownAs('Sent', 'to', h.others, known) : knownAs('Received', 'from', h.others, known), sats: h.delta,
    when: `${new Date(h.time * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', ...(new Date(h.time * 1000).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) })}${h.wait ? ` · spendable in ${h.wait} blocks` : ''}`, more: [el('small', { textContent: `In block ${fmt(h.height)}` }), lookUp(h.txid)] })));
  $('none').hidden = v.txs + mine.length + due.length > 0 && v.txs <= v.history.length;
  $('none').textContent = v.txs ? `The latest ${v.history.length} of ${fmt(v.txs)}.` : node.busy ? 'Nothing yet; still checking blocks.' : 'Nothing yet. Your address is under Receive.';
  drawPace();
}

// Links to other sites: they open apart from the wallet, and aren't told where the visitor comes from
const outside = (href, text) => el('a', { href, target: '_blank', rel: 'noopener noreferrer', textContent: text });
for (const a of document.querySelectorAll('.faucets')) a.href = NETWORK.faucets;
const lookUp = (txid) => el('small', {}, outside(NETWORK.explorer + txid, `See it on ${new URL(NETWORK.explorer).host}`), '. That site then knows that you looked.');

function activity({ id, cls, what, when, sats, more = [] }) {
  const icon = el('span', { className: 'ic' }); icon.innerHTML = `<svg class="i" viewBox="0 0 24 24"><use href="#i-${sats > 0 ? 'in' : 'out'}"/></svg>`;
  const row = el('details', { className: `tx ${cls}`, open: open.has(id) },
    el('summary', {}, icon, el('div', {}, el('b', { textContent: what }), el('small', { textContent: when })), el('strong', { textContent: `${sats > 0 ? '+' : '−'}${coinsText(Math.abs(sats))}` })),
    el('div', { className: 'more' }, ...more, el('div', { className: 'code', textContent: id })));
  row.ontoggle = () => { if (row.open) open.add(id); else open.delete(id); };
  return row;
}

// While something waits for a block: how long blocks take
function drawPace() {
  const chain = node?.chain, wait = chain?.height > 0 && !node.busy && $('waiting').children.length > 0;
  $('pace').hidden = !wait;
  if (wait) $('pace').textContent = paceText(pace(chain.headers), { behind: node.networkTip > chain.height, unsure: !node.networkTip || !navigator.onLine });
}
setInterval(drawPace, 30000);

function waitingRow(p) {
  const row = el('div', { className: 'row' }), button = (text, fn) => row.append(el('button', { className: 'small', textContent: text, onclick: (ev) => fn(ev.target) }));
  const again = (way) => async (b) => { b.disabled = true; say(await way(p)); b.disabled = false; };
  button('Send again', again(overNostr));
  button('Use my own node', again(overNode));
  button('Copy signed payment', async (b) => { try { await navigator.clipboard.writeText(p.hex); b.textContent = 'Copied'; } catch { row.after(el('div', { className: 'code', textContent: p.hex })); } });
  button('Forget', () => { keep(waiting().filter((x) => x.txid !== p.txid)); draw(); say('Forgotten here, and its coins can be used again. If it already went out, it can still be mined.'); });
  return activity({ id: p.txid, cls: 'wait', what: knownAs('Sending', 'to', [p.to]), when: !p.reply ? 'Waiting to be mined' : p.reply.ok ? 'A node has it; waiting to be mined' : `A node refused it: ${p.reply.why}`, sats: -(p.amount + p.fee),
    more: [el('small', { textContent: `${coinsText(p.amount)} to ${p.to}, fee ${coinsText(p.fee)}`, style: 'overflow-wrap:anywhere' }), ...(p.reply?.ok ? [lookUp(p.txid)] : []), row] });
}

// ---- payments on their way in ----
// The relays pass on everyone's payments and don't keep them. Which ones are ours is worked out here, so
// no relay learns an address. Each is checked once, and kept for a day in case the page is opened again.
const seen = new Set(); // every relay sends its own copy
let early = []; // heard while blocks are still being checked
function heard(event) {
  if (event?.kind === 33333) return node.announced(event); // a new block
  if (event?.kind === REPLY_KIND) return onReply(event);
  for (const hex of paymentsIn(node.k.params.magic, event)) {
    if (seen.has(hex) || ![...owned.keys()].some((script) => hex.includes(script))) continue;
    if (seen.size > 500) seen.clear();
    seen.add(hex);
    if (node.busy) early = [...early, hex].slice(-20); else judge(hex);
  }
}
function judge(hex) {
  for (const p of pay.incoming(node.chain, hex, owned)) {
    if (!p.known) tell(p.txid, p.amount, knownAs('on its way in', 'from', p.from));
    draw();
  }
}

let told = null; // the last block whose payments were looked at
const tell = (txid, sats, what) => notice(`+${coinsText(sats)} ${what}`, txid, settings().notices); // the same tag: mined replaces on its way
function noticeMined(chain) {
  if (told !== null && chain.height > told && document.hidden) for (const [script, address] of owned)
    for (const h of walletView(chain, address, script).history) if (h.height > told && h.delta > 0 && !h.coinbase) tell(h.txid, h.delta, knownAs('received', 'from', h.others));
  told = chain.height;
}

// ---- sending ----
// 'Sent' -> 'Sent to Dana', when it is about one address and that has a name
const knownAs = (what, link, addresses, list = people()) => { const p = addresses?.length === 1 && byAddress(list, addresses[0]); return p ? `${what} ${link} ${p.name}` : what; };
function drawPeople() {
  const list = people();
  $('people').replaceChildren(...list.map((p) => el('option', { value: p.name })));
  $('known').hidden = !list.length;
  $('list').replaceChildren(...list.map((p) => el('div', { className: 'set' }, el('div', {}, el('b', { textContent: p.name }), el('small', { textContent: p.as })),
    el('button', { className: 'small', textContent: 'Remove', ariaLabel: `Remove ${p.name}`, onclick: () => { savePeople(rename(people(), '', p.address)); } }))));
}
function savePeople(list) { store.keepPeople(list); drawPeople(); if (me) draw(); }
function form() { plan = null; $('pay').hidden = false; $('confirm').hidden = true; problem('senderr'); }
function empty() { $('to').value = $('amount').value = ''; $('rate').value = settings().rate; all = false; }

function planned() {
  if (node.busy) throw new Error('please wait until every block is checked');
  const typed = $('to').value.trim(), direct = nostrKey(typed) || api.addressToScript(typed, node.k.params), name = direct ? typed : byName(people(), typed)?.as ?? typed, key = nostrKey(name), to = key ? node.k.script.classify(`5120${key}`).address : /^TB1/.test(name) ? name.toLowerCase() : name; // first: it warns about a secret key
  const amount = all ? null : parseCoins($('amount').value);
  if (amount === null && !all) throw new Error('type an amount like 0.5, with a dot');
  const p = planPayment(node.chain, { ...me, to, amount, rate: Number($('rate').value), locked: new Set(waiting().flatMap((w) => w.inputs)) }, api.addressToScript);
  return key ? { ...p, as: name, name, npub: npubOf(key) } : { ...p, as: name };
}

// The fee and total while typing. What is wrong with the form is said only when it is asked for.
function preview() {
  let p = null; try { p = planned(); } catch {}
  if (p && all) $('amount').value = coinsText(p.amount);
  $('fee').textContent = p ? coinsText(p.fee) : '–'; $('total').textContent = p ? coinsText(p.amount + p.fee) : '–';
}

function review() {
  problem('senderr'); say('');
  try {
    plan = planned();
    const who = byAddress(people(), plan.to); $('call').value = $('call').defaultValue = who?.name ?? '';
    const rows = [['Pay', coinsText(plan.amount)], ...(who ? [['To', who.name]] : []), ...(plan.name ? [[who ? 'On Nostr' : 'To', el('span', { style: 'overflow-wrap:anywhere' }, plan.name)], ...(/npub1/i.test(plan.name) ? [] : [['As an npub', el('span', { style: 'overflow-wrap:anywhere' }, plan.npub)]]), ['Its address', fours(plan.to)]] : [[who ? 'Address' : 'To', fours(plan.to)]]), ['Fee', coinsText(plan.fee)], ['Leaves your wallet', coinsText(plan.amount + plan.fee)]];
    if (plan.change) rows.push(['Comes back as change', coinsText(plan.change)]);
    rows.push(['Coins used', fmt(plan.inputs.length)]);
    $('sum').replaceChildren(...rows.map((r) => el('tr', {}, ...r.map((x) => el('td', {}, x)))));
    $('named').hidden = !plan.name; $('pay').hidden = true; $('confirm').hidden = false; scrollTo(0, 0);
    // Send now appears where Review payment was: the second half of a double click must not send
    $('go').disabled = true; clearTimeout(pause); pause = setTimeout(() => { $('go').disabled = false; }, 800);
  } catch (e) { problem('senderr', e); }
}

async function send() {
  const now = plan, key = me.priv, way = settings().via === 'node' ? overNode : overNostr;
  let told;
  // only when it was changed here: another tab may have changed it since
  if ($('call').value !== $('call').defaultValue) try { savePeople(rename(people(), $('call').value, now.to, now.as)); } catch (e) { return problem('senderr', e); }
  $('go').disabled = $('back').disabled = true; problem('senderr'); $('go').textContent = 'Signing and checking…';
  try {
    const { txid, hex } = await signPayment(node.chain, now, key, (hash, priv) => schnorr.sign(hash, priv), () => new Promise((r) => setTimeout(r)));
    const before = waiting(), used = new Set(before.flatMap((p) => p.inputs));
    if (plan !== now) throw new Error('not sent: the key was changed meanwhile');
    if (now.inputs.some((i) => used.has(i.key))) throw new Error('another tab just used one of these coins; please start again');
    const p = { from: now.from.address, txid, hex, to: now.to, amount: now.amount, fee: now.fee, inputs: now.inputs.map((i) => i.key) };
    keep([...before, p]); // before it goes out, so its coins are never used twice
    $('go').textContent = 'Sending…';
    told = await way(p);
    form(); empty(); draw(); go('wallet'); say(told);
  } catch (e) { told = e.message; form(); go('send'); problem('senderr', e); }
  $('go').disabled = $('back').disabled = false; $('go').textContent = 'Send now';
  if (request) { go('send'); say(`The payment before this one: ${told.replaceAll('below', 'under Wallet')} The form is now filled in from the link you opened. Nothing more is sent until you review it.`); }
}

// The two ways out. -> what to tell the person
let noted = {}; // the payment that the note on the page is about: { txid, text, before }
async function overNostr(p) { noted = { txid: p.txid, ...await pay.overNostr(p) }; return noted.text; }
async function overNode(p) { const text = await pay.toOwnNode(p); draw(); return text; }
async function onReply(event) {
  const txid = await pay.answered(event);
  if (!txid) return;
  draw();
  const reply = waiting().find((p) => p.txid === txid)?.reply;
  if (reply && reply.at !== noted.before && noted.txid === txid && $('sendnote').textContent === noted.text) say(noted.text = pay.replied(reply));
}

// ---- settings ----
function drawSettings() {
  const s = settings(), own = s.via === 'node';
  $('notices').checked = s.notices && canNotify() && Notification.permission === 'granted';
  $('fast').checked = !s.full; $('via').value = s.via; $('usual').value = s.rate;
  $('viahelp').textContent = own ? 'The one on this computer. The browser may ask to allow that' : 'No node of your own needed. Relays see the payment and your internet address';
  $('route').textContent = `Signed and checked in this tab, then ${own ? 'handed to the node on this computer' : 'passed on through Nostr relays'}.`;
}
$('recheck').onclick = async () => { await node.forget().catch(() => {}); location.reload(); };
$('fast').onchange = () => set({ full: !$('fast').checked });
$('notices').onchange = async () => {
  const on = $('notices').checked; problem('noterr');
  if (on && (!canNotify() || await Notification.requestPermission() !== 'granted')) problem('noterr', new Error(canNotify() ? 'the browser does not allow notices from this page' : 'this browser can’t show notices from a page'));
  set({ notices: on && $('noterr').hidden }); drawSettings();
};
$('via').onchange = () => { set({ via: $('via').value }); drawSettings(); };
$('usual').onchange = () => {
  const rate = Number($('usual').value), ok = rate >= 1 && rate <= MAX_RATE;
  problem('seterr', ok ? null : new Error(`the fee rate must be from 1 to ${MAX_RATE} sat/vB`));
  if (ok) { set({ rate }); $('rate').value = rate; preview(); }
};

$('pay').onsubmit = (ev) => { ev.preventDefault(); review(); };
$('pay').oninput = (ev) => { if (ev.target === $('amount')) all = false; const r = ev.target === $('to') && parseRequest($('to').value); if (r) { fill(r); say(''); } problem('senderr'); preview(); };
$('all').onclick = () => { all = true; problem('senderr'); try { planned(); } catch (e) { all = false; problem('senderr', e); } preview(); };
$('back').onclick = form;
$('go').onclick = send;
$('make').onclick = () => { try { addKey(ring.bytesToHex(crypto.getRandomValues(new Uint8Array(32)))); } catch (e) { problem('err', e); } };
$('bring').onclick = () => { $('import').hidden = false; $('key').focus(); };
$('import').onsubmit = (ev) => { ev.preventDefault(); try { addKey($('key').value); $('key').value = ''; $('import').hidden = true; } catch (e) { problem('err', e); } };
$('another').onclick = () => go('add');
$('keys').onchange = () => choose($('keys').value);
const copy = (id, label, text, no) => { $(id).onclick = async () => {
  try { await navigator.clipboard.writeText(text()); $(id).textContent = 'Copied'; } catch { $(id).textContent = no; if (id !== 'copy' && id !== 'copylink') $('npub').textContent = text(); } // then it can be selected
  setTimeout(() => { $(id).textContent = label; }, 1500);
}; };
copy('copy', 'Copy address', () => me.address, 'Select it and copy'); copy('copynpub', 'Copy npub', () => npubOf(me.script.slice(4)), 'Not allowed'); copy('copydid', 'Copy DID', () => didOf(me.script.slice(4)), 'Not allowed'); copy('copylink', 'Copy payment link', payLink, 'The browser did not allow it');
$('want').oninput = drawQr;
$('show').onclick = () => { if ($('backup').hidden) askKey(); else hideKey(); };
$('backnow').onclick = () => { go('settings'); askKey(); };
$('reveal').onclick = () => { $('sure').hidden = true; $('secret').textContent = me.priv; $('shown').hidden = false; };
$('saved').onclick = () => { set({ saved: [...new Set([...settings().saved, me.address])] }); hideKey(); remind(); };

function status(short, text, cls = '') { $('short').textContent = short; $('state').textContent = text; $('dot').className = `dot ${cls}`; }
function onUpdate(n) {
  const height = n.chain?.height ?? -1, top = n.target;
  if (height < 0) return;
  listening ??= NETWORK.relays.map((url) => listen(url, heard, { also: [tipFilter(NETWORK), ...(NETWORK.replyKey ? [{ kinds: [REPLY_KIND], authors: [NETWORK.replyKey], since: Math.floor(Date.now() / 1000) - 300 }] : [])] }));
  if (!n.busy) { const list = early; early = []; list.forEach(judge); noticeMined(n.chain); }
  if (n.progress != null) $('bar').style.width = `${n.progress * 100}%`;
  $('track').style.visibility = n.busy ? '' : 'hidden';
  const assumed = n.busy || n.assumedTo == null ? '' : `, signatures only after ${fmt(n.assumedTo)}`;
  if (n.opening) status(n.progress != null ? `Opening ${Math.floor(n.progress * 100)}%` : 'Opening…', `Putting back blocks this browser has checked: ${fmt(height)}${top ? ` of ${fmt(top)}` : ''}.`);
  else if (n.busy) status(n.progress != null ? `Checking ${Math.floor(n.progress * 100)}%` : 'Checking…', `Checking blocks${n.skipping ? ' without signatures' : ''}: ${fmt(height)}${top ? ` of ${fmt(top)}` : ''}.`);
  else status(`Block ${fmt(height)}`, `Every block checked, up to ${fmt(height)}${assumed}.`, 'ok');
  if (!n.busy || Date.now() - drawn > 2000) draw();
}

drawSettings(); drawPeople(); empty();
try {
  // this code handles the key: pinned to a commit (it loads the noble library from esm.sh by version)
  ring = await import('https://cdn.jsdelivr.net/gh/melvincarvalho/keyring@4723d2a001d9fe3328995b75514aed3e8752cd3f/keyring.js');
  choose(store.chosen());
  ({ schnorr } = await import('https://esm.sh/@noble/curves@1.4.0/secp256k1')); // the one the keyring uses
  api = await import('./browser.js');
  // fast loading: wallet.html?assumevalid=<block hash>, or the setting (see BrowserNode); the page says so when it is used
  const assumeValid = new URLSearchParams(location.search).get('assumevalid')?.toLowerCase() ?? (settings().full ? null : NETWORK.assumeValid);
  node = new api.BrowserNode({ network: NETWORK, onUpdate, assumeValid, quick: true, log: (s) => console.log(s) });
  pay = payments({ store, network: NETWORK, magic: () => node.k.params.magic, schnorr, verify: api.verifyNostrEvent });
  $('recheck').disabled = false;
  await node.start();
} catch (e) { status('Stopped', `Stopped: ${e.message}`, 'bad'); say(`Stopped: ${e.message}`); }
