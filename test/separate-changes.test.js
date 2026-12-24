import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyze, composite } from '../src/core/index.js';
import { findRegions } from '../src/core/regions.js';
import { decodePng } from '../src/png.js';

const read = (name) => decodePng(readFileSync(new URL(`fixtures/real/${name}.png`, import.meta.url)));
const analyzePair = (name) => analyze(read(`${name}-original`), read(`${name}-edited`));

test('07-top: the new top is its own region, and the redrawn skirt can be rejected without it', () => {
  const analysis = analyzePair('07-top');
  assert.ok(analysis.regions.length >= 2);
  const inTop = analysis.regions.filter((region) => region.meanChange > 30);
  assert.equal(inTop.length, 1, JSON.stringify(analysis.regions.map((region) => [region.bbox, region.meanChange])));
  const [top] = inTop;
  assert.ok(top.bbox.y >= 165 && top.bbox.y + top.bbox.height <= 300, JSON.stringify(top.bbox));
  assert.ok(top.bbox.x >= 245 && top.bbox.x + top.bbox.width <= 360, JSON.stringify(top.bbox));

  const others = analysis.regions.filter((region) => region !== top).map((region) => region.id);
  const { image, mask } = composite(analysis, { disabledRegions: others });
  const at = (x, y) => y * image.width + x;
  assert.equal(mask[at(290, 252)], 255, 'the top is kept');
  for (const [x, y] of [[240, 400], [135, 455], [230, 180]]) { // skirt, shoe, plant
    assert.equal(mask[at(x, y)], 0, `${x},${y} is the original`);
  }
});

for (const name of ['01-mug', '02-painting', '03-bicycle', '04-sneaker', '05-jacket', '06-sign']) {
  test(`${name}: one object stays one region`, () => {
    const analysis = analyzePair(name);
    for (const sensitivity of [40, 50]) {
      assert.equal(composite(analysis, { sensitivity }).regions.length, 1, `sensitivity ${sensitivity}`);
    }
  });
}

/** A 200x150 difference map from [x, y, width, height, value] blocks; later blocks win. */
function regionsOf(blocks) {
  const data = new Float32Array(200 * 150).fill(0.5);
  for (const [x0, y0, w, h, value] of blocks) {
    for (let y = y0; y < y0 + h; y++) data.fill(value, y * 200 + x0, y * 200 + x0 + w);
  }
  return findRegions({ width: 200, height: 150, data }, new Uint8Array(200 * 150).fill(1), 1, 200, 150, 50);
}

test('a strong change touching a wide faint one gives two regions with the same union', () => {
  const { labels, regions } = regionsOf([[20, 20, 60, 90, 9], [30, 30, 30, 20, 80]]);
  assert.equal(regions.length, 2);
  assert.notEqual(labels[40 * 200 + 40], labels[90 * 200 + 50]);
  assert.ok(labels[40 * 200 + 40] > 0 && labels[90 * 200 + 50] > 0);
  const labelled = labels.reduce((sum, label) => sum + (label > 0), 0);
  assert.equal(labelled, regions[0].area + regions[1].area);
});

test('a strong change with a thin faint rim, or one that fades out, stays one region', () => {
  assert.equal(regionsOf([[27, 27, 36, 26, 9], [30, 30, 30, 20, 80]]).regions.length, 1);
  assert.equal(regionsOf([[20, 20, 90, 60, 9], [30, 26, 60, 44, 18], [45, 32, 30, 20, 80]]).regions.length, 1);
});
