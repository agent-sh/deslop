'use strict';

// Plugin installations run the detector from checkout without npm install. Copy the
// lockfile-pinned CommonJS distributions with local imports and normalized trailing space.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const dest = path.join(root, 'detector', 'vendor', 'lezer');
const check = process.argv.includes('--check');
if (!check) fs.mkdirSync(dest, { recursive: true });

function write(name, contents) {
  const file = path.join(dest, name);
  if (check) {
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== contents) throw new Error(`Regenerate ${name} with npm run sync:rust-parser`);
  } else fs.writeFileSync(file, contents);
}

const notices = [];
for (const name of ['common', 'lr', 'highlight', 'rust']) {
  const dir = path.join(root, 'node_modules', '@lezer', name);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const source = fs.readFileSync(path.join(dir, pkg.main), 'utf8');
  const local = source.replace(/require\('@lezer\/(common|lr|highlight)'\)/g, "require('./$1.cjs')");
  write(`${name}.cjs`, local.replace(/[ \t]+$/gm, ''));
  notices.push(`${pkg.name} ${pkg.version}\n\n${fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8').trim()}`);
}
write('LICENSES.txt', notices.join('\n\n') + '\n');
