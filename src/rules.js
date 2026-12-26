// What a block was checked by: a fingerprint of every file that decides whether a block is valid, and the network.
// It changes by itself when the engine or a rule here does, and then the node checks its stored blocks in full again.
// (The browser version has its own, RULES in browser.js.) It covers these files, not Node.js itself.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ENGINE = fileURLToPath(new URL('../', import.meta.resolve('@bitcoin-desktop/schema/codec/kernel.js')));
const HERE = fileURLToPath(new URL('./', import.meta.url));

export const ruleFiles = () => [
  ...['codec', 'schema'].flatMap((dir) => readdirSync(ENGINE + dir, { recursive: true }).filter((f) => /\.js(onld)?$/.test(f)).sort().map((f) => `${ENGINE}${dir}/${f}`)),
  ...['bip54.js', 'chain.js', 'kernel.js', 'overlays.js', 'store.js', ...readdirSync(HERE).filter((f) => f.endsWith('.jsonld')).sort()].map((f) => HERE + f)];

export function rulesOf(network, files = ruleFiles()) {
  const all = createHash('sha256').update(JSON.stringify([network.id, network.overlays ?? []]));
  for (const f of files) all.update(createHash('sha256').update(readFileSync(f)).digest());
  return all.digest('hex');
}
