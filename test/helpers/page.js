// The pages in a real browser, on a small test chain: `site` serves the repo's own files, with only the addresses,
// the network's parameters and two keys changed; `browser` starts a headless Chrome, with stand-in Nostr relays.
// The engine comes from node_modules. The keyring, the signing code and the QR code still come from their CDNs.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NETWORK } from '../../src/network.js';
import { headersEvent } from '../../src/nip333.js';
import { joinBlocks } from '../../src/epoch-file.js';
import { signEvent, pubkeyOf } from './sign.js';

const ROOT = new URL('../../', import.meta.url), MAGIC = '46495645', KEY = '05'.repeat(32); // KEY signs tips and replies
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
export const CHROME = process.env.CHROME ?? (process.env.PATH ?? '').split(':').flatMap((d) => ['google-chrome', 'chromium', 'chromium-browser', 'brave-browser'].map((n) => `${d}/${n}`)).find(existsSync);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const asNode = (event) => signEvent(event, KEY);

// chain: what the files hold, always up to its tip. nodeUrl: what the wallet takes for the node on this computer
// network: what differs from src/network.js; for testnet5 its rules are made easy
// -> also seal(to): one more sealed file, and current.bin starts after it
export async function site(chain, { nodeUrl, network = {}, sealed = 50 }) {
  const raw = (from, to) => chain.blocks.slice(from, to + 1).map((b) => Buffer.from(chain.k.codec.encode('Block', b)));
  const files = []; // the sealed ones
  const seal = (to) => { const from = (files.at(-1)?.to ?? -1) + 1, body = joinBlocks(raw(from, to), network.id ? chain.k.params.magic : MAGIC); files.push({ epoch: files.length, file: `epoch-${files.length}.dat`, from, to, lastHash: chain.hashes[to], body }); sealed = to; };
  seal(sealed);
  const current = () => Buffer.concat(raw(sealed + 1, chain.height).flatMap((b) => { const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return [n, b]; }));
  let origin;
  const change = (path, ...changes) => () => changes.reduce((text, [from, to]) => { if (!text.match(from)) throw new Error(`${path} has no ${from}`); return text.replace(from, to); }, read(path));
  const special = {
    '/src/network.js': () => `export const NETWORK = ${JSON.stringify({ ...NETWORK, node: nodeUrl, files: `${origin}/current/`, tipKey: pubkeyOf(KEY), replyKey: pubkeyOf(KEY), ...network })};`,
    '/src/browser.js': change('src/browser.js', [/https:\/\/cdn\.jsdelivr\.net\/gh\/bitcoin-desktop\/schema@[0-9a-f]{40}/, () => `${origin}/engine`]),
    '/engine/schema/overlays/testnet5.jsonld': () => { // easy blocks, and the BIP54 rules off: they have their own tests
      const o = JSON.parse(read('node_modules/@bitcoin-desktop/schema/schema/overlays/testnet5.jsonld')), i = o['@graph'].findIndex((n) => n['@id'] === 'btc:testnet5');
      o['@graph'][i] = { ...chain.k.params, '@id': 'btc:testnet5', '@type': 'btc:NetworkParams', magic: MAGIC, bech32Hrp: 'tb', bip54Height: 1e9 };
      return JSON.stringify(o);
    },
    '/epochs/index.json': () => JSON.stringify({ epochs: files.map(({ body, ...e }) => ({ ...e, bytes: body.length, sha256: sha256(body) })) }),
    '/epochs/epoch-0.dat': () => files[0].body,
    '/epochs/epoch-1.dat': () => files[1].body,
    '/current/current.json': () => { const b = current(); return JSON.stringify({ file: 'current.bin', from: sealed + 1, to: chain.height, lastHash: chain.tip, bytes: b.length, sha256: sha256(b) }); },
    '/current/current.bin': current,
  };
  const types = { html: 'text/html', js: 'text/javascript', json: 'application/json', jsonld: 'application/json', svg: 'image/svg+xml', png: 'image/png' };
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x'), type = types[pathname.split('.').pop()] ?? 'application/octet-stream';
    try {
      const body = Buffer.from(special[pathname]?.() ?? readFileSync(new URL('.' + pathname.replace(/^\/engine\//, '/node_modules/@bitcoin-desktop/schema/'), ROOT)));
      const part = pathname === '/current/current.bin' && /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      res.writeHead(part ? 206 : 200, { 'content-type': type, 'cache-control': 'no-store' }).end(part ? body.subarray(+part[1], +part[2] + 1) : body);
    } catch (e) { res.writeHead(e.code === 'ENOENT' ? 404 : 500).end(e.message); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, seal, close: () => { server.closeAllConnections(); server.close(); } };
}

// The announcement of a chain's tip, as tools/publish-nip333.js makes it
export const tipEvent = (chain, short = NETWORK.short) => asNode(headersEvent({ short }, chain.headers.slice(-12).map((h) => chain.k.codec.encodeHex('BlockHeader', h)), chain.height));

// In the page: a WebSocket whose other end is the test
const STAND_IN = `{ const open = new Map(); let n = 0;
  globalThis.WebSocket = class { constructor(url) { this.n = ++n; open.set(this.n, this); setTimeout(() => this.onopen?.()); } send(text) { toRelay(JSON.stringify([this.n, text])); } close() { open.delete(this.n); } };
  globalThis.fromRelay = (n, message) => open.get(n)?.onmessage?.({ data: JSON.stringify(message) }); }`;

// does an event match one of the filters, as a relay would judge it
const asked = (filters, e) => filters.some((f) => (!f.kinds || f.kinds.includes(e.kind)) && (!f.authors || f.authors.includes(e.pubkey))
  && Object.entries(f).every(([name, values]) => name[0] !== '#' || e.tags.some(([t, v]) => t === name[1] && values.includes(v))));

// relay: { tip: the event to answer with, take: whether it takes payments }; the events taken are in `sent`
export async function browser(relay) {
  const data = fileURLToPath(new URL('data/', ROOT)); mkdirSync(data, { recursive: true }); // not in the temporary folder: a snap's Chrome has its own
  const profile = mkdtempSync(`${data}pages-`), errors = [], sent = [], subs = new Map(); // connection -> the filters of its subscription
  const child = spawn(CHROME, ['--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--disable-gpu', '--window-size=760,900',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE cdn.jsdelivr.net, EXCLUDE esm.sh', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const gone = new Promise((r) => child.on('exit', r));
  let quit = () => child.kill();
  const close = async () => { quit(); await Promise.race([gone, sleep(5000)]); child.kill(); await gone; rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); };
  try {
    const url = await new Promise((resolve, reject) => { let text = ''; child.stderr.on('data', (d) => { text += d; const m = /listening on (ws:\S+)/.exec(text); if (m) resolve(m[1]); }); child.on('error', reject); child.on('exit', () => reject(new Error(`the browser stopped: ${text.slice(0, 300)}`))); });
    const ws = new WebSocket(url), calls = new Map(); let id = 0, session;
    await new Promise((r) => { ws.onopen = r; });
    const call = (method, params = {}) => new Promise((resolve, reject) => { calls.set(++id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params, sessionId: session })); });
    quit = () => { session = undefined; call('Browser.close').catch(() => {}); };
    const say = (n, message) => call('Runtime.evaluate', { expression: `fromRelay(${n}, ${JSON.stringify(message)})` }).catch(() => {});
    const cast = (event) => Promise.all([...subs].filter(([, filters]) => asked(filters, event)).map(([n]) => say(n, ['EVENT', 'pay', event])));
    const heard = ([n, text]) => {
      const [what, x, ...filters] = JSON.parse(text);
      if (what === 'REQ') { if (x === 'pay') subs.set(n, filters); if (relay.tip && asked(filters, relay.tip)) say(n, ['EVENT', x, relay.tip]); say(n, ['EOSE', x]); }
      if (what === 'EVENT') { if (relay.take) { sent.push(x); cast(x); } say(n, ['OK', x.id, relay.take, '']); }
    };
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(data), c = calls.get(m.id);
      if (c) { calls.delete(m.id); if (m.error) c.reject(new Error(m.error.message)); else c.resolve(m.result); }
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
      if (m.method === 'Runtime.bindingCalled') heard(JSON.parse(m.params.payload));
    };
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    ({ sessionId: session } = await call('Target.attachToTarget', { targetId, flatten: true }));
    await call('Runtime.enable'); await call('Page.enable');
    await call('Runtime.addBinding', { name: 'toRelay' });
    await call('Page.addScriptToEvaluateOnNewDocument', { source: STAND_IN });
    // runs in the page, where $ finds an element by its id; -> what it gives
    const run = async (code) => {
      const r = await call('Runtime.evaluate', { expression: `{ const $ = (id) => document.getElementById(id); ${code} }`, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(`${code}: ${r.exceptionDetails.exception?.description}`);
      return r.result.value;
    };
    const until = async (code, seconds = 20) => {
      for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(50)) if (await run(code).catch(() => false)) return;
      throw new Error(`never happened: ${code}\nthe page says: ${(await run('document.body.innerText')).slice(0, 1500)}\n${errors.join('\n')}`);
    };
    const go = async (to) => { subs.clear(); await call('Page.navigate', { url: to }); await until("document.readyState === 'complete'"); };
    const reload = async () => { await run('globalThis.before = true'); subs.clear(); await call('Page.reload'); await until("!globalThis.before && document.readyState === 'complete'"); };
    return { call, run, until, go, reload, cast, sent, errors, close };
  } catch (e) { await close(); throw e; }
}
