import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkImage,
  flattenAlpha,
  downsampleImage,
  boxBlur,
  transformAtScale,
  transformFromScale,
  luma,
} from '../src/core/image.js';
import { warpImage, coverage } from '../src/core/warp.js';
import { align } from '../src/core/align.js';
import { makePhoto, distort } from './helpers/synthetic.js';

function approx(actual, expected, tolerance, message) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message ?? 'value'}: expected ${expected} ± ${tolerance}, got ${actual}`,
  );
}

function makeImage(width, height, fill) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = fill(x, y);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  }
  return { width, height, data };
}

function cubicKernel(distance) {
  if (distance < 1) return 1.5 * distance ** 3 - 2.5 * distance ** 2 + 1;
  if (distance < 2) return -0.5 * distance ** 3 + 2.5 * distance ** 2 - 4 * distance + 2;
  return 0;
}

// Brute-force Catmull-Rom sampler, independent of warp.js internals.
function bruteWarp(source, transform, width, height) {
  const out = new Uint8ClampedArray(width * height * 4);
  const clampIndex = (i, max) => (i < 0 ? 0 : i > max ? max : i);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = transform.a * x + transform.b * y + transform.c;
      const v = transform.d * x + transform.e * y + transform.f;
      const bx = Math.floor(u);
      const by = Math.floor(v);
      const fx = u - bx;
      const fy = v - by;
      const wx = [-1, 0, 1, 2].map((k) => cubicKernel(Math.abs(fx - k)));
      const wy = [-1, 0, 1, 2].map((k) => cubicKernel(Math.abs(fy - k)));
      const dst = (y * width + x) * 4;
      for (let ch = 0; ch < 4; ch++) {
        let acc = 0;
        for (let j = 0; j < 4; j++) {
          for (let k = 0; k < 4; k++) {
            const src = (clampIndex(by - 1 + j, source.height - 1) * source.width +
              clampIndex(bx - 1 + k, source.width - 1)) * 4 + ch;
            acc += wx[k] * wy[j] * source.data[src];
          }
        }
        out[dst + ch] = Math.min(255, Math.max(0, Math.round(acc)));
      }
    }
  }
  return { width, height, data: out };
}

function assertImagesClose(actual, expected, tolerance, message) {
  assert.equal(actual.width, expected.width, message);
  assert.equal(actual.height, expected.height, message);
  for (let i = 0; i < actual.data.length; i++) {
    assert.ok(
      Math.abs(actual.data[i] - expected.data[i]) <= tolerance,
      `${message ?? 'image'} byte ${i}: expected ${expected.data[i]} ± ${tolerance}, got ${actual.data[i]}`,
    );
  }
}

// --- image.js ---

test('checkImage rejects wrong length and names the picture', () => {
  const bad = { width: 2, height: 2, data: new Uint8ClampedArray(15) };
  assert.throws(() => checkImage(bad, 'edited'), /edited\.data length/);
});

test('checkImage rejects zero size and names the picture', () => {
  const bad = { width: 0, height: 2, data: new Uint8ClampedArray(0) };
  assert.throws(() => checkImage(bad, 'original'), /original\.width/);
});

test('flattenAlpha returns the same object when opaque', () => {
  const image = makeImage(2, 2, () => [10, 20, 30, 255]);
  assert.equal(flattenAlpha(image), image);
});

test('flattenAlpha composites over white', () => {
  const image = makeImage(2, 1, (x) =>
    x === 0 ? [10, 20, 30, 0] : [100, 50, 200, 128],
  );
  const out = flattenAlpha(image);
  assert.notEqual(out, image);
  assert.deepEqual([...out.data.slice(0, 4)], [255, 255, 255, 255]);
  // (100*128 + 255*127)/255 = 177.19..., (50*128 + 255*127)/255 = 152.09...,
  // (200*128 + 255*127)/255 = 227.19...
  assert.deepEqual([...out.data.slice(4, 8)], [177, 152, 227, 255]);
});

test('downsampleImage factor 2 on 3x3 averages partial edge blocks', () => {
  // R = 10 * pixel index (row-major), G/B/A constant.
  const image = makeImage(3, 3, (x, y) => [10 * (y * 3 + x), 100, 200, 255]);
  const out = downsampleImage(image, 2);
  assert.equal(out.width, 2);
  assert.equal(out.height, 2);
  // (0,0): (0+10+30+40)/4 = 20; (1,0): (20+50)/2 = 35;
  // (0,1): (60+70)/2 = 65; (1,1): 80 alone.
  assert.deepEqual(
    [out.data[0], out.data[4], out.data[8], out.data[12]],
    [20, 35, 65, 80],
  );
  for (let i = 0; i < out.data.length; i += 4) {
    assert.deepEqual([...out.data.slice(i, i + 4)].slice(1), [100, 200, 255]);
  }
});

test('boxBlur equals a brute-force normalised box mean', () => {
  let state = 12345;
  const rand = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  const width = 13;
  const height = 9;
  const data = new Float32Array(width * height);
  for (let i = 0; i < data.length; i++) data[i] = rand() * 255;
  const plane = { width, height, data };
  for (const radius of [1, 4]) {
    const blurred = boxBlur(plane, radius);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sum = 0;
        let count = 0;
        for (let yy = Math.max(0, y - radius); yy <= Math.min(height - 1, y + radius); yy++) {
          for (let xx = Math.max(0, x - radius); xx <= Math.min(width - 1, x + radius); xx++) {
            sum += data[yy * width + xx];
            count++;
          }
        }
        approx(blurred.data[y * width + x], sum / count, 1e-3, `radius ${radius} at ${x},${y}`);
      }
    }
  }
});

test('transformFromScale inverts transformAtScale', () => {
  const t = { a: 1.2, b: 0.1, c: 5, d: -0.05, e: 0.9, f: -3 };
  for (const [originalFactor, editFactor] of [[4, 2], [2, 4]]) {
    const back = transformFromScale(
      transformAtScale(t, originalFactor, editFactor),
      originalFactor,
      editFactor,
    );
    for (const key of ['a', 'b', 'c', 'd', 'e', 'f']) {
      approx(back[key], t[key], 1e-9, `${key} for ${originalFactor}/${editFactor}`);
    }
  }
});

test('identity at scale 1 stays identity at equal factors', () => {
  const identity = { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0 };
  for (const factor of [2, 3, 4]) {
    assert.deepEqual(transformAtScale(identity, factor, factor), identity);
  }
});

// --- warp.js ---

test('warpImage identity returns equal bytes in a new buffer', () => {
  const image = makePhoto(20, 15, 5);
  const out = warpImage(image, { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0 }, 20, 15);
  assert.notEqual(out.data, image.data);
  assert.deepEqual(out.data, image.data);
});

test('warpImage integer shift copies pixels exactly in the interior', () => {
  const image = makePhoto(30, 25, 6);
  const out = warpImage(image, { a: 1, b: 0, c: 3, d: 0, e: 1, f: -2 }, 30, 25);
  for (let y = 2; y < 25; y++) {
    for (let x = 0; x < 27; x++) {
      for (let ch = 0; ch < 4; ch++) {
        assert.equal(
          out.data[(y * 30 + x) * 4 + ch],
          image.data[((y - 2) * 30 + x + 3) * 4 + ch],
          `at ${x},${y} channel ${ch}`,
        );
      }
    }
  }
});

test('warpImage general path matches a brute-force Catmull-Rom sampler', () => {
  const image = makePhoto(60, 50, 8);
  const theta = 0.0005;
  const cx = (60 - 1) / 2;
  const cy = (50 - 1) / 2;
  const a = Math.cos(theta);
  const b = -Math.sin(theta);
  const d = Math.sin(theta);
  const e = Math.cos(theta);
  const transform = { a, b, c: cx - (a * cx + b * cy), d, e, f: cy - (d * cx + e * cy) };
  assertImagesClose(warpImage(image, transform, 60, 50), bruteWarp(image, transform, 60, 50), 2, 'rotation');
});

test('warpImage separable path matches a brute-force Catmull-Rom sampler', () => {
  const image = makePhoto(60, 50, 9);
  const cx = (60 - 1) / 2;
  const cy = (50 - 1) / 2;
  const transform = { a: 1.03, b: 0, c: cx - 1.03 * cx, d: 0, e: 1.03, f: cy - 1.03 * cy };
  assertImagesClose(warpImage(image, transform, 60, 50), bruteWarp(image, transform, 60, 50), 2, 'scale 1.03');
});

test('coverage identity is all valid at factor 1', () => {
  const { valid, percent } = coverage({ a: 1, b: 0, c: 0, d: 0, e: 1, f: 0 }, 40, 30, 40, 30, 1);
  assert.equal(valid.length, 40 * 30);
  assert.ok(valid.every((v) => v === 1));
  assert.equal(percent, 100);
});

test('coverage identity is all valid at factor 3 for a non-multiple size', () => {
  const { valid, percent } = coverage({ a: 1, b: 0, c: 0, d: 0, e: 1, f: 0 }, 10, 7, 10, 7, 3);
  assert.equal(valid.length, Math.ceil(10 / 3) * Math.ceil(7 / 3));
  assert.ok(valid.every((v) => v === 1));
  assert.equal(percent, 100);
});

test('coverage 40 px shift leaves about 40 columns invalid on the left', () => {
  const { valid } = coverage({ a: 1, b: 0, c: -40, d: 0, e: 1, f: 0 }, 100, 10, 100, 10, 1);
  let invalid = 0;
  for (let y = 0; y < 10; y++) {
    for (let x = 0; x < 100; x++) {
      const v = valid[y * 100 + x];
      if (x < 38) assert.equal(v, 0, `expected invalid at ${x},${y}`);
      if (x >= 42) assert.equal(v, 1, `expected valid at ${x},${y}`);
      if (v === 0) invalid++;
    }
  }
  assert.ok(invalid >= 380 && invalid <= 420, `invalid count ${invalid}, expected about 400`);
});

// --- align.js ---

const WIDTH = 600;
const HEIGHT = 800;
const CX = (WIDTH - 1) / 2;
const CY = (HEIGHT - 1) / 2;

function truePosition(x, y, { shiftX = 0, shiftY = 0, scale = 1, outWidth = WIDTH, outHeight = HEIGHT }) {
  const xFull = (x - CX) * scale + CX + shiftX;
  const yFull = (y - CY) * scale + CY + shiftY;
  return {
    u: (xFull + 0.5) * (outWidth / WIDTH) - 0.5,
    v: (yFull + 0.5) * (outHeight / HEIGHT) - 0.5,
  };
}

test('align recovers known shifts, scales and output sizes', () => {
  const photo = makePhoto(WIDTH, HEIGHT, 3);
  const original = luma(photo);
  const cases = [
    { shiftX: 40, shiftY: -33 },
    { shiftX: -40, shiftY: 25, scale: 1.03 },
    { shiftX: 12.5, shiftY: 0, scale: 0.97 },
    { shiftX: 0, shiftY: 0, scale: 1.02, outWidth: 520, outHeight: 694 },
    { shiftX: 0, shiftY: 0, scale: 1, outWidth: 1200, outHeight: 1600 },
  ];
  for (const options of cases) {
    const edited = distort(photo, { ...options, gain: 1.08, offset: -6, noise: 4, blockiness: 4 });
    const result = align(original, luma(edited));
    assert.ok(result.score > 0.9, `score ${result.score} for ${JSON.stringify(options)}`);
    const tolX = 0.4 * Math.max(1, (options.outWidth ?? WIDTH) / WIDTH);
    const tolY = 0.4 * Math.max(1, (options.outHeight ?? HEIGHT) / HEIGHT);
    for (const [x, y] of [[0.1 * WIDTH, 0.1 * HEIGHT], [0.9 * WIDTH, 0.1 * HEIGHT], [0.1 * WIDTH, 0.9 * HEIGHT], [0.9 * WIDTH, 0.9 * HEIGHT]]) {
      const expected = truePosition(x, y, options);
      const u = result.transform.a * x + result.transform.b * y + result.transform.c;
      const v = result.transform.d * x + result.transform.e * y + result.transform.f;
      approx(u, expected.u, tolX, `u at ${x},${y} for ${JSON.stringify(options)}`);
      approx(v, expected.v, tolY, `v at ${x},${y} for ${JSON.stringify(options)}`);
    }
  }
});

test('align identical images gives exactly the identity and score 1', () => {
  const photo = makePhoto(WIDTH, HEIGHT, 3);
  const result = align(luma(photo), luma(photo));
  assert.deepEqual(result.transform, { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0 });
  assert.equal(result.score, 1);
});

test('align different photos score below 0.2', () => {
  const result = align(luma(makePhoto(WIDTH, HEIGHT, 1)), luma(makePhoto(WIDTH, HEIGHT, 2)));
  assert.ok(result.score < 0.2, `score ${result.score}`);
});

test('align flat grey image against itself scores 1', () => {
  const grey = makeImage(100, 80, () => [128, 128, 128, 255]);
  assert.equal(align(luma(grey), luma(grey)).score, 1);
});

test('align cropped central edit recovers the crop offset', () => {
  const photo = makePhoto(WIDTH, HEIGHT, 3);
  const crop = { width: 600, height: 600, data: photo.data.slice(100 * WIDTH * 4, 700 * WIDTH * 4) };
  const result = align(luma(photo), luma(crop));
  approx(result.transform.a, 1, 0.002, 'a');
  approx(result.transform.b, 0, 0.002, 'b');
  approx(result.transform.c, 0, 0.4, 'c');
  approx(result.transform.d, 0, 0.002, 'd');
  approx(result.transform.e, 1, 0.002, 'e');
  approx(result.transform.f, -100, 0.4, 'f');
});
