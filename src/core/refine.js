/**
 * Robust Gauss-Newton refinement of an affine transform.
 * Samples the strongest gradient point in each cell of the original level,
 * fits the edit to those points with gain and offset as extra unknowns,
 * and down-weights outliers with Tukey weights so edited pixels lose their vote.
 * The transform is composed in normalised coordinates: X = (x - cx) / half,
 * moved by the parameters to (X', Y'), then u = A*X' + B*Y' + C, v = D*X' + E*Y' + F.
 */
import { transformAtScale, transformFromScale } from './image.js';

const MIN_POINTS = 30; // below this the fit is not trustworthy
const MIN_GRADIENT = 2; // flat points carry no alignment signal
const MAX_ITERATIONS = 12; // plenty for a coarse start to converge
const MAX_LINEAR_CHANGE = 0.1; // a step this large means the linearisation failed
const CONVERGED = 0.01; // corner movement below this is sub-pixel noise
const TUKEY = 4.685; // Tukey biweight constant for 95% efficiency

/**
 * Bilinear sample of a plane at fractional coordinates, clamped to the edges.
 * @param {{width:number, height:number, data:Float32Array}} plane
 * @param {number} u
 * @param {number} v
 * @returns {number}
 */
export function bilinear(plane, u, v) {
  const w = plane.width;
  const h = plane.height;
  const d = plane.data;
  const x0 = Math.floor(u);
  const y0 = Math.floor(v);
  const x1 = x0 + 1 < w ? x0 + 1 : w - 1;
  const y1 = y0 + 1 < h ? y0 + 1 : h - 1;
  const fx = u - x0;
  const fy = v - y0;
  const i00 = y0 * w + x0;
  const i10 = y0 * w + x1;
  const i01 = y1 * w + x0;
  const i11 = y1 * w + x1;
  const top = d[i00] + (d[i10] - d[i00]) * fx;
  const bot = d[i01] + (d[i11] - d[i01]) * fx;
  return top + (bot - top) * fy;
}

/**
 * Median of absolute values via a histogram, without sorting.
 * @param {Float32Array} values
 * @param {number} count number of leading entries to use
 * @returns {number}
 */
export function medianAbs(values, count) {
  const bins = new Uint32Array(1024);
  for (let i = 0; i < count; i++) {
    let b = Math.abs(values[i]) * 4 | 0;
    if (b > 1023) b = 1023;
    bins[b]++;
  }
  const target = count / 2;
  let cum = 0;
  for (let b = 0; b < 1024; b++) {
    cum += bins[b];
    if (cum > target) return (b + 0.5) / 4;
  }
  return 256;
}

/**
 * Median of signed values via a histogram, without sorting.
 * @param {Float32Array} values
 * @param {number} count number of leading entries to use
 * @returns {number}
 */
export function medianSigned(values, count) {
  const bins = new Uint32Array(512);
  for (let i = 0; i < count; i++) {
    let b = Math.floor(values[i] + 256);
    if (b < 0) b = 0;
    else if (b > 511) b = 511;
    bins[b]++;
  }
  const target = count / 2;
  let cum = 0;
  for (let b = 0; b < 512; b++) {
    cum += bins[b];
    if (cum > target) return b - 255.5;
  }
  return 0;
}

/**
 * Build the normalised-coordinate frame for a level transform.
 * @param {{a:number, b:number, c:number, d:number, e:number, f:number}} levelTransform
 * @param {number} width
 * @param {number} height
 * @returns {{A:number, B:number, C:number, D:number, E:number, F:number, cx:number, cy:number, half:number}}
 */
function startFrame(levelTransform, width, height) {
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const half = Math.max(width, height) / 2;
  return {
    A: levelTransform.a * half,
    B: levelTransform.b * half,
    C: levelTransform.a * cx + levelTransform.b * cy + levelTransform.c,
    D: levelTransform.d * half,
    E: levelTransform.e * half,
    F: levelTransform.d * cx + levelTransform.e * cy + levelTransform.f,
    cx,
    cy,
    half
  };
}

/**
 * Level transform for the current parameters, composed through the frame.
 * @param {number[]} params
 * @param {boolean} isSimilarity
 * @param {{A:number, B:number, C:number, D:number, E:number, F:number, cx:number, cy:number, half:number}} frame
 * @returns {{a:number, b:number, c:number, d:number, e:number, f:number}}
 */
function levelTransformFromParams(params, isSimilarity, frame) {
  const { A, B, C, D, E, F, cx, cy, half } = frame;
  if (isSimilarity) {
    const s = params[0];
    const th = params[1];
    const tx = params[2];
    const ty = params[3];
    const co = Math.cos(th);
    const si = Math.sin(th);
    const bx = -s * co * cx / half + s * si * cy / half + tx;
    const by = -s * si * cx / half - s * co * cy / half + ty;
    return {
      a: A * s * co / half + B * s * si / half,
      b: -A * s * si / half + B * s * co / half,
      c: A * bx + B * by + C,
      d: D * s * co / half + E * s * si / half,
      e: -D * s * si / half + E * s * co / half,
      f: D * bx + E * by + F
    };
  }
  const p = params[0];
  const q = params[1];
  const r = params[2];
  const s2 = params[3];
  const tx = params[4];
  const ty = params[5];
  return {
    a: A * p / half + B * r / half,
    b: A * q / half + B * s2 / half,
    c: -A * p * cx / half - A * q * cy / half + A * tx - B * r * cx / half - B * s2 * cy / half + B * ty + C,
    d: D * p / half + E * r / half,
    e: D * q / half + E * s2 / half,
    f: -D * p * cx / half - D * q * cy / half + D * tx - E * r * cx / half - E * s2 * cy / half + E * ty + F
  };
}

/**
 * Solve a dense linear system given as a flat row-major matrix.
 * @param {Float64Array} mat n*n entries, row-major
 * @param {Float64Array} rhs n entries
 * @param {number} n system size
 * @returns {Float64Array|null} solution, or null if singular
 */
export function solveLinear(mat, rhs, n) {
  const aug = new Float64Array(n * (n + 1));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) aug[i * (n + 1) + j] = mat[i * n + j];
    aug[i * (n + 1) + n] = rhs[i];
  }
  for (let col = 0; col < n; col++) {
    let piv = col;
    let best = Math.abs(aug[col * (n + 1) + col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(aug[r * (n + 1) + col]);
      if (v > best) {
        best = v;
        piv = r;
      }
    }
    if (best < 1e-12) return null;
    if (piv !== col) {
      for (let c = 0; c <= n; c++) {
        const t = aug[col * (n + 1) + c];
        aug[col * (n + 1) + c] = aug[piv * (n + 1) + c];
        aug[piv * (n + 1) + c] = t;
      }
    }
    const pv = aug[col * (n + 1) + col];
    for (let r = col + 1; r < n; r++) {
      const f = aug[r * (n + 1) + col] / pv;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) aug[r * (n + 1) + c] -= f * aug[col * (n + 1) + c];
    }
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = aug[i * (n + 1) + n];
    for (let j = i + 1; j < n; j++) s -= aug[i * (n + 1) + j] * x[j];
    x[i] = s / aug[i * (n + 1) + i];
  }
  return x;
}

/**
 * Keep only the strongest gradient point in each cell, so dense texture
 * cannot dominate the fit.
 * @param {{width:number, height:number, data:Float32Array}} plane
 * @returns {{xs:Int32Array, ys:Int32Array, values:Float32Array, count:number}}
 */
function strongestPoints(plane) {
  const W = plane.width;
  const H = plane.height;
  const od = plane.data;
  let cell = Math.max(W, H) < 200 ? 4 : 8;
  while (Math.ceil(W / cell) * Math.ceil(H / cell) > 40000) cell++;
  const ncx = Math.ceil(W / cell);
  const ncy = Math.ceil(H / cell);
  const bestMag = new Float32Array(ncx * ncy);
  const bestX = new Int32Array(ncx * ncy);
  const bestY = new Int32Array(ncx * ncy);
  for (let i = 0; i < bestMag.length; i++) bestMag[i] = -1;
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const idx = y * W + x;
      const gx = (od[idx + 1] - od[idx - 1]) * 0.5;
      const gy = (od[idx + W] - od[idx - W]) * 0.5;
      const mag = Math.sqrt(gx * gx + gy * gy);
      const ci = ((y / cell) | 0) * ncx + ((x / cell) | 0);
      if (mag > bestMag[ci]) {
        bestMag[ci] = mag;
        bestX[ci] = x;
        bestY[ci] = y;
      }
    }
  }
  let count = 0;
  for (let i = 0; i < bestMag.length; i++) {
    if (bestMag[i] >= MIN_GRADIENT) count++;
  }
  const xs = new Int32Array(count);
  const ys = new Int32Array(count);
  const values = new Float32Array(count);
  let k = 0;
  for (let i = 0; i < bestMag.length; i++) {
    if (bestMag[i] >= MIN_GRADIENT) {
      xs[k] = bestX[i];
      ys[k] = bestY[i];
      values[k] = od[bestY[i] * W + bestX[i]];
      k++;
    }
  }
  return { xs, ys, values, count };
}

/**
 * Allocate the per-point buffers shared by the refinement loop.
 * @param {number} count
 * @returns {{value:Float64Array, gradU:Float64Array, gradV:Float64Array, residual:Float64Array, weight:Float64Array, inside:Uint8Array, scratch:Float32Array}}
 */
function makeBuffers(count) {
  return {
    value: new Float64Array(count),
    gradU: new Float64Array(count),
    gradV: new Float64Array(count),
    residual: new Float64Array(count),
    weight: new Float64Array(count),
    inside: new Uint8Array(count),
    scratch: new Float32Array(count)
  };
}

/**
 * Sample the edit plane and its gradients at the transformed points.
 * @param {{xs:Int32Array, ys:Int32Array, values:Float32Array, count:number}} points
 * @param {{a:number, b:number, c:number, d:number, e:number, f:number}} current
 * @param {{width:number, height:number, data:Float32Array}} edit
 * @param {ReturnType<typeof makeBuffers>} buffers
 * @returns {number} how many points landed inside the edit
 */
function sampleEdit(points, current, edit, buffers) {
  let insideCount = 0;
  for (let i = 0; i < points.count; i++) {
    const u = current.a * points.xs[i] + current.b * points.ys[i] + current.c;
    const v = current.d * points.xs[i] + current.e * points.ys[i] + current.f;
    if (u < 1 || u > edit.width - 2 || v < 1 || v > edit.height - 2) {
      buffers.inside[i] = 0;
      continue;
    }
    buffers.inside[i] = 1;
    buffers.value[i] = bilinear(edit, u, v);
    buffers.gradU[i] = (bilinear(edit, u + 1, v) - bilinear(edit, u - 1, v)) * 0.5;
    buffers.gradV[i] = (bilinear(edit, u, v + 1) - bilinear(edit, u, v - 1)) * 0.5;
    insideCount++;
  }
  return insideCount;
}

/**
 * Residuals and Tukey weights from the current gain and offset.
 * @param {{xs:Int32Array, ys:Int32Array, values:Float32Array, count:number}} points
 * @param {number} gain
 * @param {number} offset
 * @param {ReturnType<typeof makeBuffers>} buffers
 * @returns {void}
 */
function robustWeights(points, gain, offset, buffers) {
  let insideCount = 0;
  for (let i = 0; i < points.count; i++) {
    if (!buffers.inside[i]) continue;
    buffers.residual[i] = gain * buffers.value[i] + offset - points.values[i];
    buffers.scratch[insideCount] = Math.abs(buffers.residual[i]);
    insideCount++;
  }
  const med = medianAbs(buffers.scratch, insideCount);
  const sTuk = Math.max(1.5, 1.4826 * med);
  const cTuk = TUKEY * sTuk;
  for (let i = 0; i < points.count; i++) {
    if (!buffers.inside[i]) {
      buffers.weight[i] = 0;
      continue;
    }
    const q = buffers.residual[i] / cTuk;
    buffers.weight[i] = Math.abs(q) >= 1 ? 0 : (1 - q * q) * (1 - q * q);
  }
}

/**
 * Accumulate the weighted normal equations into the system.
 * @param {{xs:Int32Array, ys:Int32Array, values:Float32Array, count:number}} points
 * @param {number[]} params
 * @param {boolean} isSimilarity
 * @param {{A:number, B:number, C:number, D:number, E:number, F:number, cx:number, cy:number, half:number}} frame
 * @param {ReturnType<typeof makeBuffers>} buffers
 * @param {{size:number, matrix:Float64Array, rhs:Float64Array, row:Float64Array}} system
 * @returns {void}
 */
function accumulate(points, params, isSimilarity, frame, buffers, system) {
  const nParam = system.size;
  const gain = params[nParam - 2];
  const co = isSimilarity ? Math.cos(params[1]) : 0;
  const si = isSimilarity ? Math.sin(params[1]) : 0;
  for (let i = 0; i < points.count; i++) {
    if (!buffers.inside[i] || buffers.weight[i] === 0) continue;
    const X = (points.xs[i] - frame.cx) / frame.half;
    const Y = (points.ys[i] - frame.cy) / frame.half;
    const gu = gain * (buffers.gradU[i] * frame.A + buffers.gradV[i] * frame.D);
    const gv = gain * (buffers.gradU[i] * frame.B + buffers.gradV[i] * frame.E);
    if (isSimilarity) {
      const Xr = co * X - si * Y;
      const Yr = si * X + co * Y;
      system.row[0] = gu * Xr + gv * Yr;
      system.row[1] = params[0] * (gv * Xr - gu * Yr);
      system.row[2] = gu;
      system.row[3] = gv;
      system.row[4] = buffers.value[i];
      system.row[5] = 1;
    } else {
      system.row[0] = gu * X;
      system.row[1] = gu * Y;
      system.row[2] = gv * X;
      system.row[3] = gv * Y;
      system.row[4] = gu;
      system.row[5] = gv;
      system.row[6] = buffers.value[i];
      system.row[7] = 1;
    }
    const w = buffers.weight[i];
    const r = buffers.residual[i];
    for (let a = 0; a < nParam; a++) {
      system.rhs[a] -= w * system.row[a] * r;
      for (let b = 0; b < nParam; b++) system.matrix[a * nParam + b] += w * system.row[a] * system.row[b];
    }
  }
}

/**
 * Largest corner displacement between two transforms, in level pixels.
 * @param {{a:number, b:number, c:number, d:number, e:number, f:number}} oldT
 * @param {{a:number, b:number, c:number, d:number, e:number, f:number}} newT
 * @param {number} width
 * @param {number} height
 * @returns {number}
 */
function cornerMovement(oldT, newT, width, height) {
  const corners = [[0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1]];
  let maxDisp = 0;
  for (let ci = 0; ci < 4; ci++) {
    const ou = oldT.a * corners[ci][0] + oldT.b * corners[ci][1] + oldT.c;
    const ov = oldT.d * corners[ci][0] + oldT.e * corners[ci][1] + oldT.f;
    const nu = newT.a * corners[ci][0] + newT.b * corners[ci][1] + newT.c;
    const nv = newT.d * corners[ci][0] + newT.e * corners[ci][1] + newT.f;
    maxDisp = Math.max(maxDisp, Math.abs(nu - ou), Math.abs(nv - ov));
  }
  return maxDisp;
}

/**
 * Refine a transform at one pyramid level, in similarity or affine mode.
 * @param {{a:number, b:number, c:number, d:number, e:number, f:number}} transform full-resolution transform
 * @param {number} level pyramid level of the original to refine at
 * @param {string} mode 'similarity' or 'affine'
 * @param {Array} originalPyramid luma planes, coarsest last
 * @param {Array} editPyramid luma planes, coarsest last
 * @returns {{a:number, b:number, c:number, d:number, e:number, f:number}} refined full-resolution transform
 */
export function refineTransform(transform, level, mode, originalPyramid, editPyramid) {
  const originalScale = 1 << level;
  // Edit pixels per original pixel at these two levels should be near 1.
  const editLevel = Math.max(0, Math.min(editPyramid.length - 1, Math.round(Math.log2(transform.a * originalScale))));
  const editScale = 1 << editLevel;
  const original = originalPyramid[level];
  const edited = editPyramid[editLevel];
  const levelTransform = transformAtScale(transform, originalScale, editScale);
  if (original.width < 3 || original.height < 3) return transform;
  const points = strongestPoints(original);
  if (points.count < MIN_POINTS) return transform;
  const frame = startFrame(levelTransform, original.width, original.height);
  const isSimilarity = mode === 'similarity';
  const nParam = isSimilarity ? 6 : 8;
  const params = isSimilarity ? [1, 0, 0, 0, 1, 0] : [1, 0, 0, 1, 0, 0, 1, 0];
  const buffers = makeBuffers(points.count);
  const system = {
    size: nParam,
    matrix: new Float64Array(nParam * nParam),
    rhs: new Float64Array(nParam),
    row: new Float64Array(nParam)
  };
  const startNorm = Math.sqrt(levelTransform.a * levelTransform.a + levelTransform.b * levelTransform.b + levelTransform.d * levelTransform.d + levelTransform.e * levelTransform.e) || 1;
  let current = levelTransformFromParams(params, isSimilarity, frame);
  for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
    const insideCount = sampleEdit(points, current, edited, buffers);
    if (insideCount < MIN_POINTS) return transform;
    if (iter === 0) {
      let k = 0;
      for (let i = 0; i < points.count; i++) {
        if (buffers.inside[i]) buffers.scratch[k++] = points.values[i] - buffers.value[i];
      }
      params[nParam - 2] = 1;
      params[nParam - 1] = medianSigned(buffers.scratch, insideCount);
    }
    robustWeights(points, params[nParam - 2], params[nParam - 1], buffers);
    system.matrix.fill(0);
    system.rhs.fill(0);
    accumulate(points, params, isSimilarity, frame, buffers, system);
    for (let a = 0; a < nParam; a++) system.matrix[a * nParam + a] += 1e-6 * system.matrix[a * nParam + a] + 1e-9;
    const delta = solveLinear(system.matrix, system.rhs, nParam);
    if (!delta) return transform;
    const previous = current;
    for (let p = 0; p < nParam; p++) params[p] += delta[p];
    current = levelTransformFromParams(params, isSimilarity, frame);
    const diffNorm = Math.sqrt((current.a - levelTransform.a) ** 2 + (current.b - levelTransform.b) ** 2 + (current.d - levelTransform.d) ** 2 + (current.e - levelTransform.e) ** 2);
    if (diffNorm / startNorm > MAX_LINEAR_CHANGE) return transform;
    if (cornerMovement(previous, current, original.width, original.height) < CONVERGED) break;
  }
  return transformFromScale(current, originalScale, editScale);
}