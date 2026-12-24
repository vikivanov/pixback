import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decodePng } from '../src/png.js';
import { analyze, composite } from '../src/core/index.js';
import { measureDrift, stretchTo } from '../src/web/measure.js';

const image = (width, height, fill) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(fill(i), i * 4);
  return { width, height, data };
};

test('measureDrift: counts exact pixels everywhere, drift only outside the mask', () => {
  const original = image(4, 1, () => [100, 100, 100, 255]);
  const levels = [100, 102, 110, 200]; // exact, invisible, drift, the edit itself
  const raw = image(4, 1, (i) => [levels[i], 100, 100, 255]);
  const drift = measureDrift(original, raw, Uint8Array.of(0, 0, 0, 255));
  assert.deepEqual([...drift.map], [0, 0, 10, 0]);
  assert.equal(drift.exactPercent, 25);
  assert.equal(drift.meanLevels, 4);
  assert.ok(Math.abs(drift.visiblePercent - 100 / 3) < 1e-9);
});

test('measureDrift: a mask over everything gives no drift, not NaN', () => {
  const original = image(2, 2, () => [0, 0, 0, 255]);
  const raw = image(2, 2, () => [9, 9, 9, 255]);
  const drift = measureDrift(original, raw, new Uint8Array(4).fill(255));
  assert.equal(drift.meanLevels, 0);
  assert.equal(drift.visiblePercent, 0);
});

test('stretchTo: resizes to the original and keeps a flat colour', () => {
  const small = stretchTo(image(5, 4, () => [10, 20, 30, 255]), 10, 8);
  assert.equal(small.data.length, 10 * 8 * 4);
  assert.deepEqual([...small.data.slice(0, 4)], [10, 20, 30, 255]);
});

// The landing page shows the same pair at 1024 px as WebP, which Node cannot decode, and measures it live in the browser.
test('the mug pair: almost no pixel survives the AI edit, over 90% survive Pixback', (t) => {
  const read = (name) => decodePng(fs.readFileSync(new URL(`fixtures/real/01-mug-${name}.png`, import.meta.url)));
  const original = read('original');
  const edited = read('edited');
  const analysis = analyze(original, edited);
  const result = composite(analysis);
  const drift = measureDrift(original, stretchTo(edited, original.width, original.height), result.mask);
  const { shift, scale, rotation, score } = analysis.alignment;
  t.diagnostic(JSON.stringify({
    size: [original.width, original.height], editSize: [edited.width, edited.height],
    aiExact: drift.exactPercent, meanLevels: drift.meanLevels, visible: drift.visiblePercent,
    ours: result.stats, regions: result.regions, shift, scale, rotation, score, colorDrift: analysis.color.drift,
    timings: analysis.timings,
  }));
  assert.ok(drift.exactPercent < 1);
  assert.ok(result.stats.exactPercent > 90);
});
