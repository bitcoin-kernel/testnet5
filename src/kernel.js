// The engine for a network (see network.js): bitcoin-kernel with the overlays the network uses (overlays.js),
// plus the P2P wire format.
import { readFile } from 'node:fs/promises';
import { createKernel } from '@bitcoin-desktop/schema/codec/kernel.js';
import { P2pEngine } from '@bitcoin-desktop/schema/codec/p2p.js';
import { complete, overlaysOf } from './overlays.js';

const readJson = async (url) => JSON.parse(await readFile(new URL(url), 'utf8'));
const load = (p) => readJson(import.meta.resolve('@bitcoin-desktop/schema/' + p));
export const loadOverlays = (names) => overlaysOf(names, readJson, load);

export async function loadKernel(network) {
  const k = complete(createKernel({
    core: await load('schema/core.jsonld'), proof: await load('schema/proof.jsonld'), script: await load('schema/script.jsonld'),
    chain: await load('schema/chain.jsonld'), validate: await load('schema/validate.jsonld'),
    network: network.id, overlays: await loadOverlays(network.overlays),
  }));
  // createKernel's codec knows the consensus structs; the P2P messages are structs too
  const p2pSchema = await load('schema/p2p.jsonld');
  for (const n of p2pSchema['@graph'] ?? []) if (n['@type'] === 'ConsensusStruct') k.codec.types.set(n['@id'].split(':').pop(), n);
  k.p2p = P2pEngine.fromSchemas(k.codec, p2pSchema, k.schemas.chain, network.id);
  return k;
}
