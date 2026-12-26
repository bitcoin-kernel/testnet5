#!/usr/bin/env node
// Publish the open epoch: every block after the last sealed epoch file, as one file
// (u32le length + raw block, repeated), plus a small JSON describing it. The browser node fetches
// these two after the sealed files, so it reaches the tip with one request to our bucket instead of one
// per block to anyone's server. Uploads only when the tip has moved.
//
//   node tools/publish-current.js [--every 10] [--once] [--rpc …] [--cookie …]
//
// The bucket and its keys: see r2.js. What it does at each look: current.js.
import { rpcBatch } from '../src/core-rpc.js';
import { NETWORK } from '../src/network.js';
import { publisher } from './current.js';
import { put } from './r2.js';

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const EVERY = Number(arg('--every', 10)), log = (s) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
const json = async (url) => {
  const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
};

const once = publisher({ rpc: rpcBatch, json, put, network: NETWORK, log });
const loop = async () => { try { await once(); return EVERY; } catch (e) { log(`error: ${e.message}`); return Math.max(EVERY, 60); } }; // -> seconds to wait
let wait = await loop();
// one at a time: an upload can take longer than EVERY
while (!process.argv.includes('--once')) { await new Promise((r) => setTimeout(r, wait * 1000)); wait = await loop(); }
