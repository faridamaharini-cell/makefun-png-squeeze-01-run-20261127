// png-squeeze: a small lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Reads /input/<id>/image.png for every instance, decodes it to raw RGBA, then
// searches a small space of lossless writings and keeps the smallest file:
//   - colour-type reduction: palette (<=256 colours, two entry orders), grey,
//     grey+alpha, RGB, RGBA, plus a tRNS key when a single fully-transparent
//     colour can stand in for the alpha channel;
//   - per-row filter choice: fixed None, fixed Paeth, a minimum-sum adaptive
//     choice, and a brute-force adaptive choice that compresses each row under
//     every filter and keeps the smallest;
//   - every candidate screened with zlib level 6, the best (and a close
//     runner-up), plus the winning form's fixed-Paeth candidate, re-encoded
//     with zlib level 9, and the smallest kept.
//
// Node 22, standard library only (node:fs, node:path, node:zlib). No clock, no
// randomness, no environment input beyond the input/output directories, so two
// runs write byte-identical files. All paths are resolved from this file's own
// location only for the module itself; input/output come from the environment
// (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR, defaulting to /input and /output).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// CRC-32 (PNG chunk checksums), table built once at load.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG decoding: bit depth 8, non-interlaced, colour types 0, 2, 3, 4, 6.
// Returns { width, height, rgba } with rgba a Uint8Array of width*height*4.
// ---------------------------------------------------------------------------
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function readChunkHeader(view, at) {
  const len = view.getUint32(at, false);
  const type = String.fromCharCode(
    view.getUint8(at + 4), view.getUint8(at + 5), view.getUint8(at + 6), view.getUint8(at + 7),
  );
  return { len, type, dataAt: at + 8 };
}

function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short for a PNG signature');
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const { len, type, dataAt } = readChunkHeader(view, at);
    const data = bytes.subarray(dataAt, dataAt + len);
    if (type === 'IHDR') {
      width = view.getUint32(dataAt, false);
      height = view.getUint32(dataAt + 4, false);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at = dataAt + len + 4;
  }
  if (width === 0 || height === 0) throw new Error('missing IHDR');
  if (bitDepth !== 8) throw new Error('unsupported bit depth ' + bitDepth);
  if (interlace !== 0) throw new Error('interlaced PNG unsupported');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (channels === undefined) throw new Error('unsupported colour type ' + colourType);
  const total = idat.reduce((a, c) => a + c.length, 0);
  const compressed = new Uint8Array(total);
  let off = 0;
  for (const chunk of idat) { compressed.set(chunk, off); off += chunk.length; }
  const raw = inflateSync(compressed);
  const stride = width * channels;
  const expected = height * (stride + 1);
  if (raw.length < expected) throw new Error('inflated data too short');
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1);
    const filter = raw[rowAt];
    const row = raw.subarray(rowAt + 1, rowAt + 1 + stride);
    const out = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? out[x - channels] : 0;
      const up = prev[x];
      const upLeft = x >= channels ? prev[x - channels] : 0;
      let pred = 0;
      if (filter === 1) pred = left;
      else if (filter === 2) pred = up;
      else if (filter === 3) pred = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else if (filter !== 0) throw new Error('unknown filter ' + filter);
      out[x] = (row[x] + pred) & 0xff;
    }
    prev.set(out);
    const dst = y * width * 4;
    for (let i = 0, s = 0; i < width; i++, s += channels) {
      if (colourType === 0) {
        const g = out[s];
        rgba[dst + i * 4] = g; rgba[dst + i * 4 + 1] = g; rgba[dst + i * 4 + 2] = g; rgba[dst + i * 4 + 3] = 255;
      } else if (colourType === 2) {
        rgba[dst + i * 4] = out[s]; rgba[dst + i * 4 + 1] = out[s + 1]; rgba[dst + i * 4 + 2] = out[s + 2]; rgba[dst + i * 4 + 3] = 255;
      } else if (colourType === 3) {
        const idx = out[s] * 3;
        rgba[dst + i * 4] = palette[idx];
        rgba[dst + i * 4 + 1] = palette[idx + 1];
        rgba[dst + i * 4 + 2] = palette[idx + 2];
        rgba[dst + i * 4 + 3] = trns && out[s] < trns.length ? trns[out[s]] : 255;
      } else if (colourType === 4) {
        const g = out[s];
        rgba[dst + i * 4] = g; rgba[dst + i * 4 + 1] = g; rgba[dst + i * 4 + 2] = g; rgba[dst + i * 4 + 3] = out[s + 1];
      } else {
        rgba[dst + i * 4] = out[s]; rgba[dst + i * 4 + 1] = out[s + 1]; rgba[dst + i * 4 + 2] = out[s + 2]; rgba[dst + i * 4 + 3] = out[s + 3];
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG writing: only IHDR / PLTE / tRNS / IDAT / IEND, one IDAT, bit depth 8.
// ---------------------------------------------------------------------------
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcData = out.subarray(4, 8 + data.length);
  view.setUint32(8 + data.length, crc32(crcData), false);
  return out;
}

function writePng(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width, false);
  view.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace: none
  const parts = [new Uint8Array(PNG_SIGNATURE), chunk('IHDR', ihdr)];
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

// ---------------------------------------------------------------------------
// PNG row filters (written from the spec: None, Sub, Up, Average, Paeth).
// ---------------------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  for (let i = 0; i < cur.length; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else if (type === 4) {
      const p = left + up - upLeft;
      const pa = Math.abs(p - left);
      const pb = Math.abs(p - up);
      const pc = Math.abs(p - upLeft);
      pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
    }
    out[i] = (cur[i] - pred) & 0xff;
  }
}

/** Sum of absolute values of a filtered row read as signed bytes. */
function signedAbsSum(row) {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

// ---------------------------------------------------------------------------
// Image analysis: opacity, greyness, and the colour set when it fits a palette.
// ---------------------------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { r: b[0], g: b[1], b: b[2], a: b[3], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

/**
 * The one fully-transparent colour the image may key by tRNS instead of an
 * alpha channel: every non-opaque pixel is exactly that colour at alpha 0,
 * and no opaque pixel shares its grey/RGB value. Null when there is none.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA. */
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

/** Palette entries in file order: non-opaque first (by alpha), then by `order`. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** The candidate writings for an image. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum', 'brute'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: [0, 4, 'minsum', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering: build the filtered byte stream for one form under one choice.
// choice is a fixed filter (0..4), 'minsum' (per-row smallest signed sum) or
// 'brute' (per-row smallest deflate at level 4, over the 32 KiB before it).
// ---------------------------------------------------------------------------
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
const SCREEN = Object.freeze({ level: 6, memLevel: 8 });

function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    const before = choice === 'brute' ? raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at) : null;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') {
        cost = signedAbsSum(trial[t].subarray(1));
      } else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const chunkOverhead = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** Screen every candidate at zlib level 6; return all, smallest first. */
function screenCandidates(rgba, width, height) {
  const ranked = [];
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunkOverhead(form);
      ranked.push({ form, choice, data, bytes });
    }
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  return ranked;
}

/** Encode one image as a PNG, keeping the smallest of a few level-9 writings. */
function encode(rgba, width, height) {
  const ranked = screenCandidates(rgba, width, height);
  const [best, second] = ranked;
  const finals = [];
  const add = (form, data, options) => {
    const zlib = deflateSync(data, options);
    finals.push({ bytes: zlib.length + chunkOverhead(form), form, zlib });
  };
  add(best.form, best.data, { level: 9, memLevel: 9 });
  add(best.form, best.data, { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED });
  if (second && second.bytes <= best.bytes * 1.03) {
    add(second.form, second.data, { level: 9, memLevel: 9 });
  }
  // Level-6 screening can misrank a fixed-Paeth writing: on alpha images
  // the Paeth candidate sometimes trails at level 6 yet wins at level 9,
  // so it never reached the finals above. Always give the winning form's
  // fixed-Paeth candidate a level-9 final of its own. Adding a candidate
  // can only shrink the output (the winner is the minimum over a superset),
  // costs one extra level-9 deflate, and changes nothing when Paeth is
  // already best or runner-up.
  const paeth = ranked.find((c) => c.form === best.form && c.choice === 4);
  if (paeth && paeth !== best && paeth !== second) {
    add(paeth.form, paeth.data, { level: 9, memLevel: 9 });
  }
  finals.sort((a, b) => a.bytes - b.bytes);
  const winner = finals[0];
  return writePng(width, height, winner.form.colourType, winner.form.plte, winner.form.trns, winner.zlib);
}

// ---------------------------------------------------------------------------
// Entry point: answer every instance in the input directory, in id order.
// ---------------------------------------------------------------------------
for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), encode(image.rgba, image.width, image.height));
}
