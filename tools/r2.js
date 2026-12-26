// Uploads to our bucket (Cloudflare R2), whose public address is NETWORK.files. The keys come from ~/.aws/credentials
// [r2] and are never printed; curl gets them on its standard input, as other programs can see a command line.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  const user = await login(), dir = await mkdtemp(join(tmpdir(), 'r2-')), file = join(dir, 'body'); // stdin is taken by the keys
  try {
    await writeFile(file, body);
    const child = spawn('curl', ['-sS', '--fail', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '300', '-K', '-', '--aws-sigv4', 'aws:amz:auto:s3', '-X', 'PUT',
      '-H', `Content-Type: ${type}`, '-H', `Cache-Control: public, max-age=${maxAge}`, '--data-binary', `@${file}`, endpoint + PREFIX + name], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '', status = ''; child.stdout.on('data', (d) => { status += d; }); child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => {}); // curl ended early: its exit code says so
    child.stdin.end(user);
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    if (code !== 0 || !/^2\d\d$/.test(status)) throw new Error(`upload of ${name} failed (${code}, HTTP ${status}): ${err.trim().slice(0, 200)}`);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
