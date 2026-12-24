import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitColor, applyColor } from '../src/core/color.js';
import { differenceMap } from '../src/core/diff.js';
import { driftField, applyDrift } from '../src/core/drift.js';
import { chamfer, dilate, erode, fillHoles, findRegions, changeThreshold } from '../src/core/regions.js';
import { buildAlpha, blend } from '../src/core/composite.js';
import { makePhoto, distort, drawEdit } from './helpers/synthetic.js';

function img(width, height, fill) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = fill(x, y);
      const i = (y * width + x) * 4;
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

function copy(image) {
  return { width: image.width, height: image.height, data: new Uint8ClampedArray(image.data) };
}

function allValid(width, height) {
  return new Uint8Array(width * height).fill(1);
}

function meanAbsError(a, b, skip = null) {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    if (skip && skip[i / 4]) continue;
    for (let c = 0; c < 3; c++) {
      sum += Math.abs(a.data[i + c] - b.data[i + c]);
      n++;
    }
  }
  return sum / n;
}

function plane(width, height, value) {
  return { width, height, data: new Float32Array(width * height).fill(value) };
}

function blockDiff(width, height, blocks, value = 30, background = 0.5) {
  const d = plane(width, height, background);
  for (const [x, y, w, h] of blocks) {
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) d.data[yy * width + xx] = value;
    }
  }
  return d;
}

// ---------- color.js ----------

test('fitColor recovers a known gain/offset', () => {
  const original = makePhoto(120, 90, 3);
  const edited = distort(original, { gain: 0.9, offset: 12 });
  const fit = fitColor(original, edited, allValid(120, 90));
  const corrected = copy(edited);
  applyColor(corrected, fit);
  assert.ok(meanAbsError(corrected, original) < 1.5);
});

test('fitColor ignores a large solid-red paint in the edit', () => {
  const original = makePhoto(120, 90, 4);
  const distorted = distort(original, { gain: 0.9, offset: 12 });
  const { image: edited, mask } = drawEdit(distorted, [
    { type: 'rect', x: 0, y: 0, width: 42, height: 90, color: [210, 30, 40] },
  ]);
  const fit = fitColor(original, edited, allValid(120, 90));
  const corrected = copy(edited);
  applyColor(corrected, fit);
  assert.ok(meanAbsError(corrected, original, mask) < 2.5);
});

test('fitColor undoes a saturation change', () => {
  const original = makePhoto(100, 80, 5);
  const edited = copy(original);
  for (let i = 0; i < edited.data.length; i += 4) {
    const grey = (edited.data[i] + edited.data[i + 1] + edited.data[i + 2]) / 3;
    for (let c = 0; c < 3; c++) edited.data[i + c] = Math.round(grey + 1.3 * (edited.data[i + c] - grey));
  }
  const fit = fitColor(original, edited, allValid(100, 80));
  applyColor(edited, fit);
  assert.ok(meanAbsError(edited, original) < 3);
});

test('applyColor with an identity fit leaves bytes alone', () => {
  const image = makePhoto(30, 20, 6);
  const before = new Uint8ClampedArray(image.data);
  const fit = {
    matrix: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]),
    curves: [new Float32Array(256), new Float32Array(256), new Float32Array(256)],
    inliers: 1,
    drift: 0,
  };
  applyColor(image, fit);
  assert.deepEqual(image.data, before);
});

test('fitColor on a flat image does not crash or give NaN', () => {
  const flat = img(20, 20, () => [128, 128, 128]);
  const fit = fitColor(flat, copy(flat), allValid(20, 20));
  assert.ok([...fit.matrix].every(Number.isFinite));
  assert.ok(fit.curves.every((c) => [...c].every(Number.isFinite)));
  assert.ok(Number.isFinite(fit.inliers) && Number.isFinite(fit.drift));
});

test('driftField + applyDrift removes a constant offset', () => {
  const original = makePhoto(64, 48, 7);
  const corrected = copy(original);
  for (let i = 0; i < corrected.data.length; i += 4) {
    corrected.data[i] -= 5; corrected.data[i + 1] -= 5; corrected.data[i + 2] -= 5;
  }
  const field = driftField(original, corrected, plane(64, 48, 0), allValid(64, 48), 10);
  applyDrift(corrected, field, 1);
  assert.ok(meanAbsError(corrected, original) < 0.6);
});

test('driftField with nothing valid is all zeros', () => {
  const original = makePhoto(32, 32, 8);
  const field = driftField(original, copy(original), plane(32, 32, 0), new Uint8Array(32 * 32), 10);
  assert.ok([...field.data].every((v) => v === 0));
});

// ---------- diff.js ----------

test('differenceMap of identical images is all zeros', () => {
  const photo = makePhoto(40, 30, 9);
  const d = differenceMap(photo, copy(photo), allValid(40, 30));
  assert.ok([...d.data].every((v) => v === 0));
});

test('differenceMap is 0 where valid is 0', () => {
  const a = img(20, 20, () => [200, 200, 200]);
  const b = img(20, 20, () => [20, 20, 20]);
  const valid = allValid(20, 20);
  valid[5 * 20 + 5] = 0;
  const d = differenceMap(a, b, valid);
  assert.equal(d.data[5 * 20 + 5], 0);
});

test('differenceMap tolerates a one-pixel shift', () => {
  const photo = makePhoto(80, 60, 10);
  const shifted = copy(photo);
  for (let y = 0; y < 60; y++) {
    for (let x = 1; x < 80; x++) {
      const src = (y * 80 + x - 1) * 4;
      const dst = (y * 80 + x) * 4;
      for (let c = 0; c < 4; c++) shifted.data[dst + c] = photo.data[src + c];
    }
  }
  const recoloured = copy(photo);
  for (let i = 0; i < recoloured.data.length; i += 4) {
    recoloured.data[i] = 255 - recoloured.data[i];
    recoloured.data[i + 1] = 255 - recoloured.data[i + 1];
    recoloured.data[i + 2] = 255 - recoloured.data[i + 2];
  }
  const mean = (d) => [...d.data].reduce((s, v) => s + v, 0) / d.data.length;
  const shiftMean = mean(differenceMap(photo, shifted, allValid(80, 60)));
  const recolourMean = mean(differenceMap(photo, recoloured, allValid(80, 60)));
  assert.ok(shiftMean < 0.4 * recolourMean, `${shiftMean} vs ${recolourMean}`);
});

test('differenceMap flags a removed 2px dark line', () => {
  const original = img(40, 30, (x) => (x === 20 || x === 21 ? [20, 20, 20] : [200, 200, 200]));
  const corrected = img(40, 30, () => [200, 200, 200]);
  const d = differenceMap(original, corrected, allValid(40, 30));
  assert.ok(d.data[15 * 40 + 20] > 8);
  assert.ok(d.data[15 * 40 + 21] > 8);
});

// ---------- regions.js ----------

test('chamfer gives 3 per straight step and 4 per diagonal', () => {
  const mask = new Uint8Array(25);
  mask[12] = 1;
  const dist = chamfer(mask, 5, 5);
  assert.equal(dist[12], 0);
  assert.equal(dist[13], 3);
  assert.equal(dist[17], 3);
  assert.equal(dist[18], 4);
  assert.equal(dist[14], 6);
  assert.equal(dist[8], 4);
  assert.equal(dist[24], 8);
});

test('chamfer invert measures distance to a 0', () => {
  const mask = new Uint8Array(25).fill(1);
  mask[12] = 0;
  const dist = chamfer(mask, 5, 5, true);
  assert.equal(dist[12], 0);
  assert.equal(dist[13], 3);
  assert.equal(dist[18], 4);
});

test('dilate then erode restores a filled rectangle', () => {
  const mask = new Uint8Array(20 * 20);
  for (let y = 5; y < 15; y++) for (let x = 5; x < 15; x++) mask[y * 20 + x] = 1;
  assert.deepEqual(erode(dilate(mask, 20, 20, 2), 20, 20, 2), mask);
});

test('fillHoles fills a small hole and leaves a large one', () => {
  const small = new Uint8Array(20 * 20).fill(1);
  small[10 * 20 + 10] = 0; small[10 * 20 + 11] = 0;
  small[11 * 20 + 10] = 0; small[11 * 20 + 11] = 0;
  fillHoles(small, 20, 20, 10);
  assert.ok([...small].every((v) => v === 1));

  const large = new Uint8Array(20 * 20).fill(1);
  for (let y = 8; y < 13; y++) for (let x = 8; x < 13; x++) large[y * 20 + x] = 0;
  fillHoles(large, 20, 20, 10);
  assert.equal(large[10 * 20 + 10], 0);
});

test('findRegions finds two blocks, sorted by area, with matching labels', () => {
  const diff = blockDiff(200, 150, [[20, 20, 30, 30], [140, 100, 20, 20]]);
  const { labels, regions } = findRegions(diff, allValid(200, 150), 1, 200, 150, 50);
  assert.equal(regions.length, 2);
  assert.ok(regions[0].area > regions[1].area);
  assert.ok(regions[0].enabled && regions[1].enabled);
  assert.ok(Math.abs(regions[0].bbox.x - 20) <= 4 && Math.abs(regions[0].bbox.y - 20) <= 4);
  assert.ok(Math.abs(regions[1].bbox.x - 140) <= 4 && Math.abs(regions[1].bbox.y - 100) <= 4);
  assert.ok(labels[25 * 200 + 25] > 0 && labels[25 * 200 + 25] === labels[35 * 200 + 35]);
  assert.ok(labels[105 * 200 + 145] > 0 && labels[105 * 200 + 145] !== labels[25 * 200 + 25]);
});

test('findRegions merges blocks 3px apart into one region', () => {
  const diff = blockDiff(200, 150, [[20, 20, 20, 20], [43, 20, 20, 20]]);
  const { regions } = findRegions(diff, allValid(200, 150), 1, 200, 150, 50);
  assert.equal(regions.length, 1);
});

test('findRegions sensitivity: faint block found at 50, not at 0', () => {
  const diff = blockDiff(200, 150, [[20, 20, 30, 30]], 20);
  assert.equal(findRegions(diff, allValid(200, 150), 1, 200, 150, 50).regions.length, 1);
  assert.equal(findRegions(diff, allValid(200, 150), 1, 200, 150, 0).regions.length, 0);
});

test('findRegions drops a speck that is small and faint, keeps one that is small and clear', () => {
  const faint = blockDiff(200, 150, [[20, 20, 6, 6]], 4.5);
  for (let y = 21; y < 24; y++) for (let x = 21; x < 24; x++) faint.data[y * 200 + x] = 9;
  assert.equal(findRegions(faint, allValid(200, 150), 1, 200, 150, 50).regions.length, 0);
  const clear = blockDiff(200, 150, [[20, 20, 6, 6]], 30);
  assert.equal(findRegions(clear, allValid(200, 150), 1, 200, 150, 50).regions.length, 1);
});

test('findRegions ids are stable between sensitivities 50 and 60', () => {
  const diff = blockDiff(200, 150, [[20, 20, 30, 30], [140, 100, 20, 20]]);
  const a = findRegions(diff, allValid(200, 150), 1, 200, 150, 50).regions.map((r) => r.id).sort((x, y) => x - y);
  const b = findRegions(diff, allValid(200, 150), 1, 200, 150, 60).regions.map((r) => r.id).sort((x, y) => x - y);
  assert.deepEqual(a, b);
});

test('findRegions never labels invalid pixels', () => {
  const diff = blockDiff(200, 150, [[20, 20, 30, 30], [140, 100, 20, 20]]);
  const valid = allValid(200, 150);
  for (let y = 20; y < 50; y++) for (let x = 20; x < 50; x++) valid[y * 200 + x] = 0;
  const { labels, regions } = findRegions(diff, valid, 1, 200, 150, 50);
  assert.equal(regions.length, 1);
  assert.equal(labels[25 * 200 + 25], 0);
});

test('findRegions with factor 3 keeps bbox inside the image and area real', () => {
  const diff = blockDiff(200, 150, [[10, 10, 20, 20]]);
  const { regions } = findRegions(diff, allValid(200, 150), 3, 598, 449, 50);
  assert.equal(regions.length, 1);
  assert.ok(regions[0].bbox.x + regions[0].bbox.width <= 598);
  assert.ok(regions[0].bbox.y + regions[0].bbox.height <= 449);
  assert.ok(regions[0].area > 3000 && regions[0].area < 5000);
});

test('changeThreshold: sensitivity, noise and clamping', () => {
  const clean = plane(50, 50, 0.5);
  const noisy = plane(50, 50, 6);
  for (let i = 0; i < 500; i++) noisy.data[i] = 0.5;
  const valid = allValid(50, 50);
  assert.ok(changeThreshold(clean, valid, 100) < changeThreshold(clean, valid, 0));
  assert.ok(changeThreshold(noisy, valid, 50) > changeThreshold(clean, valid, 50));
  for (const d of [clean, noisy]) {
    const t = changeThreshold(d, valid, 50);
    assert.ok(t >= 4 && t <= 12);
  }
});

// ---------- composite.js ----------

function alphaOpts(overrides = {}) {
  return {
    labels: new Int32Array(20 * 10),
    regions: [{ id: 7 }],
    disabled: new Set(),
    paint: null,
    valid: allValid(20, 10),
    invalidDistance: null,
    factor: 1,
    gridWidth: 20,
    gridHeight: 10,
    feather: 3,
    ...overrides,
  };
}

function rectLabels(x0, y0, x1, y1, value = 1) {
  const labels = new Int32Array(20 * 10);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) labels[y * 20 + x] = value;
  return labels;
}

test('buildAlpha: 255 in core, monotone feather, 0 beyond', () => {
  const alpha = buildAlpha(alphaOpts({ labels: rectLabels(5, 3, 9, 6) }));
  assert.equal(alpha[4 * 20 + 7], 255);
  const row = [10, 11, 12, 13].map((x) => alpha[4 * 20 + x]);
  assert.ok(row[0] < 255 && row[0] >= row[1] && row[1] >= row[2] && row[2] >= row[3]);
  assert.equal(row[3], 0);
});

test('buildAlpha with feather 0 gives only 0 and 255', () => {
  const alpha = buildAlpha(alphaOpts({ labels: rectLabels(5, 3, 9, 6), feather: 0 }));
  assert.ok([...alpha].every((v) => v === 0 || v === 255));
  assert.equal(alpha[4 * 20 + 7], 255);
  assert.equal(alpha[4 * 20 + 10], 0);
});

test('buildAlpha: disabled region gives 0', () => {
  const alpha = buildAlpha(alphaOpts({ labels: rectLabels(5, 3, 9, 6), disabled: new Set([7]) }));
  assert.ok([...alpha].every((v) => v === 0));
});

test('buildAlpha: paint 1 adds and paint 2 removes', () => {
  const paint = new Uint8Array(20 * 10);
  paint[4 * 20 + 15] = 1;
  paint[4 * 20 + 7] = 2;
  const alpha = buildAlpha(alphaOpts({ labels: rectLabels(5, 3, 9, 6), paint, feather: 0 }));
  assert.equal(alpha[4 * 20 + 15], 255);
  assert.equal(alpha[4 * 20 + 7], 0);
});

test('buildAlpha: 0 where invalid and fades towards the invalid border', () => {
  const valid = allValid(20, 10);
  for (let y = 0; y < 10; y++) for (let x = 15; x < 20; x++) valid[y * 20 + x] = 0;
  const invalidMask = new Uint8Array(20 * 10);
  for (let i = 0; i < invalidMask.length; i++) invalidMask[i] = valid[i] ? 0 : 1;
  const alpha = buildAlpha(alphaOpts({
    labels: rectLabels(10, 3, 14, 6),
    valid,
    invalidDistance: chamfer(invalidMask, 20, 10),
  }));
  assert.equal(alpha[4 * 20 + 15], 0);
  assert.ok(alpha[4 * 20 + 14] > 0 && alpha[4 * 20 + 14] < 255);
});

test('blend: exactness, percentages and inputs unchanged (factor 1)', () => {
  const original = img(10, 8, (x, y) => [x * 20, y * 20, 100]);
  const aligned = img(10, 8, (x, y) => [255 - x * 20, 255 - y * 20, 50]);
  const origBefore = new Uint8ClampedArray(original.data);
  const alignedBefore = new Uint8ClampedArray(aligned.data);
  const alpha = new Uint8Array(10 * 8);
  alpha[2 * 10 + 2] = 255;
  alpha[2 * 10 + 3] = 128;
  const { image, mask, exactPercent, maskPercent } = blend(original, aligned, alpha, 10, 8, 1);
  assert.deepEqual(original.data, origBefore);
  assert.deepEqual(aligned.data, alignedBefore);
  assert.equal(mask[2 * 10 + 2], 255);
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === 0) assert.deepEqual(image.data.subarray(i * 4, i * 4 + 4), origBefore.subarray(i * 4, i * 4 + 4));
    if (mask[i] === 255) assert.deepEqual(image.data.subarray(i * 4, i * 4 + 4), alignedBefore.subarray(i * 4, i * 4 + 4));
  }
  let exact = 0;
  let masked = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] > 0) masked++;
    if (image.data[i * 4] === origBefore[i * 4] && image.data[i * 4 + 1] === origBefore[i * 4 + 1] &&
        image.data[i * 4 + 2] === origBefore[i * 4 + 2] && image.data[i * 4 + 3] === origBefore[i * 4 + 3]) exact++;
  }
  assert.equal(maskPercent, 100 * masked / mask.length);
  assert.equal(exactPercent, 100 * exact / mask.length);
});

test('blend: factor 3 with size not a multiple of 3', () => {
  const original = img(10, 7, (x, y) => [x * 20, y * 30, 100]);
  const aligned = img(10, 7, (x, y) => [255 - x * 20, 255 - y * 30, 50]);
  const alpha = new Uint8Array(4 * 3);
  alpha[1 * 4 + 1] = 255;
  const { image, mask } = blend(original, aligned, alpha, 4, 3, 3);
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === 0) assert.deepEqual(image.data.subarray(i * 4, i * 4 + 4), original.data.subarray(i * 4, i * 4 + 4));
    if (mask[i] === 255) assert.deepEqual(image.data.subarray(i * 4, i * 4 + 4), aligned.data.subarray(i * 4, i * 4 + 4));
  }
  assert.ok([...mask].some((v) => v > 0 && v < 255));
});