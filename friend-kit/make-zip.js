// Builds dist/Letterally.zip: the game plus everything a 64-bit Windows PC needs to run it.
//   npm run zip
import { cpSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

if (process.platform !== 'win32') throw new Error('Run this on Windows: it packs your node.exe into the zip.');

const kit = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(kit, '..');
const dist = path.join(root, 'dist');
const out = path.join(dist, 'Letterally');
const zip = path.join(dist, 'Letterally.zip');

rmSync(out, { recursive: true, force: true });
rmSync(zip, { force: true });
mkdirSync(out, { recursive: true });

// only what is listed goes in, so .env and your leaderboard (data/) stay out
for (const item of ['server.js', 'package.json', 'public/index.html', 'public/style.css', 'audio', 'node_modules']) {
  cpSync(path.join(root, item), path.join(out, item), { recursive: true });
}
cpSync(path.join(root, 'words'), path.join(out, 'words'), {
  recursive: true,
  filter: (src) => path.basename(src) !== 'original',
});
cpSync(process.execPath, path.join(out, 'node.exe'));

// Windows line endings, which batch files and Notepad expect
for (const name of ['Start Letterally.bat', 'READ ME.txt']) {
  writeFileSync(path.join(out, name), readFileSync(path.join(kit, name), 'utf8').replace(/\r?\n/g, '\r\n'));
}

// the tar that ships with Windows writes real zip files
const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
execFileSync(tar, ['-a', '-c', '-f', 'Letterally.zip', 'Letterally'], { cwd: dist });
rmSync(out, { recursive: true, force: true });

console.log(`Built ${zip} (${Math.round(statSync(zip).size / 1e6)} MB)`);
