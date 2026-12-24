import { boxBlur } from './image.js';

// Fine scale catches small edits; radius 1 tolerates one-pixel misalignment via the range test.
const FINE_RADIUS = 1;
// Radius for local means and texture, as a share of the longest side: wide enough to ignore redrawn texture,
// narrow enough not to spread an edit over its surroundings.
const WIDE_RADIUS_SHARE = 0.0035;
// Chromatic differences matter less as chroma grows.
const CHROMA_WEIGHT = 0.045;
// Activity at this level halves a fine difference.
const MASKING_SCALE = 20;
// CIE f() breakpoint; below it the cube root is replaced by a line.
const DELTA = 6 / 29;
// D65 white point for sRGB.
const XN = 0.95047;
const YN = 1.0;
const ZN = 1.08883;

const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

// f() is steep near 0, so a dense table with interpolation keeps it accurate.
const F_TABLE_SIZE = 4096;
const F_TABLE = new Float32Array(F_TABLE_SIZE);
for (let i = 0; i < F_TABLE_SIZE; i++) {
  const t = i / (F_TABLE_SIZE - 1);
  F_TABLE[i] = t > DELTA * DELTA * DELTA ? Math.cbrt(t) : t / (3 * DELTA * DELTA) + 4 / 29;
}

function fInterp(t) {
  if (t <= 0) return F_TABLE[0];
  if (t >= 1) return F_TABLE[F_TABLE_SIZE - 1];
  const pos = t * (F_TABLE_SIZE - 1);
  const i = Math.floor(pos);
  const frac = pos - i;
  return F_TABLE[i] + (F_TABLE[i + 1] - F_TABLE[i]) * frac;
}

function makePlane(width, height) {
  return { width, height, data: new Float32Array(width * height) };
}

/**
 * Convert an RGBA image to CIELAB (D65, sRGB) planes.
 * @param {{width: number, height: number, data: Uint8ClampedArray}} image
 * @returns {[object, object, object]} [L, a, b] planes
 */
function toLab(image) {
  const { width, height, data } = image;
  const L = makePlane(width, height);
  const a = makePlane(width, height);
  const b = makePlane(width, height);
  const ld = L.data;
  const ad = a.data;
  const bd = b.data;
  for (let p = 0, q = 0; p < width * height; p++, q += 4) {
    const r = SRGB_TO_LINEAR[data[q]];
    const g = SRGB_TO_LINEAR[data[q + 1]];
    const bl = SRGB_TO_LINEAR[data[q + 2]];
    const fx = fInterp((0.4124564 * r + 0.3575761 * g + 0.1804375 * bl) / XN);
    const fy = fInterp((0.2126729 * r + 0.7151522 * g + 0.0721750 * bl) / YN);
    const fz = fInterp((0.0193339 * r + 0.1191920 * g + 0.9503041 * bl) / ZN);
    ld[p] = 116 * fy - 16;
    ad[p] = 500 * (fx - fy);
    bd[p] = 200 * (fy - fz);
  }
  return [L, a, b];
}

function horizontalMinMax(src, minOut, maxOut) {
  const { width, height } = src;
  const sd = src.data;
  const mind = minOut.data;
  const maxd = maxOut.data;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x < width - 1 ? x + 1 : width - 1;
      const v0 = sd[row + x0];
      const v1 = sd[row + x];
      const v2 = sd[row + x1];
      mind[row + x] = Math.min(v0, v1, v2);
      maxd[row + x] = Math.max(v0, v1, v2);
    }
  }
}

function verticalMinMax(srcMin, srcMax, minOut, maxOut) {
  const { width, height } = srcMin;
  const mindSrc = srcMin.data;
  const maxSrc = srcMax.data;
  const mind = minOut.data;
  const maxd = maxOut.data;
  for (let y = 0; y < height; y++) {
    const y0 = y > 0 ? y - 1 : 0;
    const y1 = y < height - 1 ? y + 1 : height - 1;
    const r0 = y0 * width;
    const r1 = y * width;
    const r2 = y1 * width;
    for (let x = 0; x < width; x++) {
      mind[r1 + x] = Math.min(mindSrc[r0 + x], mindSrc[r1 + x], mindSrc[r2 + x]);
      maxd[r1 + x] = Math.max(maxSrc[r0 + x], maxSrc[r1 + x], maxSrc[r2 + x]);
    }
  }
}

// Separable 3x3 min and max, each through its own horizontal intermediate.
function minMax3x3(src) {
  const hMin = makePlane(src.width, src.height);
  const hMax = makePlane(src.width, src.height);
  horizontalMinMax(src, hMin, hMax);
  const min = makePlane(src.width, src.height);
  const max = makePlane(src.width, src.height);
  verticalMinMax(hMin, hMax, min, max);
  return { min, max };
}

function chroma(a, b) {
  return Math.sqrt(a * a + b * b);
}

function distance(dL, da, db, c1, c2) {
  const sc = 1 + CHROMA_WEIGHT * Math.min(c1, c2);
  return Math.sqrt(dL * dL + (da * da + db * db) / (sc * sc));
}

// One direction: each pixel of A against the 3x3 min/max range of B.
function directionalDiff(aPlanes, bPlanes, bRanges, out) {
  const { width, height } = out;
  const [aL, aa, ab] = aPlanes;
  const [bL, ba, bb] = bPlanes;
  const od = out.data;
  for (let p = 0; p < width * height; p++) {
    const eL = Math.max(0, aL.data[p] - bRanges[0].max.data[p], bRanges[0].min.data[p] - aL.data[p]);
    const ea = Math.max(0, aa.data[p] - bRanges[1].max.data[p], bRanges[1].min.data[p] - aa.data[p]);
    const eb = Math.max(0, ab.data[p] - bRanges[2].max.data[p], bRanges[2].min.data[p] - ab.data[p]);
    od[p] = distance(eL, ea, eb, chroma(aa.data[p], ab.data[p]), chroma(ba.data[p], bb.data[p]));
  }
}

function directDiff(p1, p2, out) {
  const { width, height } = out;
  const od = out.data;
  for (let p = 0; p < width * height; p++) {
    od[p] = distance(
      p1[0].data[p] - p2[0].data[p],
      p1[1].data[p] - p2[1].data[p],
      p1[2].data[p] - p2[2].data[p],
      chroma(p1[1].data[p], p1[2].data[p]),
      chroma(p2[1].data[p], p2[2].data[p]),
    );
  }
}

/**
 * Perceptual, misalignment-tolerant difference map on the work grid.
 * @param {{width: number, height: number, data: Uint8ClampedArray}} original
 * @param {{width: number, height: number, data: Uint8ClampedArray}} corrected
 * @param {Uint8Array} valid 1 where the edit covers the original
 * @returns {{width: number, height: number, data: Float32Array}} difference plane
 */
export function differenceMap(original, corrected, valid) {
  if (original.width !== corrected.width || original.height !== corrected.height) {
    throw new Error('differenceMap: images must have equal sizes');
  }
  const { width, height } = original;
  if (valid.length !== width * height) {
    throw new Error('differenceMap: valid must have one entry per pixel');
  }

  const origLab = toLab(original);
  const corrLab = toLab(corrected);

  // Fine scale: blurred colours, range-tolerant in both directions.
  const origFine = origLab.map((plane) => boxBlur(plane, FINE_RADIUS));
  const corrFine = corrLab.map((plane) => boxBlur(plane, FINE_RADIUS));
  const origRanges = origFine.map(minMax3x3);
  const corrRanges = corrFine.map(minMax3x3);
  const dirAB = makePlane(width, height);
  const dirBA = makePlane(width, height);
  directionalDiff(origFine, corrFine, corrRanges, dirAB);
  directionalDiff(corrFine, origFine, origRanges, dirBA);
  const fine = makePlane(width, height);
  for (let p = 0; p < width * height; p++) {
    fine.data[p] = Math.max(dirAB.data[p], dirBA.data[p]);
  }

  // Visual masking from the original's L activity.
  const lSq = makePlane(width, height);
  for (let p = 0; p < width * height; p++) {
    lSq.data[p] = origLab[0].data[p] * origLab[0].data[p];
  }
  const wide = Math.max(2, Math.round(Math.max(width, height) * WIDE_RADIUS_SHARE));
  const mean = boxBlur(origLab[0], wide);
  const meanSq = boxBlur(lSq, wide);
  for (let p = 0; p < width * height; p++) {
    const variance = Math.max(0, meanSq.data[p] - mean.data[p] * mean.data[p]);
    fine.data[p] /= 1 + Math.sqrt(variance) / MASKING_SCALE;
  }
  const fineBlurred = boxBlur(fine, FINE_RADIUS);

  // Coarse scale: direct distance between local mean colours.
  const origCoarse = origLab.map((plane) => boxBlur(plane, wide));
  const corrCoarse = corrLab.map((plane) => boxBlur(plane, wide));
  const coarse = makePlane(width, height);
  directDiff(origCoarse, corrCoarse, coarse);

  const result = makePlane(width, height);
  for (let p = 0; p < width * height; p++) {
    result.data[p] = valid[p] ? Math.max(fineBlurred.data[p], coarse.data[p]) : 0;
  }
  return result;
}