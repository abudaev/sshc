'use strict';
// Builds the Tauri app: node scripts/dist.js [win|linux|mac]
// Windows builds cross-compile from Linux with the x86_64-pc-windows-gnu target (mingw-w64).

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const targets = {
  win: { triple: 'x86_64-pc-windows-gnu', exe: 'sshc.exe', out: 'Workspace.exe' },
  linux: { triple: null, exe: 'sshc', out: 'workspace' },
  mac: { triple: null, exe: 'sshc', out: 'workspace' },
};
const t = targets[process.argv[2] || 'win'];
if (!t) throw new Error('usage: node scripts/dist.js [win|linux|mac]');

execFileSync(process.execPath, [path.join(__dirname, 'build-web.js')], { stdio: 'inherit' });
const args = ['build', '--release'];
if (t.triple) args.push('--target', t.triple);
execFileSync('cargo', args, { cwd: path.join(root, 'src-tauri'), stdio: 'inherit' });

const built = path.join(root, 'src-tauri', 'target', ...(t.triple ? [t.triple] : []), 'release', t.exe);
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
const dest = path.join(root, 'dist', t.out);
fs.copyFileSync(built, dest);
// The GNU target links WebView2Loader.dll dynamically: it has to sit next to the exe
if (t.triple && t.triple.includes('windows')) {
  fs.copyFileSync(path.join(path.dirname(built), 'WebView2Loader.dll'), path.join(root, 'dist', 'WebView2Loader.dll'));
}
console.log(`${path.relative(root, dest)}: ${(fs.statSync(dest).size / 1048576).toFixed(1)} MB`);
