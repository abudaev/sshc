// Generates build/icon.png (256x256): rounded blue square with a ">_" prompt glyph.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const S = 256;
const px = Buffer.alloc(S * S * 4);
function blend(x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= S || y >= S || a <= 0) return;
  const i = (y * S + x) * 4;
  const ia = px[i + 3] / 255, na = a + ia * (1 - a);
  px[i] = (r * a + px[i] * ia * (1 - a)) / na;
  px[i + 1] = (g * a + px[i + 1] * ia * (1 - a)) / na;
  px[i + 2] = (b * a + px[i + 2] * ia * (1 - a)) / na;
  px[i + 3] = na * 255;
}
// coverage-based rounded rect
function inRound(x, y, x0, y0, x1, y1, rad) {
  const cx = Math.max(x0 + rad, Math.min(x1 - rad, x)), cy = Math.max(y0 + rad, Math.min(y1 - rad, y));
  return Math.hypot(x - cx, y - cy) <= rad;
}
function shape(test, color) {
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    let c = 0;
    for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) if (test(x + (sx + .5) / 4, y + (sy + .5) / 4)) c++;
    if (c) blend(x, y, ...color, c / 16);
  }
}
function segDist(px_, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px_ - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px_ - (ax + t * dx), py - (ay + t * dy));
}
shape((x, y) => inRound(x, y, 12, 12, 244, 244, 52), [32, 34, 40]);
// top bar
shape((x, y) => inRound(x, y, 12, 12, 244, 244, 52) && y < 58, [53, 116, 240]);
for (const [cx, col] of [[52, [255, 255, 255]], [80, [210, 225, 255]], [108, [170, 195, 250]]]) shape((x, y) => Math.hypot(x - cx, y - 35) < 9, col);
// ">" chevron
shape((x, y) => segDist(x, y, 62, 102, 118, 148) < 13 || segDist(x, y, 118, 148, 62, 194) < 13, [235, 238, 245]);
// "_" cursor
shape((x, y) => inRound(x, y, 134, 180, 202, 206, 6), [79, 179, 106]);

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const raw = Buffer.alloc(S * (S * 4 + 1));
for (let y = 0; y < S; y++) px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4);
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 6;
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
fs.writeFileSync(path.join(__dirname, '..', 'build', 'icon.png'), png);
console.log('build/icon.png written');
