import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, composite } from '../src/core/index.js';
import {
  makePhoto,
  drawEdit,
  defaultShapes,
  distort,
  maskStats,
} from './helpers/synthetic.js';

const W = 700;
const H = 900;

const EVERYTHING = {
  shiftX: 40,
  shiftY: 25,
  scale: 1.03,
  gain: 1.08,
  offset: -8,
  noise: 4,
  blockiness: 4,
};

const CASES = [
  { name: 'no distortion', options: {} },
  { name: 'shift 40/-40 with noise 3', options: { shiftX: 40, shiftY: -40, noise: 3 } },
  { name: 'scale 1.03 and shift -25/18', options: { scale: 1.03, shiftX: -25, shiftY: 18 } },
  { name: 'scale 0.97, gain 1.12, offset -10', options: { scale: 0.97, gain: 1.12, offset: -10 } },
  {
    name: 'gain 0.88, offset 14, blockiness 5, noise 4',
    options: { gain: 0.88, offset: 14, blockiness: 5, noise: 4 },
  },
  { name: 'everything together', options: EVERYTHING },
  {
    name: 'smaller output size (75%) with shift 10/10',
    options: { outWidth: Math.round(W * 0.75), outHeight: Math.round(H * 0.75), shiftX: 10, shiftY: 10 },
  },
  {
    name: 'half-size output with everything',
    options: { ...EVERYTHING, outWidth: W / 2, outHeight: H / 2 },
  },
  { name: 'large 1500x2000 with everything', width: 1500, height: 2000, options: EVERYTHING },
];

const cache = new Map();

function buildCase(key, width, height, seed, distortOptions) {
  if (cache.has(key)) return cache.get(key);
  const photo = makePhoto(width, height, seed);
  const originalCopy = new Uint8ClampedArray(photo.data);
  const edit = drawEdit(photo, defaultShapes(width, height));
  const edited = distort(edit.image, distortOptions);
  const analysis = analyze(photo, edited);
  const entry = { photo, originalCopy, edit, edited, analysis, width, height };
  cache.set(key, entry);
  return entry;
}

function caseEntry(index) {
  const c = CASES[index];
  return buildCase(
    c.name,
    c.width ?? W,
    c.height ?? H,
    11 + index * 7,
    c.options,
  );
}

function everythingEntry() {
  return caseEntry(CASES.findIndex((c) => c.name === 'everything together'));
}

function pixelAt(image, x, y) {
  const i = (y * image.width + x) * 4;
  return [image.data[i], image.data[i + 1], image.data[i + 2], image.data[i + 3]];
}

function assertPixelEqual(actual, expected, message) {
  assert.deepEqual([...actual], [...expected], message);
}

function countMaskPositive(mask) {
  let n = 0;
  for (const v of mask) if (v > 0) n++;
  return n;
}

function regionContaining(regions, x, y) {
  return regions.find(
    (r) => x >= r.bbox.x && x < r.bbox.x + r.bbox.width && y >= r.bbox.y && y < r.bbox.y + r.bbox.height,
  );
}

for (let index = 0; index < CASES.length; index++) {
  test(`analyze/composite: ${CASES[index].name}`, () => {
    const { analysis, edit } = caseEntry(index);
    assert.equal(analysis.refusal, null, `unexpected refusal: ${JSON.stringify(analysis.refusal)}`);
    const result = composite(analysis, { feather: 0 });
    const { caught, spill } = maskStats(result.mask, edit.mask);
    assert.ok(caught >= 0.99, `caught ${caught} < 0.99`);
    assert.ok(spill <= 0.02, `spill ${spill} > 0.02`);
  });
}

test('exactness at default feather on the everything case', () => {
  const { photo, originalCopy, analysis, width, height } = everythingEntry();
  const result = composite(analysis);

  for (let i = 0; i < result.mask.length; i++) {
    if (result.mask[i] === 0) {
      assertPixelEqual(pixelAt(result.image, i % width, Math.floor(i / width)), pixelAt(photo, i % width, Math.floor(i / width)));
    }
  }

  // Pixels far from every shape bounding box must be byte-identical,
  // regardless of what the reported mask says.
  const boxes = defaultShapes(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let far = true;
      for (const box of boxes) {
        const dx = Math.max(box.x - x, 0, x - (box.x + box.width - 1));
        const dy = Math.max(box.y - y, 0, y - (box.y + box.height - 1));
        if (Math.hypot(dx, dy) <= 40) { far = false; break; }
      }
      if (far) assertPixelEqual(pixelAt(result.image, x, y), pixelAt(photo, x, y));
    }
  }

  let exact = 0;
  for (let i = 0; i < result.mask.length; i++) {
    if (result.image.data[i * 4] === photo.data[i * 4] &&
        result.image.data[i * 4 + 1] === photo.data[i * 4 + 1] &&
        result.image.data[i * 4 + 2] === photo.data[i * 4 + 2] &&
        result.image.data[i * 4 + 3] === photo.data[i * 4 + 3]) exact++;
  }
  const expectedExactPercent = (exact / result.mask.length) * 100;
  assert.ok(Math.abs(result.stats.exactPercent - expectedExactPercent) < 1e-9,
    `exactPercent ${result.stats.exactPercent} != ${expectedExactPercent}`);
  assert.ok(result.stats.exactPercent > 85, `exactPercent ${result.stats.exactPercent} <= 85`);

  assert.deepEqual(photo.data, originalCopy, 'original data was mutated');
});

test('colour inside the edit survives', () => {
  const { edit, analysis, width, height } = everythingEntry();
  const result = composite(analysis);
  const red = defaultShapes(width, height)[0];
  const cx = Math.round(red.x + red.width / 2);
  const cy = Math.round(red.y + red.height / 2);
  const got = pixelAt(result.image, cx, cy);
  const want = pixelAt(edit.image, cx, cy);
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(got[c] - want[c]) <= 25, `channel ${c}: got ${got[c]}, want ${want[c]} ± 25`);
  }
});

test('disabling the red region restores the original there and keeps the blue one', () => {
  const { photo, analysis, width, height } = everythingEntry();
  const shapes = defaultShapes(width, height);
  const red = shapes[0];
  const blue = shapes[1];
  const redCentre = { x: Math.round(red.x + red.width / 2), y: Math.round(red.y + red.height / 2) };
  const blueCentre = { x: Math.round(blue.x + blue.width / 2), y: Math.round(blue.y + blue.height / 2) };

  const redRegion = regionContaining(analysis.regions, redCentre.x, redCentre.y);
  assert.ok(redRegion, 'no region contains the red centre');
  // The red region is the larger one.
  assert.equal(analysis.regions[0].id, redRegion.id);

  const result = composite(analysis, { disabledRegions: [redRegion.id] });
  assertPixelEqual(pixelAt(result.image, redCentre.x, redCentre.y), pixelAt(photo, redCentre.x, redCentre.y));
  assert.ok(result.mask[blueCentre.y * width + blueCentre.x] > 0, 'blue region was disabled too');

  const again = composite(analysis, { disabledRegions: [redRegion.id] });
  assert.deepEqual(again.regions.map((r) => r.id), result.regions.map((r) => r.id), 'region ids not stable');
});

test('sensitivity 0 gives no more mask than 100', () => {
  const { analysis } = everythingEntry();
  const low = composite(analysis, { sensitivity: 0, feather: 0 });
  const high = composite(analysis, { sensitivity: 100, feather: 0 });
  assert.ok(countMaskPositive(low.mask) <= countMaskPositive(high.mask));
});

test('paint 2 over everything gives exactPercent 100', () => {
  const { analysis } = everythingEntry();
  const paint = new Uint8Array(analysis.diff.width * analysis.diff.height).fill(2);
  const result = composite(analysis, { paint });
  assert.equal(result.stats.exactPercent, 100);
});

test('paint 1 on an untouched corner block makes mask 255 there', () => {
  const { analysis } = everythingEntry();
  const { width, height } = analysis.diff;
  const paint = new Uint8Array(width * height);
  const block = 10;
  for (let y = 0; y < block; y++) {
    for (let x = 0; x < block; x++) paint[y * width + x] = 1;
  }
  const result = composite(analysis, { paint });
  for (let y = 0; y < block * analysis.factor; y++) {
    for (let x = 0; x < block * analysis.factor; x++) {
      assert.equal(result.mask[y * analysis.width + x], 255, `mask at ${x},${y}`);
    }
  }
});

test('composite twice with the same options gives equal bytes and different buffers', () => {
  const { analysis } = everythingEntry();
  const first = composite(analysis, { sensitivity: 60, feather: 3 });
  const second = composite(analysis, { sensitivity: 60, feather: 3 });
  assert.notEqual(first.image.data, second.image.data);
  assert.notEqual(first.mask, second.mask);
  assert.deepEqual(first.image.data, second.image.data);
  assert.deepEqual(first.mask, second.mask);
});

test('invalid options throw RangeError', () => {
  const { analysis } = everythingEntry();
  assert.throws(() => composite(analysis, { sensitivity: 101 }), RangeError);
  assert.throws(() => composite(analysis, { feather: -1 }), RangeError);
  assert.throws(() => composite(analysis, { paint: new Uint8Array(3) }), RangeError);
});

test('refusal: inverted image is a global edit or cannot align', () => {
  const photo = makePhoto(W, H, 21);
  const data = new Uint8ClampedArray(photo.data);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 255 - data[i];
    data[i + 1] = 255 - data[i + 1];
    data[i + 2] = 255 - data[i + 2];
  }
  const analysis = analyze(photo, { width: W, height: H, data });
  assert.ok(analysis.refusal, 'expected a refusal');
  assert.ok(['global-edit', 'cannot-align'].includes(analysis.refusal.code), analysis.refusal.code);
  assert.throws(() => composite(analysis));
});

test('refusal: strong relight is a global edit', () => {
  const photo = makePhoto(W, H, 22);
  const edited = distort(photo, { gain: 0.4, offset: 0 });
  const analysis = analyze(photo, edited);
  assert.equal(analysis.refusal?.code, 'global-edit');
  assert.throws(() => composite(analysis));
});

test('refusal: a milder relight with no local change is a global edit too', () => {
  const photo = makePhoto(W, H, 22);
  assert.equal(analyze(photo, distort(photo, { gain: 0.75 })).refusal?.code, 'global-edit');
});

test('refusal: two unrelated photos cannot align', () => {
  const analysis = analyze(makePhoto(W, H, 23), makePhoto(W, H, 999));
  assert.equal(analysis.refusal?.code, 'cannot-align');
  assert.throws(() => composite(analysis));
});

test('refusal: 75% of the frame painted over with another photo', () => {
  const photo = makePhoto(W, H, 24);
  const other = makePhoto(W, H, 25);
  const data = new Uint8ClampedArray(photo.data);
  const cut = Math.floor(W * 0.75);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < cut; x++) {
      const i = (y * W + x) * 4;
      data[i] = other.data[i];
      data[i + 1] = other.data[i + 1];
      data[i + 2] = other.data[i + 2];
      data[i + 3] = other.data[i + 3];
    }
  }
  const analysis = analyze(photo, { width: W, height: H, data });
  assert.ok(analysis.refusal, 'expected a refusal');
  assert.throws(() => composite(analysis));
});

test('identical images: no regions, no-change warning, exactPercent 100', () => {
  const photo = makePhoto(W, H, 31);
  const copy = { width: W, height: H, data: new Uint8ClampedArray(photo.data) };
  const analysis = analyze(photo, copy);
  assert.equal(analysis.refusal, null);
  assert.equal(analysis.regions.length, 0);
  assert.ok(analysis.warnings.some((w) => w.code === 'no-change'));
  assert.equal(composite(analysis).stats.exactPercent, 100);
});

test('half-size edit gives the low-resolution-edit warning', () => {
  const photo = makePhoto(W, H, 32);
  const edited = distort(photo, { outWidth: Math.round(W / 2), outHeight: Math.round(H / 2) });
  const analysis = analyze(photo, edited);
  assert.equal(analysis.refusal, null);
  assert.ok(analysis.warnings.some((w) => w.code === 'low-resolution-edit'));
});

test('shift of 60 px on 700 px width gives partial-coverage', () => {
  const photo = makePhoto(W, H, 33);
  const edited = distort(photo, { shiftX: 60 });
  const analysis = analyze(photo, edited);
  assert.equal(analysis.refusal, null);
  assert.ok(analysis.warnings.some((w) => w.code === 'partial-coverage'));
});

test('transparency: alpha 0 corners stay byte for byte', () => {
  const photo = makePhoto(W, H, 34);
  const corner = 20;
  for (const [x0, y0] of [[0, 0], [W - corner, H - corner]]) {
    for (let y = y0; y < y0 + corner; y++) {
      for (let x = x0; x < x0 + corner; x++) photo.data[(y * W + x) * 4 + 3] = 0;
    }
  }
  const edited = drawEdit(photo, defaultShapes(W, H)).image;
  const analysis = analyze(photo, edited);
  assert.equal(analysis.refusal, null);
  const result = composite(analysis);
  for (const [x0, y0] of [[0, 0], [W - corner, H - corner]]) {
    for (let y = y0; y < y0 + corner; y++) {
      for (let x = x0; x < x0 + corner; x++) {
        assertPixelEqual(pixelAt(result.image, x, y), pixelAt(photo, x, y));
      }
    }
  }
});

function makeRandom(width, height, seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i++) data[i] = Math.floor(next() * 256);
  return { width, height, data };
}

test('tiny and very narrow images do not throw in analyze', () => {
  for (const [width, height] of [[1, 1], [5, 7], [4000, 1], [3, 5000], [6000, 40]]) {
    const photo = makeRandom(width, height, 41 + width);
    const edited = makeRandom(width, height, 51 + height);
    const analysis = analyze(photo, edited);
    if (!analysis.refusal) {
      const result = composite(analysis);
      assert.equal(result.image.width, width);
      assert.equal(result.image.height, height);
    }
  }
});
