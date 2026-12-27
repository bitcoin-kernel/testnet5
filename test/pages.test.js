// The pages, clicked through in a headless browser on a small test chain (see helpers/page.js). Skipped where there is
// no Chrome or Chromium; CHROME=/path/to/chrome picks one. The keyring and the signing code come from the internet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressToScript } from '@bitcoin-desktop/schema/codec/script.js';
import { k, genesis, miner } from './helpers/regtest.js';
import { sign, pubkeyOf } from './helpers/sign.js';
import { CHROME, asNode, browser, site, sleep, tipEvent } from './helpers/page.js';
import { Chain } from '../src/chain.js';
import { Net } from '../src/net.js';
import { NETWORK } from '../src/network.js';
import { serveApi } from '../src/api.js';
import { planPayment, signPayment } from '../src/send.js';
import { hashOf, paymentsIn, replyEvent } from '../src/nostr-tx.js';

const RELAYS = NETWORK.relays.length, MAGIC = '46495645', COIN = 1e8, TO = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
const AWAY = '51'.repeat(30); // nobody's; long, as BIP54 allows no transaction of 64 bytes
const friend = { priv: '09'.repeat(32), script: `5120${pubkeyOf('09'.repeat(32))}` };
const toScript = (address) => addressToScript(address, { bech32Hrp: 'tb' });

// a chain, a node on it with its real API, the files made from it, and a browser with relays that announce it
async function setup(network) {
  const chain = new Chain(k); chain.setGenesis(genesis);
  const add = (n, o = {}) => { for (let i = 0; i < n; i++) chain.connect(miner.mine({ prevHash: chain.tip, height: chain.height + 1, bits: 0x207fffff, time: chain.headers.at(-1).time + 600, scriptPubKey: AWAY, ...o }).block); };
  add(1, { scriptPubKey: friend.script }); add(100);
  const net = new Net(k, chain, { peers: [], log: () => {} }); net.peers.set('peer', { host: 'peer', peerVersion: { startHeight: 101, userAgent: '/peer/' }, send() {}, close() {} });
  const api = serveApi({ k, chain, net, port: 0, log: () => {} }); await new Promise((r) => (api.listening ? r() : api.once('listening', r)));
  const nodeUrl = `http://127.0.0.1:${api.address().port}`, files = await site(chain, { nodeUrl, network }), relay = { take: true, tip: tipEvent(chain, network?.short) };
  const page = await browser(relay).catch((e) => { api.close(); files.close(); throw e; });
  // new blocks, announced on Nostr; with everything in the node's mempool
  const mine = async (n = 1, o = {}) => {
    const transactions = [...net.mempool.values()], fees = transactions.reduce((s, t) => s + t.inputs.reduce((v, i) => v + chain.utxo.get(`${i.prevout.txid}:${i.prevout.vout}`).output.value, 0) - t.outputs.reduce((v, x) => v + x.value, 0), 0);
    add(1, { ...o, transactions, fees }); add(n - 1, o); net.recheck();
    relay.tip = tipEvent(chain, network?.short); await page.cast(relay.tip);
  };
  const close = async () => { await page.close(); files.close(); api.closeAllConnections(); api.close(); };
  return { chain, net, add, mine, relay, page, nodeUrl, origin: files.origin, seal: files.seal, close };
}
// one step after another on the same page: after a failed one the rest mean nothing
const steps = (t, page) => {
  let failed = false;
  return (name, fn) => t.test(name, { skip: failed && 'an earlier step failed' }, async () => { failed = true; await fn(); assert.deepEqual(page.errors, []); failed = false; });
};
const type = (id, value) => `$('${id}').value = '${value}'; $('${id}').dispatchEvent(new Event('input', { bubbles: true }));`;

test('wallet.html', { skip: !CHROME && 'no Chrome or Chromium here' }, async (t) => {
  const s = await setup(), { page, chain, net, mine, relay } = s, { run, until } = page;
  const note = () => run("$('sendnote').textContent"), shown = (id) => `!$('${id}').hidden`, rows = (id) => `[...$('${id}').children].map((r) => r.querySelector('summary').innerText)`;
  const fill = (to, amount) => run(`location.hash = 'send'; ${type('to', to)} ${type('amount', amount)} $('review').click()`);
  const pay = async (amount) => { await fill(TO, amount); await until("!$('go').disabled"); await run("$('go').click(); $('go').click()"); await until("$('go').textContent === 'Send now' && location.hash === '#wallet'"); };
  const press = (text) => run(`[...$('waiting').querySelectorAll('button')].find((b) => b.textContent === '${text}').click()`);
  const step = steps(t, page);
  try {
    await step('a file that does not load: the page says that it stopped', async () => {
      await page.call('Network.enable'); await page.call('Network.setBlockedURLs', { urls: ['*/src/people.js*'] });
      await page.go(`${s.origin}/wallet.html`); await until("/^Stopped: /.test($('sendnote').textContent) && !$('sendnote').hidden");
      await page.call('Network.setBlockedURLs', { urls: [] }); await page.call('Network.disable');
    });
    await page.go(`${s.origin}/wallet.html`);

    await step('a new key; a bad one is refused', async () => {
      await until("!document.querySelector('[data-tab=add]').hidden && $('make').onclick");
      await run("$('bring').click(); $('key').value = 'zz'; $('import').querySelector('button').click()");
      assert.ok(await run("$('err').textContent"));
      await run("$('make').click()");
      await until("location.hash === '#wallet'");
      assert.match(await run("$('address').textContent"), /^tb1p[0-9a-z]{58}$/);
      assert.ok(await run(shown('remind')));
    });

    await step('coins show once a block has them, as soon as it is announced', async () => {
      await until("!$('review').disabled");
      assert.ok(await run(shown('needcoins')));
      assert.deepEqual(await run("[...document.querySelectorAll('.faucets')].map((a) => a.href)"), [NETWORK.faucets, NETWORK.faucets]);
      await mine(3, { scriptPubKey: toScript(await run("$('address').textContent")) }); await mine(100);
      await until("$('value').textContent === '150' && $('detail').textContent === ''");
      assert.equal(await run("$('rows').children.length"), 3); assert.ok(!await run(shown('needcoins')));
      const [txid, href, rel] = await run("[$('rows').querySelector('.code').textContent, $('rows').querySelector('a').href, $('rows').querySelector('a').rel]"); assert.equal(href, NETWORK.explorer + txid); assert.match(rel, /noreferrer/);
    });

    await step('mistakes in the form are named, and nothing goes out', async () => {
      for (const [to, amount, why] of [['nonsense', '1', /not a testnet address/], [TO, 'abc', /type an amount/], [TO, '1,5', /with a dot/], [TO, '999', /the most one payment can send/]]) {
        await fill(to, amount); assert.match(await run("$('senderr').textContent"), why);
      }
      assert.equal(page.sent.length, 0);
    });

    let hex;
    await step('a payment through Nostr: sent once, taken by a node, mined', async () => {
      await pay('1.25');
      assert.equal(page.sent.length, RELAYS); // one copy for each relay
      assert.match(await note(), new RegExp(`Handed to ${RELAYS} of ${RELAYS}`));
      assert.match(await run("$('pace').hidden ? '' : $('pace').textContent"), /^Last block: \d+ days ago\. Lately one comes every 10 minutes on average\. This one takes long/); // the test chain is from 2011
      [hex] = paymentsIn(MAGIC, page.sent[0]);
      const old = await run(rows('waiting'));
      const reply = async (ok, why, sig = asNode) => page.cast(sig(replyEvent(MAGIC, await hashOf(hex), ok, why, '')));
      await reply(false, 'forged', (e) => ({ ...asNode(e), content: 'changed' })); await sleep(200);
      assert.deepEqual(await run(rows('waiting')), old);
      net.broadcast(k.codec.decode('Transaction', hex)); // the node checks it
      await reply(true, '');
      await until("/A testnet5 node has it/.test($('sendnote').textContent)");
      await mine();
      await until("$('waiting').children.length === 0 && $('pace').hidden");
      const fee = 150 - 1.25 - await run("Number($('value').textContent)");
      assert.ok(fee > 0 && fee < 0.0001, `fee ${fee}`);
      assert.match((await run(rows('rows')))[0], /Sent/);
    });

    await step('a refusal is shown, and a later yes replaces it', async () => {
      page.sent.length = 0; await pay('0.5'); [hex] = paymentsIn(MAGIC, page.sent[0]);
      await page.cast(asNode(replyEvent(MAGIC, await hashOf(hex), false, 'a reason', '')));
      await until("/refused it: a reason/.test($('sendnote').textContent) && /refused/.test($('waiting').textContent)");
      await press('Use my own node');
      await until("/Your node has it/.test($('sendnote').textContent) && !/refused/.test($('waiting').textContent)");
      assert.equal(net.mempool.size, 1);
    });

    await step('a waiting payment and its key are kept over a reload', async () => {
      const address = await run("$('address').textContent");
      await page.reload(); await until("$('waiting').children.length === 1 && !$('review').disabled");
      assert.equal(await run("$('address').textContent"), address);
      await mine(); await until("$('waiting').children.length === 0");
    });

    await step('a waiting payment can be sent again when nothing new can be downloaded', async () => {
      await pay('0.5'); page.sent.length = 0;
      await page.call('Network.enable'); await page.call('Network.setBlockedURLs', { urls: ['*/epochs/*', '*/current/*'] });
      await page.reload(); await until("/^Stopped: /.test($('sendnote').textContent)");
      await run("dispatchEvent(new StorageEvent('storage'))"); await until("$('waiting').children.length === 1");
      await press('Send again'); await until(`/Handed to ${RELAYS} of ${RELAYS}/.test($('sendnote').textContent)`); assert.equal(page.sent.length, RELAYS);
      await page.call('Network.setBlockedURLs', { urls: [] }); await page.call('Network.disable');
      await page.reload(); await until("$('waiting').children.length === 1 && !$('review').disabled"); await press('Forget');
    });

    await step('no relay takes it: said, kept, and its coins are free again when forgotten', async () => {
      relay.take = false; await pay('0.5'); relay.take = true;
      assert.match(await note(), /No Nostr relay/); assert.equal(await run("$('waiting').children.length"), 1);
      await press('Forget'); assert.equal(await run("$('waiting').children.length"), 0);
    });

    await step('a payment to us shows as on its way, and counts when it is mined', async () => {
      const before = await run("Number($('value').textContent)"), me = await run("$('address').textContent");
      const p = await signPayment(chain, planPayment(chain, { ...friend, address: k.script.classify(friend.script).address, to: me, amount: 2 * COIN, rate: 2 }, toScript), friend.priv, sign);
      const event = asNode({ kind: 28333, tags: [['magic', MAGIC], ['transactions', p.hex]] });
      const at = p.hex.length - 20, broken = p.hex.slice(0, at) + (p.hex[at] === '0' ? '1' : '0') + p.hex.slice(at + 1); // one digit of its signature
      await page.cast({ ...event, tags: [['magic', MAGIC], ['transactions', broken]] }); await sleep(300);
      assert.equal(await run("$('waiting').children.length"), 0);
      await page.cast(event); await until("/2 on its way in/.test($('detail').textContent)");
      assert.equal(await run("Number($('value').textContent)"), before);
      net.broadcast(k.codec.decode('Transaction', p.hex)); await mine();
      await until(`Number($('value').textContent) === ${before + 2} && $('waiting').children.length === 0`);
    });

    await step('a payment link fills in the form and sends nothing', async () => {
      page.sent.length = 0; await run(`location.hash = 'bitcoin:${TO}?amount=0.3'`);
      await until(`$('to').value === '${TO}' && $('amount').value === '0.3' && location.hash === '#send'`);
      assert.match(await note(), /payment link/); assert.equal(page.sent.length, 0);
    });

    await step('the key is shown only on request, and hidden again', async () => {
      await run("location.hash = 'settings'"); await until("!document.querySelector('[data-tab=settings]').hidden");
      await run("$('show').click()"); assert.equal(await run("$('secret').textContent"), '');
      await run("$('reveal').click()"); assert.ok(await run("$('secret').textContent.length") > 50);
      await run("location.hash = 'wallet'"); await until("$('secret').textContent === ''");
    });

    await step('every tab fits a phone', async () => {
      await page.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 1, mobile: true });
      for (const tab of ['wallet', 'send', 'receive', 'settings']) { await run(`location.hash = '${tab}'`); await sleep(50); assert.ok(await run('document.documentElement.scrollWidth <= innerWidth'), tab); }
    });
  } finally { await s.close(); }
});

test('index.html and dashboard.html', { skip: !CHROME && 'no Chrome or Chromium here' }, async (t) => {
  const s = await setup(), { page, chain, mine } = s, { run, until } = page;
  const step = steps(t, page), at = () => until(`/^validated to ${chain.height}; level with the signed tip/.test($('state').textContent)`);
  try {
    await step('an announcement that comes while the page is still starting does not start a second load', async () => {
      const slow = await page.call('Page.addScriptToEvaluateOnNewDocument', { source: `const open = indexedDB.open.bind(indexedDB); indexedDB.open = (...a) => { const mine = {}; setTimeout(() => { const r = open(...a); for (const n of ['onupgradeneeded', 'onsuccess', 'onerror']) r[n] = () => { mine.result = r.result; mine[n]?.(); }; }, 1000); return mine; };` });
      await page.go(`${s.origin}/index.html`); await at();
      assert.match(await run("$('log').textContent"), /synced: /); // level with the tip only once the load itself is done
      await page.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: slow.identifier });
    });
    await step('checks every block, and takes a new one when it is announced', async () => {
      await page.go(`${s.origin}/index.html`); await at();
      assert.equal(await run("$('tip').textContent"), chain.tip); assert.equal(await run("Number($('coins').textContent)"), chain.utxo.size);
      await mine(); await at(); assert.equal(await run("$('tip').textContent"), chain.tip);
    });
    await step('puts checked blocks back on the next visit, and checks them again on request', async () => {
      await page.reload(); await at(); assert.equal(await run("$('from').textContent"), `${chain.height + 1} / 0`); assert.equal(await run("$('time').textContent"), '0.0 s');
      await run("globalThis.before = true; $('recheck').click()"); await until('!globalThis.before'); await at(); assert.equal(await run("$('from').textContent"), `${chain.height + 1} / 0`);
    });
    await step('reads the list again when the newest blocks start after a sealed file it does not know', async () => {
      s.add(6); s.seal(chain.height - 3); s.relay.tip = tipEvent(chain); // all of it unseen by the open page
      await page.cast(s.relay.tip); await at(); assert.equal(await run("$('tip').textContent"), chain.tip);
    });
    await step('changes to a branch with more work', async () => {
      const other = new Chain(k); chain.blocks.slice(0, -2).forEach((b, i) => (i ? other.connect(b) : other.setGenesis(b)));
      for (let i = 0; i < 4; i++) other.connect(miner.mine({ prevHash: other.tip, height: other.height + 1, bits: 0x207fffff, time: other.headers.at(-1).time + 600, scriptPubKey: AWAY + '52' }).block);
      assert.ok(chain.reorg(chain.height - 2, other.blocks.slice(chain.height - 1)).switched);
      s.relay.tip = tipEvent(chain); await page.cast(s.relay.tip); await at(); assert.equal(await run("$('tip').textContent"), other.tip);
    });
    await step('the dashboard shows the node', async () => {
      await page.go(`${s.origin}/dashboard.html?api=${s.nodeUrl}`);
      await until(`$('stats').textContent.includes('${chain.height}') && $('blocks').children.length > 5`);
    });
  } finally { await s.close(); }
});

// The same code on a network it has no other file for: only what network.js says is different
test('index.html on regtest', { skip: !CHROME && 'no Chrome or Chromium here' }, async (t) => {
  const s = await setup({ id: 'btc:regtest', name: 'regtest', short: 'rbtc', overlays: [] }), { page, chain, mine, relay } = s, { run, until } = page;
  const step = steps(t, page), at = () => until(`/^validated to ${chain.height}; level with the signed tip/.test($('state').textContent)`);
  try {
    await step('checks its blocks, takes new ones, and keeps them under its own name', async () => {
      await page.go(`${s.origin}/index.html`); await at(); await mine(); await at();
      assert.equal(await run("$('tip').textContent"), chain.tip); assert.equal(await run("Number($('coins').textContent)"), chain.utxo.size);
      await page.reload(); await at(); assert.equal(await run("$('from').textContent"), `${chain.height + 1} / 0`);
      assert.deepEqual(await run('indexedDB.databases().then((all) => all.map((d) => d.name))'), ['regtest-node']);
    });
    await step("another network's announcement doesn't count", async () => {
      const height = chain.height; s.add(1); await page.cast(tipEvent(chain)); await sleep(500);
      assert.match(await run("$('state').textContent"), new RegExp(`^validated to ${height};`));
      relay.tip = tipEvent(chain, 'rbtc'); await page.cast(relay.tip); await at();
    });
  } finally { await s.close(); }
});
