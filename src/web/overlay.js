/**
 * The two Drift pictures: both sides as a dim grey photo, with the kept edit
 * in full colour and, on the left only, the AI's other changes glowing.
 *
 * @typedef {{width: number, height: number, data: Uint8ClampedArray}} Image
 */

/** The colour drift glows in; stronger glow means a bigger change. */
export const DRIFT_COLOUR = [255, 90, 31];

/**
 * Glow strength for each possible change value (0-255), built once so the
 * per-pixel loop only looks it up. 0 stays 0; anything else starts at 0.18
 * and rises with the change, saturating at 1.
 */
const STRENGTH = new Float64Array(256);
for (let change = 1; change < 256; change++) {
  STRENGTH[change] = Math.min(1, 0.18 + 0.82 * Math.pow(change / 36, 0.8));
}

/**
 * Build the left and right Drift views.
 * @param {Image} original
 * @param {Image} raw the edit at the original's size
 * @param {Image} result the Pixback output
 * @param {Uint8Array} map per-pixel change outside the mask, from measureDrift()
 * @param {Uint8Array} mask full-size blend alpha (0-255)
 * @returns {{left: Uint8ClampedArray, right: Uint8ClampedArray}}
 *   Both RGBA, fully opaque, width * height * 4.
 */
export function driftViews(original, raw, result, map, mask) {
  const total = original.width * original.height;
  const left = new Uint8ClampedArray(total * 4);
  const right = new Uint8ClampedArray(total * 4);
  const o = original.data;
  const r = raw.data;
  const res = result.data;
  const [driftR, driftG, driftB] = DRIFT_COLOUR;

  for (let i = 0, p = 0; i < total; i++, p += 4) {
    const luma = Math.round(0.299 * o[p] + 0.587 * o[p + 1] + 0.114 * o[p + 2]);
    const grey = 24 + 0.62 * luma;
    const m = mask[i];

    if (m > 0) {
      const t = m / 255;
      left[p] = grey + (r[p] - grey) * t;
      left[p + 1] = grey + (r[p + 1] - grey) * t;
      left[p + 2] = grey + (r[p + 2] - grey) * t;
      right[p] = grey + (res[p] - grey) * t;
      right[p + 1] = grey + (res[p + 1] - grey) * t;
      right[p + 2] = grey + (res[p + 2] - grey) * t;
    } else {
      const s = STRENGTH[map[i]];
      if (s === 0) {
        left[p] = grey;
        left[p + 1] = grey;
        left[p + 2] = grey;
      } else {
        left[p] = grey + (driftR - grey) * s;
        left[p + 1] = grey + (driftG - grey) * s;
        left[p + 2] = grey + (driftB - grey) * s;
      }
      right[p] = grey;
      right[p + 1] = grey;
      right[p + 2] = grey;
    }
    left[p + 3] = 255;
    right[p + 3] = 255;
  }
  return { left, right };
}