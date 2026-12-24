/**
 * Alignment: coarse exhaustive search, then robust Gauss-Newton refinement.
 * @module align
 */
import { pyramid, boxBlur, transformAtScale, transformFromScale } from './image.js';
import { bilinear, medianAbs, medianSigned, refineTransform } from './refine.js';

/** Levels above this size add time, not accuracy: the fit averages thousands of points, so it is far below a pixel. */
const MAX_REFINE_SIDE = 2000;
/** Corner movement in pixels below which the edit is used as is: resampling would only soften it. */
const IDENTITY_TOLERANCE = 0.15;
const TILE = 16;
const MIN_TILE_DEVIATION = 5;
const MATCH_CORRELATION = 0.6;
const SEARCH_SHARE = 0.12;
const SCALE_MIN = 0.86;
const SCALE_STEP = 0.02;
const SCALE_STEPS = 16;
const MAX_CANDIDATES = 6;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function makePlane(w, h) {
  return { width: w, height: h, data: new Float32Array(w * h) };
}

function pickLevel(pyr, maxSide) {
  for (let k = 0; k < pyr.length; k++) {
    if (Math.max(pyr[k].width, pyr[k].height) <= maxSide) return k;
  }
  return pyr.length - 1;
}

/**
 * The ways the edit's frame may map to the original's: stretched, cropped, extended.
 * @param {number} ow original width
 * @param {number} oh original height
 * @param {number} ew edited width
 * @param {number} eh edited height
 * @returns {Array<{t: object, uniform: boolean}>}
 */
function frameHypotheses(ow, oh, ew, eh) {
  const hypotheses = [];
  hypotheses.push({
    t: {
      a: ew / ow,
      b: 0,
      c: (ew / ow - 1) / 2,
      d: 0,
      e: eh / oh,
      f: (eh / oh - 1) / 2
    },
    uniform: false
  });
  if (Math.abs(ew * oh / (eh * ow) - 1) > 0.005) {
    const sMin = Math.min(ew / ow, eh / oh);
    const sMax = Math.max(ew / ow, eh / oh);
    hypotheses.push({
      t: {
        a: sMin,
        b: 0,
        c: (ew - 1) / 2 - sMin * (ow - 1) / 2,
        d: 0,
        e: sMin,
        f: (eh - 1) / 2 - sMin * (oh - 1) / 2
      },
      uniform: true
    });
    hypotheses.push({
      t: {
        a: sMax,
        b: 0,
        c: (ew - 1) / 2 - sMax * (ow - 1) / 2,
        d: 0,
        e: sMax,
        f: (eh - 1) / 2 - sMax * (oh - 1) / 2
      },
      uniform: true
    });
  }
  return hypotheses;
}

/**
 * Locally normalise a plane: minus local mean, over local deviation.
 * @param {{width: number, height: number, data: Float32Array}} plane
 * @returns {{width: number, height: number, data: Float32Array}}
 */
function localNormalize(plane) {
  const sq = makePlane(plane.width, plane.height);
  for (let i = 0; i < plane.data.length; i++) {
    const v = plane.data[i];
    sq.data[i] = v * v;
  }
  const b1 = boxBlur(plane, 4);
  const b2 = boxBlur(sq, 4);
  const out = makePlane(plane.width, plane.height);
  for (let i = 0; i < plane.data.length; i++) {
    const varr = b2.data[i] - b1.data[i] * b1.data[i];
    out.data[i] = (plane.data[i] - b1.data[i]) / (Math.sqrt(varr > 0 ? varr : 0) + 4);
  }
  return out;
}

/**
 * Correlation of the normalised original with one shifted, padded edit.
 * @returns {number|null} correlation, or null when the shift is not comparable
 */
function correlationAt(No, Ne, valid, cow, coh, pw, Rx, Ry, sx, sy) {
  let sNoNe = 0;
  let sNo2 = 0;
  let sNe2 = 0;
  let total = 0;
  let validCount = 0;
  for (let y = 0; y < coh; y++) {
    for (let x = y & 1; x < cow; x += 2) {
      total++;
      const pidx = (y + Ry + sy) * pw + (x + Rx + sx);
      if (!valid[pidx]) continue;
      validCount++;
      const no = No.data[y * cow + x];
      const ne = Ne.data[pidx];
      sNoNe += no * ne;
      sNo2 += no * no;
      sNe2 += ne * ne;
    }
  }
  if (total === 0 || validCount < 0.4 * total || sNo2 <= 0 || sNe2 <= 0) return null;
  return sNoNe / Math.sqrt(sNo2 * sNe2);
}

/**
 * Keep the best candidates, dropping near-duplicates of ones already kept.
 * @param {Array<{hyp: number, m: number, sx: number, sy: number, score: number}>} sorted
 * @returns {Array<{hyp: number, m: number, sx: number, sy: number, score: number}>}
 */
function pickDistinct(sorted) {
  const picked = [];
  for (const cand of sorted) {
    if (picked.length >= MAX_CANDIDATES) break;
    let dup = false;
    for (const p of picked) {
      if (p.hyp === cand.hyp && Math.abs(p.m - cand.m) <= 0.021 && Math.abs(p.sx - cand.sx) <= 1 && Math.abs(p.sy - cand.sy) <= 1) {
        dup = true;
        break;
      }
    }
    if (!dup) picked.push(cand);
  }
  return picked;
}

/**
 * Exhaustive search over frame hypotheses, scales and shifts on the coarse grid.
 * @returns {Array<object>} candidate full-resolution transforms, best first
 */
function coarseSearch(origPyr, editPyr, kCoarse, kEditCoarse, hypotheses) {
  const so = 1 << kCoarse;
  const se = 1 << kEditCoarse;
  const coarseO = origPyr[kCoarse];
  const coarseE = editPyr[kEditCoarse];
  const cow = coarseO.width;
  const coh = coarseO.height;
  const cew = coarseE.width;
  const ceh = coarseE.height;
  const No = localNormalize(coarseO);
  const baseRx = Math.ceil(SEARCH_SHARE * cow);
  const baseRy = Math.ceil(SEARCH_SHARE * coh);
  const allCandidates = [];
  for (let hi = 0; hi < hypotheses.length; hi++) {
    const tc = transformAtScale(hypotheses[hi].t, so, se);
    let Rx = baseRx;
    let Ry = baseRy;
    if (hypotheses[hi].uniform) {
      Rx += Math.ceil(Math.max(0, (cew / tc.a - cow) / 2));
      Ry += Math.ceil(Math.max(0, (ceh / tc.e - coh) / 2));
    }
    const cxo = (cow - 1) / 2;
    const cyo = (coh - 1) / 2;
    const uc = tc.a * cxo + tc.b * cyo + tc.c;
    const vc = tc.d * cxo + tc.e * cyo + tc.f;
    const pw = cow + 2 * Rx;
    const ph = coh + 2 * Ry;
    for (let mi = 0; mi < SCALE_STEPS; mi++) {
      const m = SCALE_MIN + mi * SCALE_STEP;
      const am = m * tc.a;
      const bm = m * tc.b;
      const dm = m * tc.d;
      const em = m * tc.e;
      const cm = uc - (am * cxo + bm * cyo);
      const fm = vc - (dm * cxo + em * cyo);
      const padded = makePlane(pw, ph);
      const valid = new Uint8Array(pw * ph);
      for (let py = 0; py < ph; py++) {
        for (let px = 0; px < pw; px++) {
          const x = px - Rx;
          const y = py - Ry;
          const u = am * x + bm * y + cm;
          const v = dm * x + em * y + fm;
          const idx = py * pw + px;
          if (u >= 0 && u <= cew - 1 && v >= 0 && v <= ceh - 1) valid[idx] = 1;
          padded.data[idx] = bilinear(coarseE, clamp(u, 0, cew - 1), clamp(v, 0, ceh - 1));
        }
      }
      const Ne = localNormalize(padded);
      for (let i = 0; i < valid.length; i++) {
        if (!valid[i]) Ne.data[i] = 0;
      }
      for (let sy = -Ry; sy <= Ry; sy++) {
        for (let sx = -Rx; sx <= Rx; sx++) {
          const score = correlationAt(No, Ne, valid, cow, coh, pw, Rx, Ry, sx, sy);
          if (score !== null) allCandidates.push({ hyp: hi, m, sx, sy, score });
        }
      }
    }
  }
  allCandidates.sort((a, b) => b.score - a.score);
  const picked = pickDistinct(allCandidates);
  const candidates = [];
  for (const p of picked) {
    const tc = transformAtScale(hypotheses[p.hyp].t, so, se);
    const cxo = (cow - 1) / 2;
    const cyo = (coh - 1) / 2;
    const uc = tc.a * cxo + tc.b * cyo + tc.c;
    const vc = tc.d * cxo + tc.e * cyo + tc.f;
    const am = p.m * tc.a;
    const bm = p.m * tc.b;
    const dm = p.m * tc.d;
    const em = p.m * tc.e;
    const cm = uc - (am * cxo + bm * cyo) + am * p.sx + bm * p.sy;
    const fm = vc - (dm * cxo + em * cyo) + dm * p.sx + em * p.sy;
    candidates.push(transformFromScale({ a: am, b: bm, c: cm, d: dm, e: em, f: fm }, so, se));
  }
  if (!picked.some(p => p.hyp === 0 && Math.abs(p.m - 1) < 1e-9 && p.sx === 0 && p.sy === 0)) {
    candidates.push({ ...hypotheses[0].t });
  }
  return candidates;
}

/**
 * Score for nearly flat pictures, where there are too few textured tiles to judge.
 * @returns {number} 1 when the stretched edit matches the original to within noise, else 0
 */
function flatScore(origPyr, editPyr, stretch) {
  const ko = pickLevel(origPyr, 96);
  const ke = Math.min(ko, editPyr.length - 1);
  const tl = transformAtScale(stretch, 1 << ko, 1 << ke);
  const O = origPyr[ko];
  const E = editPyr[ke];
  const diffs = new Float32Array(O.width * O.height);
  let n = 0;
  for (let y = 0; y < O.height; y++) {
    for (let x = 0; x < O.width; x++) {
      const u = tl.a * x + tl.b * y + tl.c;
      const v = tl.d * x + tl.e * y + tl.f;
      if (u < 0 || u > E.width - 1 || v < 0 || v > E.height - 1) continue;
      diffs[n++] = bilinear(E, u, v) - O.data[y * O.width + x];
    }
  }
  if (n === 0) return 0;
  const med = medianSigned(diffs, n);
  const devs = new Float32Array(n);
  for (let i = 0; i < n; i++) devs[i] = Math.abs(diffs[i] - med);
  return medianAbs(devs, n) < 12 ? 1 : 0;
}

/**
 * Replace a transform by the identity when the two images share a size and
 * every corner already lands within tolerance.
 * @returns {object} the identity transform, or the given transform unchanged
 */
function snapToIdentity(transform, ow, oh, ew, eh) {
  if (ow !== ew || oh !== eh) return transform;
  const corners = [[0, 0], [ow - 1, 0], [0, oh - 1], [ow - 1, oh - 1]];
  for (const [x, y] of corners) {
    if (Math.abs(transform.a * x + transform.b * y + transform.c - x) >= IDENTITY_TOLERANCE ||
        Math.abs(transform.d * x + transform.e * y + transform.f - y) >= IDENTITY_TOLERANCE) {
      return transform;
    }
  }
  return { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0 };
}

/**
 * Describe a transform in terms of shift, scale and rotation.
 * @param {object} transform full-resolution transform
 * @param {number} score match score, 0..1
 * @param {{ow: number, oh: number, ew: number, eh: number}} sizes
 * @returns {object}
 */
function describe(transform, score, sizes) {
  const cx = (sizes.ow - 1) / 2;
  const cy = (sizes.oh - 1) / 2;
  const u = transform.a * cx + transform.b * cy + transform.c;
  const v = transform.d * cx + transform.e * cy + transform.f;
  return {
    transform,
    score,
    shift: { x: (u - (sizes.ew - 1) / 2) * sizes.ow / sizes.ew, y: (v - (sizes.eh - 1) / 2) * sizes.oh / sizes.eh },
    scale: { x: transform.a * sizes.ow / sizes.ew, y: transform.e * sizes.oh / sizes.eh },
    rotation: Math.atan2(transform.d - transform.b, transform.a + transform.e) * 180 / Math.PI
  };
}

/**
 * Normalised cross-correlation score of `edited` warped by `transform` onto `original`.
 * @param {{width:number,height:number,data:Float32Array}} original
 * @param {{width:number,height:number,data:Float32Array}} edited
 * @param {{a:number,b:number,c:number,d:number,e:number,f:number}} transform
 * @returns {{score:number, textured:number}}
 */
export function matchScore(original, edited, transform) {
  const W = original.width;
  const H = original.height;
  const Ew = edited.width;
  const Eh = edited.height;
  const od = original.data;
  const samples = new Float32Array(TILE * TILE);
  let textured = 0;
  let covered = 0;
  let matched = 0;
  for (let ty = 0; ty + TILE <= H; ty += TILE) {
    for (let tx = 0; tx + TILE <= W; tx += TILE) {
      let mean = 0;
      for (let y = 0; y < TILE; y++) {
        for (let x = 0; x < TILE; x++) mean += od[(ty + y) * W + tx + x];
      }
      mean /= TILE * TILE;
      let varSum = 0;
      for (let y = 0; y < TILE; y++) {
        for (let x = 0; x < TILE; x++) {
          const d = od[(ty + y) * W + tx + x] - mean;
          varSum += d * d;
        }
      }
      if (Math.sqrt(varSum / (TILE * TILE)) < MIN_TILE_DEVIATION) continue;
      textured++;
      let outside = false;
      for (let y = 0; y < TILE && !outside; y++) {
        for (let x = 0; x < TILE; x++) {
          const u = transform.a * (tx + x) + transform.b * (ty + y) + transform.c;
          const v = transform.d * (tx + x) + transform.e * (ty + y) + transform.f;
          if (u < 0 || u > Ew - 1 || v < 0 || v > Eh - 1) {
            outside = true;
            break;
          }
          samples[y * TILE + x] = bilinear(edited, u, v);
        }
      }
      if (outside) continue;
      covered++;
      let meanE = 0;
      for (let i = 0; i < TILE * TILE; i++) meanE += samples[i];
      meanE /= TILE * TILE;
      let num = 0;
      let denO = 0;
      let denE = 0;
      for (let y = 0; y < TILE; y++) {
        for (let x = 0; x < TILE; x++) {
          const doff = od[(ty + y) * W + tx + x] - mean;
          const deff = samples[y * TILE + x] - meanE;
          num += doff * deff;
          denO += doff * doff;
          denE += deff * deff;
        }
      }
      if (denO > 0 && denE > 0 && num / Math.sqrt(denO * denE) > MATCH_CORRELATION) matched++;
    }
  }
  // A transform that pushes most of the picture out of the frame proves nothing with the few tiles left.
  if (covered < 4 || covered < 0.25 * textured) return { score: 0, textured };
  return { score: matched / covered, textured };
}

/**
 * Find the transform from original to edit coordinates, and a match score.
 * @param {{width:number,height:number,data:Float32Array}} original luma 0..255
 * @param {{width:number,height:number,data:Float32Array}} edited luma 0..255
 * @returns {{transform:object, score:number, shift:{x:number,y:number}, scale:{x:number,y:number}, rotation:number}}
 */
export function align(original, edited) {
  const ow = original.width;
  const oh = original.height;
  const ew = edited.width;
  const eh = edited.height;
  const origPyr = pyramid(original, 48);
  const editPyr = pyramid(edited, 48);
  const kCoarse = pickLevel(origPyr, 96);
  const kEditCoarse = pickLevel(editPyr, 192);
  const hypotheses = frameHypotheses(ow, oh, ew, eh);
  const candidates = coarseSearch(origPyr, editPyr, kCoarse, kEditCoarse, hypotheses);
  function scoreAt(tFull, maxSide) {
    const ko = pickLevel(origPyr, maxSide);
    const ke = pickLevel(editPyr, maxSide);
    return matchScore(origPyr[ko], editPyr[ke], transformAtScale(tFull, 1 << ko, 1 << ke));
  }
  let bestT = candidates[0];
  let bestScore = -1;
  for (const cand of candidates) {
    let t = refineTransform(cand, kCoarse, 'similarity', origPyr, editPyr);
    if (kCoarse > 0) t = refineTransform(t, kCoarse - 1, 'similarity', origPyr, editPyr);
    const sc = scoreAt(t, 384).score;
    if (sc > bestScore) {
      bestScore = sc;
      bestT = t;
    }
  }
  // Interpolating raw noise makes half-pixel positions look better than they are; a light blur removes that bias.
  const smooth = plane => Math.max(plane.width, plane.height) > MAX_REFINE_SIDE ? plane : boxBlur(plane, 1);
  const smoothOrig = origPyr.map(smooth);
  const smoothEdit = editPyr.map(smooth);
  let current = bestT;
  let lastSim = bestT;
  let didAffine = false;
  for (let k = kCoarse - 2; k >= 0; k--) {
    const longest = Math.max(origPyr[k].width, origPyr[k].height);
    if (longest > MAX_REFINE_SIDE) break;
    if (longest < 256) {
      current = refineTransform(current, k, 'similarity', smoothOrig, smoothEdit);
      lastSim = current;
    } else {
      current = refineTransform(current, k, 'affine', smoothOrig, smoothEdit);
      didAffine = true;
    }
  }
  if (didAffine) {
    if (scoreAt(current, 768).score < scoreAt(lastSim, 768).score - 0.01) current = lastSim;
  }
  current = snapToIdentity(current, ow, oh, ew, eh);
  const finalScore = scoreAt(current, 768);
  const sizes = { ow, oh, ew, eh };
  if (finalScore.textured < 4) {
    return describe({ ...hypotheses[0].t }, flatScore(origPyr, editPyr, hypotheses[0].t), sizes);
  }
  return describe(current, finalScore.score, sizes);
}