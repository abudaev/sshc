'use strict';
// Assembles the frontend for Tauri into ./web: copies src/renderer, the vendor files it
// references from node_modules (rewriting the paths) and the Tauri API adapter.

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const src = path.join(root, 'src', 'renderer');
const out = path.join(root, 'web');
const nm = path.join(root, 'node_modules');

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });
// isolated modules: separate apps served next to the client (see src/renderer/modules.js)
fs.cpSync(path.join(root, 'src', 'modules'), path.join(out, 'modules'), { recursive: true });

const copied = new Set();
function vendor(rel) {
  if (copied.has(rel)) return;
  copied.add(rel);
  const from = path.join(nm, rel);
  const to = path.join(out, 'vendor', rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (rel.endsWith('.js')) {
    // drop source map references: maps are not shipped
    fs.writeFileSync(to, fs.readFileSync(from, 'utf8').replace(/\n\/\/# sourceMappingURL=.*$/m, ''));
  } else fs.copyFileSync(from, to);
  // fonts etc. referenced from vendor stylesheets
  if (rel.endsWith('.css')) {
    for (const m of fs.readFileSync(from, 'utf8').matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
      if (/^(data:|https?:)/.test(m[1])) continue;
      vendor(path.posix.join(path.posix.dirname(rel), m[1]));
    }
  }
}

function inlineCss(rel) {
  const from = path.join(nm, rel);
  return fs.readFileSync(from, 'utf8').replace(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g, (m, u) => {
    if (/^(data:|https?:)/.test(u)) return m;
    const file = path.join(path.dirname(from), u);
    const mime = u.endsWith('.woff2') ? 'font/woff2' : u.endsWith('.woff') ? 'font/woff' : 'application/octet-stream';
    return `url(data:${mime};base64,${fs.readFileSync(file).toString('base64')})`;
  });
}

function rewrite(file, transform) {
  const text = fs.readFileSync(file, 'utf8');
  const next = transform(text);
  if (next !== text) fs.writeFileSync(file, next);
}

function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'vendor') walk(p);
      continue;
    }
    if (!/\.(html|css)$/.test(e.name)) continue;
    const depth = path.relative(out, dir).split(path.sep).filter(Boolean).length;
    const toRoot = depth ? '../'.repeat(depth) : '';
    const inModule = path.relative(out, dir).split(path.sep)[0] === 'modules';
    rewrite(p, (text) => {
      // Sandboxed modules have an opaque origin: font requests from them are cross-origin and
      // fail, so vendor stylesheets are inlined there with their fonts as data: URLs.
      if (inModule && e.name.endsWith('.css')) {
        text = text.replace(/@import url\(\s*["']?((?:\.\.\/)+)node_modules\/([^"')\s]+)["']?\s*\);?/g, (_m, _up, rel) => inlineCss(rel));
      }
      text = text.replace(/((?:\.\.\/)+)node_modules\/([^"')\s]+)/g, (_m, _up, rel) => {
        vendor(rel);
        return toRoot + 'vendor/' + rel;
      });
      if (e.name.endsWith('.html')) {
        // CSP comes from tauri.conf.json (it must allow the IPC endpoint)
        text = text.replace(/\s*<meta http-equiv="Content-Security-Policy"[\s\S]*?>/, '');
        // Tauri adapter for window.api goes before any other script (client pages only:
        // modules run sandboxed and must not get the client API)
        if (!inModule) text = text.replace(/(\s*)<script /, '$1<script src="api.js"></script>$1<script ');
      }
      return text;
    });
  }
}

walk(out);
fs.copyFileSync(path.join(root, 'src', 'tauri-api.js'), path.join(out, 'api.js'));
console.log(`web: ${copied.size} vendor files`);
