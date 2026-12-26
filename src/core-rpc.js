// Asks a local Bitcoin Core node over RPC: --rpc <address> and --cookie <path> on the command line, else the
// defaults below. The cookie is read each time, as it changes when Core restarts.
import { readFile } from 'node:fs/promises';

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const RPC = arg('--rpc', 'http://127.0.0.1:18352');
const COOKIE = arg('--cookie', `${process.env.HOME}/testnet5-rehearsal/data/testnet5/.cookie`);

// [[method, params], …] -> their results, in the same order; the first error is thrown
export async function rpcBatch(calls) {
  const auth = 'Basic ' + Buffer.from((await readFile(COOKIE, 'utf8')).trim()).toString('base64');
  const r = await fetch(RPC, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify(calls.map(([method, params], id) => ({ jsonrpc: '1.0', id, method, params }))) });
  return (await r.json()).sort((a, b) => a.id - b.id).map((x) => { if (x.error) throw new Error(x.error.message); return x.result; });
}
