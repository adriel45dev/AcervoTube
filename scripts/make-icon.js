'use strict';
/**
 * Gera build/icon.png (512x512) com a logo do AcervoTube, sem dependências:
 * cartões empilhados (o acervo) com um play na frente, com antisserrilhado
 * por superamostragem. O electron-builder converte o PNG em .ico.
 *
 *   node scripts/make-icon.js
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SIZE = 512;
const SS = 4; // amostras por eixo
// Camadas, de trás para a frente, em unidades 0..1 (viewBox 24 da logo SVG).
const u = (v) => v / 24;
const shapes = [
  { kind: 'rect', x0: u(0.5), y0: u(0.5), x1: u(23.5), y1: u(23.5), r: u(5.5), color: [29, 32, 40] }, // fundo
  { kind: 'rect', x0: u(7), y0: u(4), x1: u(20.5), y1: u(13), r: u(2), color: [122, 42, 48] }, // cartão de trás
  { kind: 'rect', x0: u(5.25), y0: u(5.75), x1: u(18.75), y1: u(14.75), r: u(2), color: [184, 58, 64] }, // cartão do meio
  { kind: 'rect', x0: u(3.5), y0: u(7.5), x1: u(17), y1: u(19.5), r: u(2.25), color: [255, 77, 77] }, // cartão da frente
  { kind: 'tri', pts: [[u(8.4), u(10.6)], [u(8.4), u(16.4)], [u(13.2), u(13.5)]], color: [255, 255, 255] }, // play
];

function inRoundRect(x, y, { x0, y0, x1, y1, r }) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function inTriangle(x, y, [a, b, c]) {
  const s = (p, q) => (x - q[0]) * (p[1] - q[1]) - (p[0] - q[0]) * (y - q[1]);
  const d1 = s(a, b);
  const d2 = s(b, c);
  const d3 = s(c, a);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

function colorAt(x, y) {
  let c = null;
  for (const sh of shapes) {
    if (sh.kind === 'rect' ? inRoundRect(x, y, sh) : inTriangle(x, y, sh.pts)) c = sh.color;
  }
  return c;
}

const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let py = 0; py < SIZE; py++) {
  raw[py * (SIZE * 4 + 1)] = 0; // filtro "none"
  for (let px = 0; px < SIZE; px++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const x = (px + (sx + 0.5) / SS) / SIZE;
        const y = (py + (sy + 0.5) / SS) / SIZE;
        const c = colorAt(x, y);
        if (!c) continue;
        r += c[0]; g += c[1]; b += c[2]; a += 255;
      }
    }
    const n = SS * SS;
    const o = py * (SIZE * 4 + 1) + 1 + px * 4;
    // Cor não pré-multiplicada: média só das amostras cobertas.
    const cov = a / 255;
    raw[o] = cov ? Math.round(r / cov) : 0;
    raw[o + 1] = cov ? Math.round(g / cov) : 0;
    raw[o + 2] = cov ? Math.round(b / cov) : 0;
    raw[o + 3] = Math.round(a / n);
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bits
ihdr[9] = 6; // RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

const out = path.join(__dirname, '..', 'build', 'icon.png');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, png);
console.log(`ícone gerado: ${out}`);
