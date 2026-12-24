import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, crc32 } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng } from '../src/png.js';
import { analyze, composite } from '../src/core/index.js';
import { makePhoto } from './helpers/synthetic.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = path.join(root, 'test', 'fixtures', 'real');

let tmpDir;
before(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixback-test-')); });
after(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function chunk(type, data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])) >>> 0, 0);
  return Buffer.concat([header, data, crc]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Build a PNG by hand, applying the given filter byte to each row. */
function buildPng({ width, height, data, colorType = 6, bitDepth = 8, interlace = 0, filter = 0, filters, palette, trns, idatChunks = 1, rawOverride, extraChunks }) {
  const channels = CHANNELS[colorType];
  const rowBytes = width * channels;
  const stride = 1 + rowBytes;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = Array.isArray(filters) ? filters[y] : filter;
    raw[y * stride] = f;
    for (let i = 0; i < rowBytes; i++) {
      const orig = data[y * rowBytes + i];
      const left = i >= channels ? data[y * rowBytes + i - channels] : 0;
      const up = y > 0 ? data[(y - 1) * rowBytes + i] : 0;
      const upLeft = y > 0 && i >= channels ? data[(y - 1) * rowBytes + i - channels] : 0;
      let v;
      if (f === 0) v = orig;
      else if (f === 1) v = orig - left;
      else if (f === 2) v = orig - up;
      else if (f === 3) v = orig - Math.floor((left + up) / 2);
      else if (f === 4) v = orig - paeth(left, up, upLeft);
      else throw new Error(`bad filter ${f}`);
      raw[y * stride + 1 + i] = v & 255;
    }
  }
  const compressed = deflateSync(rawOverride ?? raw);
  const parts = [];
  const per = Math.ceil(compressed.length / idatChunks);
  for (let i = 0; i < compressed.length; i += per) parts.push(compressed.subarray(i, Math.min(compressed.length, i + per)));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth; ihdr[9] = colorType; ihdr[12] = interlace;
  const chunks = [chunk('IHDR', ihdr)];
  if (extraChunks) {
    for (const [type, bytes] of extraChunks) chunks.push(chunk(type, Buffer.from(bytes)));
  }
  if (palette) chunks.push(chunk('PLTE', Buffer.from(palette)));
  if (trns) chunks.push(chunk('tRNS', Buffer.from(trns)));
  for (const part of parts) chunks.push(chunk('IDAT', part));
  chunks.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat([SIGNATURE, ...chunks]);
}

function seededBytes(length, seed = 42) {
  let a = seed >>> 0;
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    a = (a * 1664525 + 1013904223) >>> 0;
    out[i] = (a >>> 24) & 255;
  }
  return out;
}

function toRgba(data, colorType) {
  const channels = CHANNELS[colorType];
  const out = new Uint8ClampedArray((data.length / channels) * 4);
  for (let p = 0; p < data.length / channels; p++) {
    const d = p * 4;
    if (colorType === 6) { out[d] = data[p * 4]; out[d + 1] = data[p * 4 + 1]; out[d + 2] = data[p * 4 + 2]; out[d + 3] = data[p * 4 + 3]; }
    else if (colorType === 2) { out[d] = data[p * 3]; out[d + 1] = data[p * 3 + 1]; out[d + 2] = data[p * 3 + 2]; out[d + 3] = 255; }
    else if (colorType === 0) { out[d] = out[d + 1] = out[d + 2] = data[p]; out[d + 3] = 255; }
    else if (colorType === 4) { out[d] = out[d + 1] = out[d + 2] = data[p * 2]; out[d + 3] = data[p * 2 + 1]; }
  }
  return out;
}

function assertDecoded(decoded, width, height, expected) {
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(decoded.data, expected);
}

// --- PNG codec ---

test('PNG encode/decode round trip of random RGBA with alpha', () => {
  const width = 17, height = 11;
  const data = seededBytes(width * height * 4, 1234);
  const decoded = decodePng(encodePng({ width, height, data }));
  assertDecoded(decoded, width, height, new Uint8ClampedArray(data));
});

test('PNG grey option round trip: RGB equal, alpha 255', () => {
  const width = 9, height = 7;
  const data = seededBytes(width * height, 99);
  const decoded = decodePng(encodePng({ width, height, data }, { grey: true }));
  const expected = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i++) { expected[i * 4] = expected[i * 4 + 1] = expected[i * 4 + 2] = data[i]; expected[i * 4 + 3] = 255; }
  assertDecoded(decoded, width, height, expected);
});

for (const f of [0, 1, 2, 3, 4]) {
  test(`PNG filter ${f} on all rows (including first) for RGB and RGBA`, () => {
    for (const colorType of [2, 6]) {
      const width = 13, height = 6;
      const data = seededBytes(width * height * CHANNELS[colorType], 1000 + f * 10 + colorType);
      const decoded = decodePng(buildPng({ width, height, data, colorType, filter: f }));
      assertDecoded(decoded, width, height, toRgba(data, colorType));
    }
  });
}

test('PNG grey and grey+alpha decode', () => {
  const grey = seededBytes(4 * 3, 5);
  assertDecoded(decodePng(buildPng({ width: 4, height: 3, data: grey, colorType: 0 })), 4, 3, toRgba(grey, 0));
  const ga = seededBytes(4 * 3 * 2, 6);
  assertDecoded(decodePng(buildPng({ width: 4, height: 3, data: ga, colorType: 4 })), 4, 3, toRgba(ga, 4));
});

test('PNG palette with tRNS', () => {
  const palette = [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0];
  const trns = [255, 128, 0, 64];
  const data = new Uint8Array([0, 1, 2, 3, 3, 2, 1, 0]);
  const decoded = decodePng(buildPng({ width: 4, height: 2, data, colorType: 3, palette, trns }));
  const expected = new Uint8ClampedArray(8 * 4);
  for (let p = 0; p < 8; p++) {
    expected[p * 4] = palette[data[p] * 3];
    expected[p * 4 + 1] = palette[data[p] * 3 + 1];
    expected[p * 4 + 2] = palette[data[p] * 3 + 2];
    expected[p * 4 + 3] = trns[data[p]];
  }
  assertDecoded(decoded, 4, 2, expected);
});

test('PNG RGB with tRNS colour key', () => {
  const data = new Uint8Array([255, 0, 255, 10, 20, 30]);
  // Transparent colour (255, 0, 255) as UInt16BE pairs.
  const decoded = decodePng(buildPng({ width: 2, height: 1, data, colorType: 2, trns: [0, 255, 0, 0, 0, 255] }));
  assert.deepEqual(decoded.data, new Uint8ClampedArray([255, 0, 255, 0, 10, 20, 30, 255]));
});

test('PNG several IDAT chunks', () => {
  const width = 8, height = 5;
  const data = seededBytes(width * height * 4, 77);
  const decoded = decodePng(buildPng({ width, height, data, colorType: 6, idatChunks: 4 }));
  assertDecoded(decoded, width, height, new Uint8ClampedArray(data));
});

test('PNG errors: not a PNG, truncated, corrupt CRC', () => {
  assert.throws(() => decodePng(Buffer.from('not a png at all')), /Not a PNG/);
  const valid = buildPng({ width: 2, height: 2, data: new Uint8Array(16), colorType: 6 });
  assert.throws(() => decodePng(valid.subarray(0, valid.length - 5)), /truncated/);
  const corrupt = Buffer.from(valid);
  corrupt[corrupt.length - 1] ^= 0xff; // corrupt IEND CRC
  assert.throws(() => decodePng(corrupt), /corrupt/);
});

test('PNG errors: 16-bit, interlaced, palette index out of range, missing data', () => {
  assert.throws(() => decodePng(buildPng({ width: 1, height: 1, data: new Uint8Array(4), colorType: 6, bitDepth: 16 })), /16-bit/);
  assert.throws(() => decodePng(buildPng({ width: 1, height: 1, data: new Uint8Array(4), colorType: 6, interlace: 1 })), /Interlaced/);
  assert.throws(() => decodePng(buildPng({ width: 1, height: 1, data: new Uint8Array([5]), colorType: 3, palette: [1, 2, 3] })), /palette index out of range/);
  // IDAT inflates to only one row for a two-row image.
  const oneRow = Buffer.from([0, 1, 2, 3, 4]);
  assert.throws(() => decodePng(buildPng({ width: 1, height: 2, data: new Uint8Array(8), colorType: 6, rawOverride: oneRow })), /truncated/);
});

test('PNG colorChunks: iCCP and gAMA preserved through encode/decode', () => {
  const width = 4, height = 3;
  const data = seededBytes(width * height * 4, 42);
  const icc = new Uint8Array([1, 2, 3, 4, 5]);
  const gama = new Uint8Array([0, 0, 18, 112]);
  const decoded = decodePng(buildPng({ width, height, data, colorType: 6, extraChunks: [['iCCP', icc], ['gAMA', gama]] }));
  assert.deepEqual(decoded.colorChunks.map((c) => c.type), ['iCCP', 'gAMA']);
  assert.deepEqual(decoded.colorChunks[0].data, Buffer.from(icc));
  assert.deepEqual(decoded.colorChunks[1].data, Buffer.from(gama));
  const again = decodePng(encodePng(decoded, { colorChunks: decoded.colorChunks }));
  assert.deepEqual(again.colorChunks.map((c) => c.type), ['iCCP', 'gAMA']);
  assert.deepEqual(again.colorChunks[0].data, Buffer.from(icc));
  assert.deepEqual(again.colorChunks[1].data, Buffer.from(gama));
});

test('PNG grey image returns empty colorChunks', () => {
  const grey = seededBytes(4 * 3, 5);
  const decoded = decodePng(buildPng({ width: 4, height: 3, data: grey, colorType: 0, extraChunks: [['iCCP', new Uint8Array([1, 2, 3])]] }));
  assert.deepEqual(decoded.colorChunks, []);
});

test('PNG garbage IDAT gives corrupt error', () => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', Buffer.from([1, 2, 3, 4, 5])), chunk('IEND', Buffer.alloc(0))]);
  assert.throws(() => decodePng(png), /corrupt/);
});

// --- CLI ---

function runCli(args) {
  return spawnSync(process.execPath, [path.join(root, 'bin', 'pixback.js'), ...args], { cwd: root, encoding: 'utf8' });
}

test('CLI 04-sneaker: exit 0, size, grey mask, mask-0 pixels identical', () => {
  const originalPath = path.join(fixtures, '04-sneaker-original.png');
  const editedPath = path.join(fixtures, '04-sneaker-edited.png');
  const out = path.join(tmpDir, 'out.png');
  const maskPath = path.join(tmpDir, 'mask.png');
  const res = runCli([originalPath, editedPath, '-o', out, '--mask', maskPath]);
  assert.equal(res.status, 0, res.stderr);
  const original = decodePng(fs.readFileSync(originalPath));
  const output = decodePng(fs.readFileSync(out));
  assert.equal(output.width, original.width);
  assert.equal(output.height, original.height);
  const maskBytes = fs.readFileSync(maskPath);
  assert.equal(maskBytes[25], 0, 'mask IHDR colour type must be grey (0)');
  const mask = decodePng(maskBytes);
  for (let p = 0; p < mask.data.length / 4; p++) {
    assert.equal(mask.data[p * 4], mask.data[p * 4 + 1]);
    assert.equal(mask.data[p * 4], mask.data[p * 4 + 2]);
    if (mask.data[p * 4] === 0) {
      for (let c = 0; c < 4; c++) assert.equal(output.data[p * 4 + c], original.data[p * 4 + c], `pixel ${p} channel ${c}`);
    }
  }
});

test('CLI --json prints parseable JSON with ok, regions, timings, stats', () => {
  const out = path.join(tmpDir, 'json-out.png');
  const res = runCli([path.join(fixtures, '04-sneaker-original.png'), path.join(fixtures, '04-sneaker-edited.png'), '-o', out, '--json']);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, true);
  assert.ok(Array.isArray(report.regions));
  assert.ok(report.timings && typeof report.timings === 'object');
  assert.ok(report.stats && 'changedPercent' in report.stats);
});

test('CLI usage errors exit 1 with stderr message', () => {
  const original = path.join(fixtures, '04-sneaker-original.png');
  const edited = path.join(fixtures, '04-sneaker-edited.png');
  const cases = [
    [original, edited], // no -o
    [original, '-o', path.join(tmpDir, 'x.png')], // one input
    [original, edited, '-o', path.join(tmpDir, 'x.png'), '--sensitivity', '200'],
  ];
  for (const args of cases) {
    const res = runCli(args);
    assert.equal(res.status, 1, JSON.stringify(args));
    assert.ok(res.stderr.length > 0);
  }
  const beforeBytes = fs.readFileSync(original);
  const res = runCli([original, edited, '-o', original]);
  assert.equal(res.status, 1);
  assert.ok(res.stderr.length > 0);
  assert.deepEqual(fs.readFileSync(original), beforeBytes);
});

test('CLI JPEG header file gives JPEG message', () => {
  const jpeg = path.join(tmpDir, 'fake.jpg');
  fs.writeFileSync(jpeg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]));
  const res = runCli([jpeg, path.join(fixtures, '04-sneaker-edited.png'), '-o', path.join(tmpDir, 'j.png')]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /JPEG/);
});

test('CLI missing file exits 1 and names that file', () => {
  const missing = path.join(tmpDir, 'does-not-exist.png');
  const res = runCli([missing, path.join(fixtures, '04-sneaker-edited.png'), '-o', path.join(tmpDir, 'm.png')]);
  assert.equal(res.status, 1);
  assert.ok(res.stderr.includes(missing), res.stderr);
});

test('CLI unrelated synthetic photos exit 2, write no output, --json refusal', () => {
  const a = path.join(tmpDir, 'unrelated-a.png');
  const b = path.join(tmpDir, 'unrelated-b.png');
  const out = path.join(tmpDir, 'unrelated-out.png');
  fs.writeFileSync(a, encodePng(makePhoto(128, 128, 1)));
  fs.writeFileSync(b, encodePng(makePhoto(128, 128, 2)));
  const res = runCli([a, b, '-o', out, '--json']);
  assert.equal(res.status, 2, res.stderr);
  assert.equal(fs.existsSync(out), false);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.refusal && typeof report.refusal.code === 'string');
});

test('CLI mask only: exit 0, mask exists, no other file, JSON output null', () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'mask-only-'));
  const maskPath = path.join(dir, 'mask.png');
  const res = runCli([path.join(fixtures, '04-sneaker-original.png'), path.join(fixtures, '04-sneaker-edited.png'), '--mask', maskPath, '--json']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(maskPath), true);
  assert.deepEqual(fs.readdirSync(dir), ['mask.png']);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.output, null);
});

test('CLI -o x.jpg, empty --feather, missing file messages', () => {
  const original = path.join(fixtures, '04-sneaker-original.png');
  const edited = path.join(fixtures, '04-sneaker-edited.png');
  const jpg = runCli([original, edited, '-o', path.join(tmpDir, 'x.jpg')]);
  assert.equal(jpg.status, 1);
  assert.match(jpg.stderr, /\.png/);
  const feather = runCli([original, edited, '-o', path.join(tmpDir, 'f.png'), '--feather', '']);
  assert.equal(feather.status, 1);
  const missing = path.join(tmpDir, 'no-such-file.png');
  const res = runCli([missing, edited, '-o', path.join(tmpDir, 'm2.png')]);
  assert.equal(res.status, 1);
  assert.ok(res.stderr.includes('no such file'), res.stderr);
  assert.ok(!res.stderr.includes('ENOENT'), res.stderr);
});

test('CLI 1x1 identical PNGs exit 0 and output pixel equals input', () => {
  const data = new Uint8ClampedArray([10, 20, 30, 255]);
  const a = path.join(tmpDir, 'one-a.png');
  const b = path.join(tmpDir, 'one-b.png');
  const out = path.join(tmpDir, 'one-out.png');
  fs.writeFileSync(a, encodePng({ width: 1, height: 1, data }));
  fs.writeFileSync(b, encodePng({ width: 1, height: 1, data }));
  const res = runCli([a, b, '-o', out]);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(decodePng(fs.readFileSync(out)).data, data);
});

test('CLI grey original: mask-0 pixels equal grey original', () => {
  const width = 200, height = 160;
  const photo = makePhoto(width, height, 5);
  const greyData = new Uint8Array(width * height);
  for (let p = 0; p < width * height; p++) {
    greyData[p] = Math.round((photo.data[p * 4] * 299 + photo.data[p * 4 + 1] * 587 + photo.data[p * 4 + 2] * 114) / 1000);
  }
  const originalPath = path.join(tmpDir, 'grey-original.png');
  const editedPath = path.join(tmpDir, 'grey-edited.png');
  const out = path.join(tmpDir, 'grey-out.png');
  const maskPath = path.join(tmpDir, 'grey-mask.png');
  fs.writeFileSync(originalPath, buildPng({ width, height, data: greyData, colorType: 0 }));
  const editedData = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    editedData[p * 4] = editedData[p * 4 + 1] = editedData[p * 4 + 2] = greyData[p];
    editedData[p * 4 + 3] = 255;
  }
  for (let y = 50; y < 100; y++) {
    for (let x = 50; x < 110; x++) {
      const d = (y * width + x) * 4;
      editedData[d] = editedData[d + 1] = editedData[d + 2] = 255;
      editedData[d + 3] = 255;
    }
  }
  fs.writeFileSync(editedPath, encodePng({ width, height, data: editedData }));
  const res = runCli([originalPath, editedPath, '-o', out, '--mask', maskPath]);
  assert.equal(res.status, 0, res.stderr);
  const original = decodePng(fs.readFileSync(originalPath));
  const output = decodePng(fs.readFileSync(out));
  const mask = decodePng(fs.readFileSync(maskPath));
  for (let p = 0; p < width * height; p++) {
    if (mask.data[p * 4] === 0) {
      for (let c = 0; c < 4; c++) assert.equal(output.data[p * 4 + c], original.data[p * 4 + c], `pixel ${p} channel ${c}`);
    }
  }
});

// --- Real pairs ---

const REAL = [
  ['01-mug', [200, 245, 310, 372], 88],
  ['02-painting', [160, 90, 268, 212], 86],
  ['03-bicycle', [330, 300, 432, 470], 86],
  ['04-sneaker', [345, 348, 415, 385], 95],
  ['05-jacket', [100, 320, 180, 500], 70],
  ['06-sign', [185, 150, 345, 195], 93],
];

function maskedFraction(mask, width, box) {
  const [x0, y0, x1, y1] = box;
  let total = 0, hit = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { total++; if (mask[y * width + x] > 0) hit++; }
  return hit / total;
}

for (const [name, box, minExact] of REAL) {
  test(`real pair ${name}`, () => {
    const original = decodePng(fs.readFileSync(path.join(fixtures, `${name}-original.png`)));
    const edited = decodePng(fs.readFileSync(path.join(fixtures, `${name}-edited.png`)));
    assert.equal(original.width, 512);
    assert.equal(original.height, 512);
    const analysis = analyze(original, edited);
    assert.equal(analysis.refusal, null, analysis.refusal?.message);
    const result = composite(analysis);
    const largest = [...result.regions].sort((a, b) => b.area - a.area)[0];
    assert.ok(largest, 'expected at least one region');
    const [x0, y0, x1, y1] = box;
    assert.ok(largest.bbox.x <= x0 && largest.bbox.y <= y0, `bbox ${JSON.stringify(largest.bbox)} does not contain ${box}`);
    assert.ok(largest.bbox.x + largest.bbox.width >= x1 && largest.bbox.y + largest.bbox.height >= y1, `bbox ${JSON.stringify(largest.bbox)} does not contain ${box}`);
    assert.ok(maskedFraction(result.mask, original.width, box) >= 0.9, 'edit box not mostly masked');
    assert.ok(result.stats.exactPercent >= minExact, `exactPercent ${result.stats.exactPercent} < ${minExact}`);
    for (let p = 0; p < result.mask.length; p++) {
      if (result.mask[p] === 0) {
        for (let c = 0; c < 4; c++) assert.equal(result.image.data[p * 4 + c], original.data[p * 4 + c], `mask-0 pixel ${p} channel ${c}`);
      }
    }
  });
}

test('real pair 05-jacket: redrawn face is put back', () => {
  const original = decodePng(fs.readFileSync(path.join(fixtures, '05-jacket-original.png')));
  const edited = decodePng(fs.readFileSync(path.join(fixtures, '05-jacket-edited.png')));
  const analysis = analyze(original, edited);
  assert.equal(analysis.refusal, null, analysis.refusal?.message);
  const result = composite(analysis);
  assert.ok(maskedFraction(result.mask, original.width, [215, 120, 290, 190]) <= 0.05, 'face box too masked');
});
