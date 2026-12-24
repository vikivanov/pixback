/**
 * Local drift correction.
 *
 * After the global colour fit a slow local difference can remain. It is
 * measured where nothing changed and interpolated under the edits, so
 * that pasted regions meet the photo at the same colour.
 *
 * @typedef {{ width: number, height: number, data: Uint8ClampedArray }} Image
 * @typedef {{ width: number, height: number, data: Float32Array }} Plane
 * @typedef {{ width: number, height: number, data: Float32Array }} DriftField
 */

const CELL = 16;
const MAX_DRIFT = 16;

/**
 * Measure the mean original-minus-corrected difference in each cell.
 * @param {Image} original
 * @param {Image} corrected
 * @param {Plane} diff
 * @param {Uint8Array} valid
 * @param {number} threshold
 * @returns {{ width: number, height: number, values: Float64Array, weights: Float64Array, total: number }}
 */
function measureCells(original, corrected, diff, valid, threshold) {
  const w = original.width;
  const h = original.height;
  const gw = Math.ceil(w / CELL);
  const gh = Math.ceil(h / CELL);
  const sums = new Float64Array(gw * gh * 3);
  const counts = new Float64Array(gw * gh);
  const oData = original.data;
  const cData = corrected.data;
  const dData = diff.data;
  let total = 0;
  for (let y = 0; y < h; y++) {
    const cy = (y / CELL) | 0;
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (valid[idx] !== 1) {
        continue;
      }
      if (!(dData[idx] < threshold)) {
        continue;
      }
      const cell = cy * gw + ((x / CELL) | 0);
      counts[cell]++;
      const base = cell * 3;
      const p = idx * 4;
      sums[base] += oData[p] - cData[p];
      sums[base + 1] += oData[p + 1] - cData[p + 1];
      sums[base + 2] += oData[p + 2] - cData[p + 2];
      total++;
    }
  }
  const values = new Float64Array(gw * gh * 3);
  const weights = new Float64Array(gw * gh);
  for (let cell = 0; cell < gw * gh; cell++) {
    if (counts[cell] > 0) {
      values[cell * 3] = sums[cell * 3] / counts[cell];
      values[cell * 3 + 1] = sums[cell * 3 + 1] / counts[cell];
      values[cell * 3 + 2] = sums[cell * 3 + 2] / counts[cell];
    }
    weights[cell] = counts[cell] / (CELL * CELL);
  }
  return { width: gw, height: gh, values, weights, total };
}

/**
 * Build the next coarser level by weighted averaging each 2x2 block.
 * @param {{ width: number, height: number, values: Float64Array, weights: Float64Array }} prev
 * @returns {{ width: number, height: number, values: Float64Array, weights: Float64Array }}
 */
function halveLevel(prev) {
  const nw = Math.ceil(prev.width / 2);
  const nh = Math.ceil(prev.height / 2);
  const values = new Float64Array(nw * nh * 3);
  const weights = new Float64Array(nw * nh);
  for (let cy = 0; cy < nh; cy++) {
    for (let cx = 0; cx < nw; cx++) {
      let sumW = 0;
      let s0 = 0;
      let s1 = 0;
      let s2 = 0;
      for (let dy = 0; dy < 2; dy++) {
        const py = cy * 2 + dy;
        if (py >= prev.height) {
          continue;
        }
        for (let dx = 0; dx < 2; dx++) {
          const px = cx * 2 + dx;
          if (px >= prev.width) {
            continue;
          }
          const wt = prev.weights[py * prev.width + px];
          if (wt === 0) {
            continue;
          }
          sumW += wt;
          s0 += wt * prev.values[(py * prev.width + px) * 3];
          s1 += wt * prev.values[(py * prev.width + px) * 3 + 1];
          s2 += wt * prev.values[(py * prev.width + px) * 3 + 2];
        }
      }
      const cell = cy * nw + cx;
      if (sumW > 0) {
        values[cell * 3] = s0 / sumW;
        values[cell * 3 + 1] = s1 / sumW;
        values[cell * 3 + 2] = s2 / sumW;
        weights[cell] = Math.min(1, sumW);
      }
    }
  }
  return { width: nw, height: nh, values, weights };
}

/**
 * Fill a level from the coarser level below it, keeping measured cells
 * in proportion to their weight and interpolating the rest.
 * @param {{ width: number, height: number, values: Float64Array, weights: Float64Array }} level
 * @param {{ width: number, height: number, values: Float64Array, weights: Float64Array }} coarse
 */
function fillFromCoarser(level, coarse) {
  for (let y = 0; y < level.height; y++) {
    const cyPos = (y + 0.5) * (coarse.height / level.height) - 0.5;
    let y0;
    let y1;
    let fy;
    if (cyPos <= 0) {
      y0 = 0;
      y1 = 0;
      fy = 0;
    } else if (cyPos >= coarse.height - 1) {
      y0 = coarse.height - 1;
      y1 = y0;
      fy = 0;
    } else {
      y0 = Math.floor(cyPos);
      y1 = y0 + 1;
      fy = cyPos - y0;
    }
    for (let x = 0; x < level.width; x++) {
      const cxPos = (x + 0.5) * (coarse.width / level.width) - 0.5;
      let x0;
      let x1;
      let fx;
      if (cxPos <= 0) {
        x0 = 0;
        x1 = 0;
        fx = 0;
      } else if (cxPos >= coarse.width - 1) {
        x0 = coarse.width - 1;
        x1 = x0;
        fx = 0;
      } else {
        x0 = Math.floor(cxPos);
        x1 = x0 + 1;
        fx = cxPos - x0;
      }
      const cell = y * level.width + x;
      const wt = level.weights[cell];
      for (let c = 0; c < 3; c++) {
        const v00 = coarse.values[(y0 * coarse.width + x0) * 3 + c];
        const v10 = coarse.values[(y0 * coarse.width + x1) * 3 + c];
        const v01 = coarse.values[(y1 * coarse.width + x0) * 3 + c];
        const v11 = coarse.values[(y1 * coarse.width + x1) * 3 + c];
        const top = v00 * (1 - fx) + v10 * fx;
        const bottom = v01 * (1 - fx) + v11 * fx;
        const coarseVal = top * (1 - fy) + bottom * fy;
        level.values[cell * 3 + c] = level.values[cell * 3 + c] * wt + coarseVal * (1 - wt);
      }
    }
  }
}

/**
 * Clamp the finest level to the allowed drift and smooth it with a 3x3 mean.
 * @param {Float64Array} values
 * @param {number} gw
 * @param {number} gh
 * @returns {Float32Array}
 */
function clampAndSmooth(values, gw, gh) {
  for (let i = 0; i < values.length; i++) {
    if (values[i] > MAX_DRIFT) {
      values[i] = MAX_DRIFT;
    } else if (values[i] < -MAX_DRIFT) {
      values[i] = -MAX_DRIFT;
    }
  }
  const data = new Float32Array(gw * gh * 3);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = Math.min(gh - 1, Math.max(0, y + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const nx = Math.min(gw - 1, Math.max(0, x + dx));
            sum += values[(ny * gw + nx) * 3 + c];
          }
        }
        data[(y * gw + x) * 3 + c] = sum / 9;
      }
    }
  }
  return data;
}

/**
 * Build the low-resolution drift field (original - corrected) from unchanged pixels.
 * @param {Image} original
 * @param {Image} corrected
 * @param {Plane} diff
 * @param {Uint8Array} valid
 * @param {number} threshold
 * @returns {DriftField}
 */
export function driftField(original, corrected, diff, valid, threshold) {
  const gw = Math.ceil(original.width / CELL);
  const gh = Math.ceil(original.height / CELL);
  const level0 = measureCells(original, corrected, diff, valid, threshold);
  if (level0.total === 0) {
    return { width: gw, height: gh, data: new Float32Array(gw * gh * 3) };
  }
  const levels = [level0];
  while (levels[levels.length - 1].width > 1 || levels[levels.length - 1].height > 1) {
    levels.push(halveLevel(levels[levels.length - 1]));
  }
  for (let li = levels.length - 2; li >= 0; li--) {
    fillFromCoarser(levels[li], levels[li + 1]);
  }
  const data = clampAndSmooth(levels[0].values, gw, gh);
  return { width: gw, height: gh, data };
}

/**
 * Add a drift field to a full-size image in place (RGB only).
 * @param {Image} image
 * @param {DriftField} field
 * @param {number} factor
 */
export function applyDrift(image, field, factor) {
  const w = image.width;
  const h = image.height;
  const fw = field.width;
  const fh = field.height;
  const cellSize = CELL * factor;
  const invCell = 1 / cellSize;
  const fdata = field.data;
  const data = image.data;
  const rowBuf = new Float32Array(fw * 3);
  for (let y = 0; y < h; y++) {
    const fy = (y + 0.5) * invCell - 0.5;
    let y0;
    let y1;
    let ty;
    if (fy <= 0) {
      y0 = 0;
      y1 = 0;
      ty = 0;
    } else if (fy >= fh - 1) {
      y0 = fh - 1;
      y1 = y0;
      ty = 0;
    } else {
      y0 = Math.floor(fy);
      y1 = y0 + 1;
      ty = fy - y0;
    }
    if (y0 === y1) {
      rowBuf.set(fdata.subarray(y0 * fw * 3, (y0 + 1) * fw * 3));
    } else {
      const a = 1 - ty;
      for (let i = 0; i < fw; i++) {
        const o0 = (y0 * fw + i) * 3;
        const o1 = (y1 * fw + i) * 3;
        rowBuf[i * 3] = fdata[o0] * a + fdata[o1] * ty;
        rowBuf[i * 3 + 1] = fdata[o0 + 1] * a + fdata[o1 + 1] * ty;
        rowBuf[i * 3 + 2] = fdata[o0 + 2] * a + fdata[o1 + 2] * ty;
      }
    }
    let fx = 0.5 * invCell - 0.5;
    let base = y * w * 4;
    for (let x = 0; x < w; x++) {
      let x0;
      let x1;
      let tx;
      if (fx <= 0) {
        x0 = 0;
        x1 = 0;
        tx = 0;
      } else if (fx >= fw - 1) {
        x0 = fw - 1;
        x1 = x0;
        tx = 0;
      } else {
        x0 = Math.floor(fx);
        x1 = x0 + 1;
        tx = fx - x0;
      }
      if (x0 === x1) {
        data[base] += rowBuf[x0 * 3];
        data[base + 1] += rowBuf[x0 * 3 + 1];
        data[base + 2] += rowBuf[x0 * 3 + 2];
      } else {
        const a = 1 - tx;
        data[base] += rowBuf[x0 * 3] * a + rowBuf[x1 * 3] * tx;
        data[base + 1] += rowBuf[x0 * 3 + 1] * a + rowBuf[x1 * 3 + 1] * tx;
        data[base + 2] += rowBuf[x0 * 3 + 2] * a + rowBuf[x1 * 3 + 2] * tx;
      }
      base += 4;
      fx += invCell;
    }
  }
}