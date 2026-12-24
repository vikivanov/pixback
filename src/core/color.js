/**
 * Fit a 3x4 matrix plus per-channel tone curves mapping edited to original colours.
 * Robust (RANSAC start, Tukey IRLS) so a big recoloured object cannot pull the fit.
 * A matrix, not per-channel gains, because saturation drift mixes channels.
 * Curves then absorb the remaining per-channel tone error.
 */
import { solveLinear } from './refine.js';

const MAX_SAMPLES = 40000;
const MIN_UNCLIPPED_SAMPLES = 200;
const MIN_SAMPLES = 50;
const CLIP_LOW = 3;
const CLIP_HIGH = 252;
const RANSAC_ITERATIONS = 300;
const RANSAC_EVAL_SAMPLES = 3000;
const RANSAC_SEED = 123456789;
const RANSAC_INLIER_ERROR = 10;
const RANSAC_MIN_GAIN = 0.4;
const RANSAC_MAX_GAIN = 2.5;
const RANSAC_MIN_SPREAD = 24;
const REFINE_ROUNDS = 12;
const REGULARIZATION = 0.002;
const SIGMA_MIN = 2;
const SIGMA_MAX = 12;
const TUKEY_CONSTANT = 4.685;
const CURVE_BINS = 16;
const CURVE_BIN_SIZE = 16;
const CURVE_LIMIT = 16;
const CURVE_SHRINKAGE = 20;
const CURVE_BIN_THRESHOLD = 0.002;
const INLIER_ERROR = 12;

/**
 * @typedef {{ width: number, height: number, data: Uint8ClampedArray }} Image
 * @typedef {{ width: number, height: number, data: Float32Array }} Plane
 * @typedef {{ matrix: Float64Array, curves: Float32Array[], inliers: number, drift: number }} ColorFit
 * @typedef {{ source: Float64Array, target: Float64Array, count: number }} Samples
 */

function mulberry32(seed) {
  return function () {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function identityFit() {
  const matrix = new Float64Array(12);
  matrix[0] = 1;
  matrix[5] = 1;
  matrix[10] = 1;
  return {
    matrix,
    curves: [new Float32Array(256), new Float32Array(256), new Float32Array(256)],
    inliers: 1,
    drift: 0,
  };
}

/**
 * Collect 3x3-averaged edited/original sample pairs on a strided grid.
 * @param {Image} original
 * @param {Image} edited
 * @param {Uint8Array} valid
 * @param {boolean} acceptClipped
 * @returns {Samples}
 */
function collectSamples(original, edited, valid, acceptClipped) {
  const w = original.width;
  const h = original.height;
  let step = 1;
  if (w * h > MAX_SAMPLES) step = Math.ceil(Math.sqrt((w * h) / MAX_SAMPLES));
  const source = new Float64Array(MAX_SAMPLES * 3);
  const target = new Float64Array(MAX_SAMPLES * 3);
  const oData = original.data;
  const eData = edited.data;
  let count = 0;
  for (let y = 0; y < h && count < MAX_SAMPLES; y += step) {
    for (let x = 0; x < w && count < MAX_SAMPLES; x += step) {
      if (valid[y * w + x] !== 1) continue;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let dr = 0;
      let dg = 0;
      let db = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = Math.min(h - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const nx = Math.min(w - 1, Math.max(0, x + dx));
          const idx = (ny * w + nx) * 4;
          sr += eData[idx];
          sg += eData[idx + 1];
          sb += eData[idx + 2];
          dr += oData[idx];
          dg += oData[idx + 1];
          db += oData[idx + 2];
        }
      }
      sr /= 9;
      sg /= 9;
      sb /= 9;
      dr /= 9;
      dg /= 9;
      db /= 9;
      if (!acceptClipped) {
        if (sr <= CLIP_LOW || sr >= CLIP_HIGH || sg <= CLIP_LOW || sg >= CLIP_HIGH || sb <= CLIP_LOW || sb >= CLIP_HIGH ||
            dr <= CLIP_LOW || dr >= CLIP_HIGH || dg <= CLIP_LOW || dg >= CLIP_HIGH || db <= CLIP_LOW || db >= CLIP_HIGH) continue;
      }
      const o = count * 3;
      source[o] = sr;
      source[o + 1] = sg;
      source[o + 2] = sb;
      target[o] = dr;
      target[o + 1] = dg;
      target[o + 2] = db;
      count++;
    }
  }
  return { source, target, count };
}

/**
 * RANSAC per-channel gain/offset start, scored by inliers within RANSAC_INLIER_ERROR.
 * @param {Samples} samples
 * @returns {{ gains: Float64Array, offsets: Float64Array }}
 */
function ransacGainOffset(samples) {
  const src = samples.source;
  const dst = samples.target;
  const count = samples.count;
  const evalStep = Math.ceil(count / RANSAC_EVAL_SAMPLES);
  const rand = mulberry32(RANSAC_SEED);
  const gains = new Float64Array(3).fill(1);
  const offsets = new Float64Array(3);
  const bestGains = new Float64Array(3);
  const bestOffsets = new Float64Array(3);
  let bestScore = -1;
  function score(g, off) {
    let s = 0;
    for (let i = 0; i < count; i += evalStep) {
      const o = i * 3;
      const er = Math.abs(g[0] * src[o] + off[0] - dst[o]);
      if (er >= RANSAC_INLIER_ERROR) continue;
      const eg = Math.abs(g[1] * src[o + 1] + off[1] - dst[o + 1]);
      if (eg >= RANSAC_INLIER_ERROR) continue;
      const eb = Math.abs(g[2] * src[o + 2] + off[2] - dst[o + 2]);
      if (eb >= RANSAC_INLIER_ERROR) continue;
      s++;
    }
    return s;
  }
  bestScore = score(gains, offsets);
  bestGains.set(gains);
  bestOffsets.set(offsets);
  for (let hyp = 0; hyp < RANSAC_ITERATIONS; hyp++) {
    if (hyp % 3 === 0) {
      const i = Math.floor(rand() * count);
      const o = i * 3;
      gains[0] = 1;
      gains[1] = 1;
      gains[2] = 1;
      offsets[0] = dst[o] - src[o];
      offsets[1] = dst[o + 1] - src[o + 1];
      offsets[2] = dst[o + 2] - src[o + 2];
    } else {
      const i1 = Math.floor(rand() * count);
      const i2 = Math.floor(rand() * count);
      const o1 = i1 * 3;
      const o2 = i2 * 3;
      let ok = true;
      for (let c = 0; c < 3; c++) {
        const diffE = src[o1 + c] - src[o2 + c];
        if (Math.abs(diffE) < RANSAC_MIN_SPREAD) {
          gains[c] = 1;
          offsets[c] = ((dst[o1 + c] - src[o1 + c]) + (dst[o2 + c] - src[o2 + c])) / 2;
        } else {
          const g = (dst[o1 + c] - dst[o2 + c]) / diffE;
          if (g < RANSAC_MIN_GAIN || g > RANSAC_MAX_GAIN) {
            ok = false;
            break;
          }
          gains[c] = g;
          offsets[c] = dst[o1 + c] - g * src[o1 + c];
        }
      }
      if (!ok) continue;
    }
    const s = score(gains, offsets);
    if (s > bestScore) {
      bestScore = s;
      bestGains.set(gains);
      bestOffsets.set(offsets);
    }
  }
  return { gains: bestGains, offsets: bestOffsets };
}

/**
 * Tukey weights for the current matrix, written into `weights`; returns total weight.
 * @param {Samples} samples
 * @param {Float64Array} matrix
 * @param {Float64Array} weights
 * @returns {number}
 */
function computeWeights(samples, matrix, weights) {
  const src = samples.source;
  const dst = samples.target;
  const count = samples.count;
  const errors = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const o = i * 3;
    const pr = matrix[0] * src[o] + matrix[1] * src[o + 1] + matrix[2] * src[o + 2] + matrix[3];
    const pg = matrix[4] * src[o] + matrix[5] * src[o + 1] + matrix[6] * src[o + 2] + matrix[7];
    const pb = matrix[8] * src[o] + matrix[9] * src[o + 1] + matrix[10] * src[o + 2] + matrix[11];
    const dr = pr - dst[o];
    const dg = pg - dst[o + 1];
    const db = pb - dst[o + 2];
    errors[i] = Math.sqrt(dr * dr + dg * dg + db * db);
  }
  const sorted = new Float64Array(errors);
  sorted.sort();
  const median = count % 2 === 1
    ? sorted[(count - 1) / 2]
    : (sorted[count / 2 - 1] + sorted[count / 2]) / 2;
  let sigma = 1.4826 * median;
  if (sigma < SIGMA_MIN) sigma = SIGMA_MIN;
  if (sigma > SIGMA_MAX) sigma = SIGMA_MAX;
  const cTukey = (TUKEY_CONSTANT * sigma) / 1.5;
  let sumW = 0;
  for (let i = 0; i < count; i++) {
    const e = errors[i];
    let wt = 0;
    if (e < cTukey) {
      const u = e / cTukey;
      const t = 1 - u * u;
      wt = t * t;
    }
    weights[i] = wt;
    sumW += wt;
  }
  return sumW;
}

/**
 * IRLS-refine the 3x4 matrix from a gain/offset start, regularised toward it.
 * The normal matrix is shared by all output channels, so it is accumulated once per round.
 * @param {Samples} samples
 * @param {{ gains: Float64Array, offsets: Float64Array }} start
 * @returns {{ matrix: Float64Array, weights: Float64Array, totalWeight: number }}
 */
function refineMatrix(samples, start) {
  const src = samples.source;
  const dst = samples.target;
  const count = samples.count;
  const matrix = new Float64Array(12);
  for (let r = 0; r < 3; r++) {
    matrix[r * 4 + r] = start.gains[r];
    matrix[r * 4 + 3] = start.offsets[r];
  }
  const prior = new Float64Array(12);
  for (let r = 0; r < 3; r++) {
    prior[r * 4 + r] = start.gains[r];
    prior[r * 4 + 3] = start.offsets[r] / 255;
  }
  const weights = new Float64Array(count);
  const xs = new Float64Array(4);
  for (let round = 0; round < REFINE_ROUNDS; round++) {
    const sumW = computeWeights(samples, matrix, weights);
    const lambda = REGULARIZATION * sumW;
    const A = new Float64Array(16);
    const rhs = new Float64Array(12);
    for (let i = 0; i < count; i++) {
      const o = i * 3;
      xs[0] = src[o] / 255;
      xs[1] = src[o + 1] / 255;
      xs[2] = src[o + 2] / 255;
      xs[3] = 1;
      const wt = weights[i];
      if (wt === 0) continue;
      for (let a = 0; a < 4; a++) {
        for (let b = 0; b < 4; b++) A[a * 4 + b] += wt * xs[a] * xs[b];
        for (let r = 0; r < 3; r++) rhs[r * 4 + a] += wt * xs[a] * (dst[o + r] / 255);
      }
    }
    for (let r = 0; r < 3; r++) {
      const Areg = new Float64Array(A);
      const rhsR = new Float64Array(4);
      for (let a = 0; a < 4; a++) {
        Areg[a * 4 + a] += lambda;
        rhsR[a] = rhs[r * 4 + a] + lambda * prior[r * 4 + a];
      }
      const beta = solveLinear(Areg, rhsR, 4);
      if (!beta) continue;
      matrix[r * 4] = beta[0];
      matrix[r * 4 + 1] = beta[1];
      matrix[r * 4 + 2] = beta[2];
      matrix[r * 4 + 3] = beta[3] * 255;
    }
  }
  const totalWeight = computeWeights(samples, matrix, weights);
  return { matrix, weights, totalWeight };
}

/**
 * Per-channel residual tone curves (16 bins, shrunk, smoothed, clamped) on top of `matrix`.
 * @param {Samples} samples
 * @param {Float64Array} matrix
 * @param {Float64Array} weights
 * @param {number} totalWeight
 * @returns {Float32Array[]}
 */
function toneCurves(samples, matrix, weights, totalWeight) {
  const src = samples.source;
  const dst = samples.target;
  const count = samples.count;
  const curves = [new Float32Array(256), new Float32Array(256), new Float32Array(256)];
  for (let c = 0; c < 3; c++) {
    if (totalWeight === 0) continue;
    const binW = new Float64Array(CURVE_BINS);
    const binWR = new Float64Array(CURVE_BINS);
    const m0 = matrix[c * 4];
    const m1 = matrix[c * 4 + 1];
    const m2 = matrix[c * 4 + 2];
    const m3 = matrix[c * 4 + 3];
    for (let i = 0; i < count; i++) {
      const o = i * 3;
      const pred = m0 * src[o] + m1 * src[o + 1] + m2 * src[o + 2] + m3;
      let bin = Math.floor(Math.min(255, Math.max(0, pred)) / CURVE_BIN_SIZE);
      if (bin > CURVE_BINS - 1) bin = CURVE_BINS - 1;
      const wt = weights[i];
      binW[bin] += wt;
      binWR[bin] += wt * (dst[o + c] - pred);
    }
    const threshold = CURVE_BIN_THRESHOLD * totalWeight;
    const filled = new Array(CURVE_BINS);
    const shrunk = new Float64Array(CURVE_BINS);
    for (let b = 0; b < CURVE_BINS; b++) {
      filled[b] = binW[b] >= threshold && binW[b] > 0;
      if (filled[b]) shrunk[b] = (binWR[b] / binW[b]) * (binW[b] / (binW[b] + CURVE_SHRINKAGE));
    }
    const values = new Float64Array(CURVE_BINS);
    for (let b = 0; b < CURVE_BINS; b++) {
      if (filled[b]) {
        values[b] = shrunk[b];
      } else {
        let found = 0;
        for (let d = 1; d < CURVE_BINS && found === 0; d++) {
          if (b - d >= 0 && filled[b - d]) found = shrunk[b - d] * 0.5;
          else if (b + d < CURVE_BINS && filled[b + d]) found = shrunk[b + d] * 0.5;
        }
        values[b] = found;
      }
    }
    const smoothed = new Float64Array(CURVE_BINS);
    for (let b = 0; b < CURVE_BINS; b++) {
      const prev = values[Math.max(0, b - 1)];
      const next = values[Math.min(CURVE_BINS - 1, b + 1)];
      let v = (prev + 2 * values[b] + next) / 4;
      if (v > CURVE_LIMIT) v = CURVE_LIMIT;
      if (v < -CURVE_LIMIT) v = -CURVE_LIMIT;
      smoothed[b] = v;
    }
    for (let v = 0; v < 256; v++) {
      let val;
      if (v <= 7.5) val = smoothed[0];
      else if (v >= 247.5) val = smoothed[CURVE_BINS - 1];
      else {
        const t = (v - 7.5) / CURVE_BIN_SIZE;
        const b0 = Math.floor(t);
        const frac = t - b0;
        val = smoothed[b0] * (1 - frac) + smoothed[b0 + 1] * frac;
      }
      curves[c][v] = val;
    }
  }
  return curves;
}

/**
 * Inlier fraction (max per-channel error < INLIER_ERROR) and mean source-to-corrected drift.
 * @param {Samples} samples
 * @param {Float64Array} matrix
 * @param {Float32Array[]} curves
 * @returns {{ inliers: number, drift: number }}
 */
function summarise(samples, matrix, curves) {
  const src = samples.source;
  const dst = samples.target;
  const count = samples.count;
  let inlierCount = 0;
  let driftSum = 0;
  for (let i = 0; i < count; i++) {
    const o = i * 3;
    let maxErr = 0;
    for (let c = 0; c < 3; c++) {
      let pred = matrix[c * 4] * src[o] + matrix[c * 4 + 1] * src[o + 1] +
        matrix[c * 4 + 2] * src[o + 2] + matrix[c * 4 + 3];
      if (pred < 0) pred = 0;
      if (pred > 255) pred = 255;
      let corrected = pred + curves[c][Math.round(pred)];
      corrected = Math.round(Math.min(255, Math.max(0, corrected)));
      const err = Math.abs(dst[o + c] - corrected);
      if (err > maxErr) maxErr = err;
      driftSum += Math.abs(src[o + c] - corrected);
    }
    if (maxErr < INLIER_ERROR) inlierCount++;
  }
  return { inliers: inlierCount / count, drift: driftSum / (count * 3) };
}

/**
 * Fit the global colour transform mapping `edited` colours to `original` colours.
 * @param {Image} original
 * @param {Image} edited
 * @param {Uint8Array} valid
 * @returns {ColorFit}
 */
export function fitColor(original, edited, valid) {
  let samples = collectSamples(original, edited, valid, false);
  if (samples.count < MIN_UNCLIPPED_SAMPLES) samples = collectSamples(original, edited, valid, true);
  if (samples.count < MIN_SAMPLES) return identityFit();
  const start = ransacGainOffset(samples);
  const refined = refineMatrix(samples, start);
  const curves = toneCurves(samples, refined.matrix, refined.weights, refined.totalWeight);
  const summary = summarise(samples, refined.matrix, curves);
  return {
    matrix: refined.matrix,
    curves,
    inliers: summary.inliers,
    drift: summary.drift,
  };
}

/**
 * Apply a colour fit to an image in place (RGB only).
 * @param {Image} image
 * @param {ColorFit} fit
 */
export function applyColor(image, fit) {
  const matrix = fit.matrix;
  const curves = fit.curves;
  if (matrix[0] === 1 && matrix[1] === 0 && matrix[2] === 0 && matrix[3] === 0 &&
      matrix[4] === 0 && matrix[5] === 1 && matrix[6] === 0 && matrix[7] === 0 &&
      matrix[8] === 0 && matrix[9] === 0 && matrix[10] === 1 && matrix[11] === 0) {
    let zero = true;
    for (let c = 0; c < 3 && zero; c++) {
      for (let v = 0; v < 256; v++) {
        if (curves[c][v] !== 0) {
          zero = false;
          break;
        }
      }
    }
    if (zero) return;
  }
  const m0 = matrix[0];
  const m1 = matrix[1];
  const m2 = matrix[2];
  const m3 = matrix[3];
  const m4 = matrix[4];
  const m5 = matrix[5];
  const m6 = matrix[6];
  const m7 = matrix[7];
  const m8 = matrix[8];
  const m9 = matrix[9];
  const m10 = matrix[10];
  const m11 = matrix[11];
  const c0 = curves[0];
  const c1 = curves[1];
  const c2 = curves[2];
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    let vr = m0 * r + m1 * g + m2 * b + m3;
    if (vr < 0) vr = 0;
    else if (vr > 255) vr = 255;
    vr += c0[Math.round(vr)];
    let vg = m4 * r + m5 * g + m6 * b + m7;
    if (vg < 0) vg = 0;
    else if (vg > 255) vg = 255;
    vg += c1[Math.round(vg)];
    let vb = m8 * r + m9 * g + m10 * b + m11;
    if (vb < 0) vb = 0;
    else if (vb > 255) vb = 255;
    vb += c2[Math.round(vb)];
    data[i] = vr;
    data[i + 1] = vg;
    data[i + 2] = vb;
  }
}