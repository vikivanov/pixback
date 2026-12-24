/**
 * Draws docs/before-after.png for the README from the mug pair: the original, the AI's version with everything it
 * changed unasked in orange, and Pixback's result. Run it again when the engine changes.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { analyze, composite } from '../src/core/index.js';
import { decodePng, encodePng } from '../src/png.js';
import { measureDrift, stretchTo } from '../src/web/measure.js';
import { driftViews } from '../src/web/overlay.js';

const GAP = 4;
const read = (name) => decodePng(readFileSync(new URL(`../test/fixtures/real/01-mug-${name}.png`, import.meta.url)));

const original = read('original');
const { width, height } = original;
const raw = stretchTo(read('edited'), width, height);
const { image, mask } = composite(analyze(original, raw));
const { left } = driftViews(original, raw, image, measureDrift(original, raw, mask).map, mask);

const panels = [original.data, left, image.data];
const outWidth = panels.length * (width + GAP) - GAP;
const data = new Uint8ClampedArray(outWidth * height * 4).fill(255);
panels.forEach((panel, i) => {
  for (let y = 0; y < height; y++) {
    data.set(panel.subarray(y * width * 4, (y + 1) * width * 4), (y * outWidth + i * (width + GAP)) * 4);
  }
});
writeFileSync(new URL('../docs/before-after.png', import.meta.url), encodePng({ width: outWidth, height, data }));
