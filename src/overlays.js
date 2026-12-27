// What is added to the engine, one overlay each: a network, which is only data, or a set of rules, which is
// data and the code that checks it. Testnet5 comes with the engine's schema, the BIP54 rules are here. A network
// names the ones it uses (`overlays` in network.js); none knows of another.
import { bip54 } from './bip54.js';

const ALL = {
  testnet5: { shared: 'schema/overlays/testnet5.jsonld' },
  bip54: { file: import.meta.resolve('./bip54.jsonld'), rules: bip54 },
};

// -> the overlays for createKernel. readJson(url): fetches in a browser, reads a file in Node; fromEngine(path): the
// same, for a file that comes with the engine (`shared`)
export const overlaysOf = (names = [], readJson, fromEngine) => Promise.all(names.map(async (name) => {
  if (!Object.hasOwn(ALL, name)) throw new Error(`no overlay called ${name}`);
  const { file, shared, rules = (graph) => ({ graph }) } = ALL[name];
  return rules(await (shared ? fromEngine(shared) : readJson(file)));
}));

// A network that sets when BIP54 starts must also have its rules, or they would be left out without a word.
export function complete(kernel) {
  const { params, schemas } = kernel;
  if (params.bip54Height != null && !schemas.validate['@graph'].some((n) => n.activationParam === 'bip54Height')) throw new Error(`${params.name} has BIP54, but its overlays don't`);
  return kernel;
}
