// Bundles CodeMirror for the web UI (see editor-entry.mjs): `npm run build:editor`, after changing a
// @codemirror version or what the entry exports. The result is committed; a unit test compares the
// versions in its first line with package.json's.
import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const pkg = JSON.parse(await readFile(at('../package.json'), 'utf8'));
const versions = Object.entries(pkg.devDependencies)
  .filter(([name]) => name.startsWith('@codemirror/') || name.startsWith('@lezer/'))
  .map(([name, v]) => `${name}@${v}`)
  .join(' ');
await build({
  entryPoints: [at('./editor-entry.mjs')],
  outfile: at('../ui/vendor/codemirror.js'),
  bundle: true,
  format: 'esm',
  minify: true,
  target: 'es2022',
  charset: 'utf8',
  legalComments: 'none',
  banner: {
    js: `/*! CodeMirror 6 (MIT, see LICENSE-codemirror.txt), bundled by "npm run build:editor": ${versions} */`,
  },
});
