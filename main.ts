// png-squeeze-01 entry: lossless PNG compressor.
// Node 22, standard library only, deterministic, single file /bot/main.ts.
// Reads /input/<id>/image.png (stored RGBA PNG), writes /output/<id>/image.png
// as small as possible while decoding back to exactly the same RGBA pixels.
//
// Strategy:
//   1. Decode input to RGBA.
//   2. Choose colour form: palette (<=256 distinct colours), grey / grey+alpha,
//      RGB / RGBA, with a tRNS transparency key when exactly one fully transparent
//      value is used by no opaque pixel.
//   3. Choose per-row PNG filter (minsum heuristic, with optional brute force).
//   4. Deflate with zlib level 9; emit IHDR/PLTE/tRNS/IDAT/IEND only.

import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------- CRC-32 ----------------
const CRC_TABLE = new Int32Array(256);
{
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[n] = c;
  }
}
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------- PNG chunks ----------------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function ascii(s) { return Uint8Array.from(s, (ch) => ch.charCodeAt(0)); }
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------- Paeth / filtering ----------------
function paethPred(left, above, upLeft) {
  const paeth = left + above - upLeft;
  const pLeft = Math.abs(paeth - left);
  const pAbove = Math.abs(paeth - above);
  const pUpLeft = Math.abs(paeth - upLeft);
  if (pLeft <= pAbove && pLeft <= pUpLeft) return left;
  if (pAbove <= pUpLeft) return above;
  return upLeft;
}
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1)) & 0xff;
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paethPred(a, b, c)) & 0xff;
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
function filterImage(samples, width, height, bpp, choose) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = choose;
    if (choose === 'minsum') {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = signedSum(trial[t]);
        if (s < best) { best = s; type = t; }
      }
      raw.set(trial[type], y * (stride + 1) + 1);
    } else {
      filterRow(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    }
    raw[y * (stride + 1)] = type;
  }
  return raw;
}

// ---------------- Decode input PNG -> RGBA ----------------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  if (bytes.length < SIGNATURE.length) return { ok: false, why: 'too short' };
  for (let i = 0; i < SIGNATURE.length; i++) if (bytes[i] !== SIGNATURE[i]) return { ok: false, why: 'bad signature' };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null, palette = null, trns = null, idat = [], idatDone = false, ended = false;
  while (at < bytes.length) {
    if (ended) return { ok: false, why: 'bytes after IEND' };
    if (at + 12 > bytes.length) return { ok: false, why: 'chunk cut short' };
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return { ok: false, why: 'chunk overruns file' };
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return { ok: false, why: 'bad chunk type' };
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return { ok: false, why: type + ' crc fail' };
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null || len !== 13) return { ok: false, why: 'bad IHDR' };
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0) return { ok: false, why: 'depth/interlace' };
      if (!CHANNELS[header.colourType]) return { ok: false, why: 'colour type' };
    } else if (type === 'PLTE') {
      if (header === null || header.colourType !== 3 || idat.length > 0 || len === 0 || len % 3 !== 0 || len > 768) return { ok: false, why: 'bad PLTE' };
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || idat.length > 0) return { ok: false, why: 'bad tRNS' };
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return { ok: false, why: 'IDAT not in a row' };
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) return { ok: false, why: 'non-empty IEND' };
      ended = true;
    }
  }
  if (!ended || idat.length === 0 || header === null) return { ok: false, why: 'incomplete' };
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    const buf = Buffer.concat(idat.map((c) => Buffer.from(c.buffer, c.byteOffset, c.length)));
    raw = new Uint8Array(inflateSync(buf).buffer, inflateSync(buf).byteOffset, inflateSync(buf).length);
  } catch { return { ok: false, why: 'inflate failed' }; }
  if (raw.length !== expected) return { ok: false, why: 'raw length mismatch' };
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return { ok: false, why: 'filter ' + ft };
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = (raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0)) & 0xff;
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = (raw[src + i] + (y > 0 ? samples[p + i] : 0)) & 0xff;
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = (raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1)) & 0xff;
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = (raw[src + i] + paethPred(a, b, c)) & 0xff;
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) { const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255; }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) { lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2]; lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255; }
    for (let i = 0, d = 0; i < n; i++, d += 4) { const e = samples[i]; if (e >= entries) return { ok: false, why: 'palette index out of range' }; rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3]; }
  }
  return { ok: true, width, height, colourType, rgba };
}

// ---------------- Image analysis ----------------
function wordsKey(r, g, b, a) { return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0; }
function keyRGBA(k) { return [(k >>> 24) & 255, (k >>> 16) & 255, (k >>> 8) & 255, k & 255]; }
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const k = wordsKey(rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]);
      const c = counts.get(k);
      if (c === undefined) { if (counts.size === 256) many = true; else counts.set(k, 1); }
      else counts.set(k, c + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [k, count] of counts) colours.push({ rgba: keyRGBA(k), word: k, count });
  }
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : wordsKey(rgba[d], rgba[d + 1], rgba[d + 2], 0);
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : wordsKey(rgba[d], rgba[d + 1], rgba[d + 2], 0);
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
export function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(n);
  for (let i = 0; i < n; i++) u32[i] = wordsKey(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], rgba[i * 4 + 3]);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------- Deflate ----------------
const BRUTE_CONTEXT = 32768;
// Per-row brute force: pick the filter whose trial deflates smallest (with 32 KiB preceding context).
function bruteFilter(samples, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  const zlibOpts = { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let bestType = 0, bestLen = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const opts = { ...zlibOpts };
      if (at > 0) opts.dictionary = out.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      const len = deflateSync(trial[t], opts).length;
      if (len < bestLen) { bestLen = len; bestType = t; }
    }
    out.set(trial[bestType], at);
  }
  return out;
}
function evaluate(rgba, width, height, form, choice) {
  const stride = width * form.bpp;
  let data;
  if (choice === 'brute') data = bruteFilter(form.samples, width, height, form.bpp);
  else data = filterImage(form.samples, width, height, form.bpp, choice);
  const zlib = deflateSync(data, { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
  let chunks = 0;
  if (form.plte !== null) chunks += 12 + form.plte.length;
  if (form.trns !== null) chunks += 12 + form.trns.length;
  return { bytes: zlib.length + chunks, data, zlib };
}

/** Try a handful of zlib settings on the same filtered data, keep the smallest. */
function pickZlib(data, chunks) {
  let best = null;
  const optsList = [
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 8, strategy: constants.Z_RLE },
  ];
  for (const opts of optsList) {
    const z = deflateSync(data, opts);
    const len = z.length + chunks;
    if (best === null || len < best.bytes) best = { bytes: len, zlib: z };
  }
  return best;
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    const pc = paletteForm(rgba, colours, 'count');
    forms.push({ colourType: 3, bpp: 1, samples: pc.indices, plte: pc.plte, trns: pc.trns, filters: [0] });
    const pl = paletteForm(rgba, colours, 'luminance');
    forms.push({ colourType: 3, bpp: 1, samples: pl.indices, plte: pl.plte, trns: pl.trns, filters: [0, 'minsum', 'brute'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: [0, 1, 2, 4, 'minsum', 'brute'] });
  return forms;
}

export function chooseForm(rgba, width, height, { brute = false } = {}) {
  const forms = formsOf(rgba);
  const evaluated = [];
  for (const form of forms) {
    for (const choice of form.filters) {
      if (!brute && choice === 'brute') continue;
      const r = evaluate(rgba, width, height, form, choice);
      evaluated.push({ form, choice, bytes: r.bytes, data: r.data, zlib: r.zlib });
    }
  }
  evaluated.sort((a, b) => a.bytes - b.bytes);
  let best = evaluated[0];
  if (brute) {
    const br = evaluate(rgba, width, height, best.form, 'brute');
    if (br.bytes < best.bytes) best = br;
  }
  // Re-weigh the winner's filtered data with a few zlib settings; keep smallest.
  const chunks = (best.form.plte !== null ? 12 + best.form.plte.length : 0)
    + (best.form.trns !== null ? 12 + best.form.trns.length : 0);
  const z = pickZlib(best.data, chunks);
  return { form: best.form, choice: best.choice, bytes: z.bytes, zlib: z.zlib };
}

export function encodePng(width, height, form, zlib) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

export function compressImage(bytes) {
  const d = decodePng(bytes);
  if (!d.ok) throw new Error('input does not decode: ' + d.why);
  const { width, height, rgba } = d;
  const best = chooseForm(rgba, width, height, { brute: true });
  return encodePng(width, height, best.form, best.zlib);
}

function main() {
  const ids = readdirSync(I).sort();
  for (const id of ids) {
    const input = readFileSync(join(I, id, 'image.png'));
    const out = compressImage(new Uint8Array(input.buffer, input.byteOffset, input.length));
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), Buffer.from(out.buffer, out.byteOffset, out.length));
  }
}
if (import.meta.main) main();
