// Browsers keep each file for 10 minutes on its own, so after an update a page could run with older parts.
// Each page therefore names the exact version of its parts, in an import map: ./src/x.js -> ./src/x.js?v=<hash>.
// Data files count too, when found with import.meta.resolve(), which follows the map.
//   node tools/stamp.js          write the maps, after changing anything in src/ that a page uses
// test/stamp.test.js fails when they are out of date.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ROOT = new URL('../', import.meta.url), MAP = /<script type="importmap">.*?<\/script>/s;
export const PAGES = ['wallet.html', 'index.html'];
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8');

// every file in src/ that a page loads, also through other files
export function partsOf(html) {
  const found = new Set(), look = (text, start) => {
    for (const [, name] of text.matchAll(new RegExp(`(?:from |import\\(|resolve\\()'${start}([\\w-]+\\.js(?:onld)?)'`, 'g'))) if (!found.has(name)) { found.add(name); look(read(`src/${name}`), '\\./'); }
  };
  look(html, '\\./src/');
  return [...found].sort();
}

// the page with an up-to-date map
export function stamped(html) {
  if (!MAP.test(html)) throw new Error('no import map in the page');
  const imports = Object.fromEntries(partsOf(html).map((name) => [`./src/${name}`, `./src/${name}?v=${createHash('sha256').update(read(`src/${name}`)).digest('hex').slice(0, 10)}`]));
  return html.replace(MAP, () => `<script type="importmap">${JSON.stringify({ imports }, null, 1)}</script>`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) for (const page of PAGES) {
  const html = read(page), next = stamped(html);
  if (next !== html) writeFileSync(new URL(page, ROOT), next);
  console.log(`${page}: ${next === html ? 'already up to date' : 'updated'}`);
}
