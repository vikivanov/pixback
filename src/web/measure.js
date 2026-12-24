/**
 * What the AI changed that nobody asked for, measured on the raw edit (before Pixback aligns or recolours it).
 *
 * @typedef {import('../core/image.js').Image} Image
 */
import { warpImage } from '../core/warp.js';

/** A channel must move by more than this many levels to be drawn as drift; below it nobody can see the change. */
const VISIBLE_LEVELS = 3;

/** The edit stretched to the original's size: what you get if you simply use the AI's file. */
export function stretchTo(edited, width, height) {
  const a = edited.width / width;
  const e = edited.height / height;
  return warpImage(edited, { a, b: 0, c: (a - 1) / 2, d: 0, e, f: (e - 1) / 2 }, width, height);
}

/**
 * Per-pixel change outside the mask, as the largest channel difference (0-255); 0 inside the mask.
 * @param {Image} original
 * @param {Image} raw the edit at the original's size
 * @param {Uint8Array} mask full-size blend alpha from composite(); above 0 = part of the kept edit
 * @returns {{map: Uint8Array, exactPercent: number, meanLevels: number, visiblePercent: number}}
 *   exactPercent: identical pixels in the whole raw edit; meanLevels and visiblePercent: outside the mask only
 */
export function measureDrift(original, raw, mask) {
  const total = original.width * original.height;
  const map = new Uint8Array(total);
  const a = original.data;
  const b = raw.data;
  let exact = 0;
  let outside = 0;
  let visible = 0;
  let sum = 0;
  for (let i = 0, p = 0; i < total; i++, p += 4) {
    const change = Math.max(Math.abs(a[p] - b[p]), Math.abs(a[p + 1] - b[p + 1]), Math.abs(a[p + 2] - b[p + 2]));
    if (change === 0 && a[p + 3] === b[p + 3]) exact++;
    if (mask[i] > 0) continue;
    outside++;
    sum += change;
    if (change > VISIBLE_LEVELS) {
      visible++;
      map[i] = change;
    }
  }
  return {
    map,
    exactPercent: total ? (100 * exact) / total : 0,
    meanLevels: outside ? sum / outside : 0,
    visiblePercent: outside ? (100 * visible) / outside : 0,
  };
}
