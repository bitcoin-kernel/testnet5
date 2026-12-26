// Uploads to our bucket (Cloudflare R2), whose public address is NETWORK.files. The keys come from ~/.aws/credentials
// [r2] and are never printed; curl gets them through a pipe, as other programs can see a command line.
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { NETWORK } from '../src/network.js';

const ENDPOINT = 'https://d705ea401fbfa0d91735b26b0d1aa69d.r2.cloudflarestorage.com/assumeutxo';
const PREFIX = new URL(NETWORK.files).pathname; // /testnet5/

async function login() {
  const text = await readFile(`${process.env.HOME}/.aws/credentials`, 'utf8'), section = text.split(/^\[/m).find((s) => s.startsWith('r2]')) ?? '';
  const [key, secret] = ['aws_access_key_id', 'aws_secret_access_key'].map((k) => section.match(new RegExp(`^${k}\\s*=\\s*(\\S+)`, 'm'))?.[1]);
  if (!key || !secret) throw new Error('no [r2] keys in ~/.aws/credentials');
  return `user = "${key}:${secret}"\n`;
}

// maxAge: for how many seconds caches may keep it. This replaces what is there
export async function put(name, body, { type = 'application/octet-stream', maxAge = 60, endpoint = ENDPOINT } = {}) {
  const user = await login();
  const child = spawn('curl', ['-sS', '--fail', '--max-time', '300', '-K', '/dev/fd/3', '--aws-sigv4', 'aws:amz:auto:s3', '-X', 'PUT',
    '-H', `Content-Type: ${type}`, '-H', `Cache-Control: public, max-age=${maxAge}`, '--data-binary', '@-', endpoint + PREFIX + name], { stdio: ['pipe', 'ignore', 'pipe', 'pipe'] });
  let err = ''; child.stderr.on('data', (d) => { err += d; });
  for (const s of [child.stdin, child.stdio[3]]) s.on('error', () => {}); // curl ended early: its exit code says so
  child.stdio[3].end(user); child.stdin.end(body);
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  if (code !== 0) throw new Error(`upload of ${name} failed (${code}): ${err.trim().slice(0, 200)}`);
}
