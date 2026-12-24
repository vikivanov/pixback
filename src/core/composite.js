import { chamfer } from './regions.js';

/**
 * Build a work-grid alpha (0..255) from region labels, paint and validity.
 *
 * @param {object} options
 * @param {Int32Array} options.labels 0 = none, else 1 + index into regions
 * @param {Array<{id: number}>} options.regions
 * @param {Set<number>} options.disabled Ids of rejected regions
 * @param {Uint8Array|null} options.paint 0 = automatic, 1 = always edit, 2 = always original
 * @param {Uint8Array} options.valid 1 where the edit covers the original
 * @param {Uint16Array|null} options.invalidDistance Chamfer distance to nearest invalid pixel, or null
 * @param {number} options.factor Work-grid downsample factor
 * @param {number} options.gridWidth
 * @param {number} options.gridHeight
 * @param {number} options.feather Feather width in original pixels, >= 0
 * @returns {Uint8Array} Alpha on the work grid
 */
export function buildAlpha({ labels, regions, disabled, paint, valid, invalidDistance, factor, gridWidth, gridHeight, feather }) {
  const n = gridWidth * gridHeight;
  const alpha = new Uint8Array(n);
  const core = new Uint8Array(n);

  const enabledByLabel = new Uint8Array(regions.length + 1);
  for (let i = 1; i <= regions.length; i++) {
    enabledByLabel[i] = !disabled.has(regions[i - 1].id) ? 1 : 0;
  }

  let anyCore = false;
  for (let i = 0; i < n; i++) {
    if (!valid[i]) continue;
    let isCore = false;
    if (paint !== null && paint[i] === 1) {
      isCore = true;
    } else if (paint !== null && paint[i] === 2) {
      isCore = false;
    } else if (labels[i] !== 0 && enabledByLabel[labels[i]]) {
      isCore = true;
    }
    if (isCore) {
      core[i] = 1;
      anyCore = true;
    }
  }
  if (!anyCore) return alpha;

  const dist = chamfer(core, gridWidth, gridHeight);
  const F = 3 * feather / factor;
  if (F <= 0) {
    for (let i = 0; i < n; i++) alpha[i] = dist[i] === 0 ? 255 : 0;
    return alpha;
  }

  const lutSize = Math.min(65001, Math.ceil(F) + 1);
  const lut = new Uint8Array(lutSize);
  lut[0] = 255;
  for (let d = 1; d < lutSize; d++) {
    if (d < F) {
      const t = 1 - d / F;
      lut[d] = Math.round(255 * t * t * (3 - 2 * t));
    } else {
      lut[d] = 0;
    }
  }
  for (let i = 0; i < n; i++) {
    const d = dist[i];
    alpha[i] = d < lutSize ? lut[d] : 0;
  }

  if (invalidDistance !== null) {
    const fadeLut = new Float32Array(lutSize);
    for (let d = 0; d < lutSize; d++) {
      if (d >= F) {
        fadeLut[d] = 1;
      } else {
        const t = d / F;
        fadeLut[d] = t * t * (3 - 2 * t);
      }
    }
    for (let i = 0; i < n; i++) {
      if (!valid[i] || (paint !== null && paint[i] === 2)) {
        alpha[i] = 0;
        continue;
      }
      if (alpha[i] !== 0) {
        const d = invalidDistance[i];
        if (d < F) alpha[i] = Math.round(alpha[i] * fadeLut[d]);
      }
    }
  } else {
    for (let i = 0; i < n; i++) {
      if (!valid[i] || (paint !== null && paint[i] === 2)) alpha[i] = 0;
    }
  }
  return alpha;
}

/**
 * Blend the colour-corrected edit over the original using work-grid alpha.
 *
 * @param {{width: number, height: number, data: Uint8ClampedArray}} original
 * @param {{width: number, height: number, data: Uint8ClampedArray}} aligned
 * @param {Uint8Array} alpha Alpha on the work grid
 * @param {number} gridWidth
 * @param {number} gridHeight
 * @param {number} factor Work-grid downsample factor
 * @returns {{image: {width: number, height: number, data: Uint8ClampedArray}, mask: Uint8Array, exactPercent: number, maskPercent: number}}
 */
export function blend(original, aligned, alpha, gridWidth, gridHeight, factor) {
  const width = original.width;
  const height = original.height;
  const total = width * height;
  const origData = original.data;
  const editData = aligned.data;
  const outData = new Uint8ClampedArray(origData);
  const mask = new Uint8Array(total);

  function blendPixel(off, m) {
    const o0 = origData[off];
    const o1 = origData[off + 1];
    const o2 = origData[off + 2];
    const o3 = origData[off + 3];
    if (m === 255) {
      const e0 = editData[off];
      const e1 = editData[off + 1];
      const e2 = editData[off + 2];
      const e3 = editData[off + 3];
      outData[off] = e0;
      outData[off + 1] = e1;
      outData[off + 2] = e2;
      outData[off + 3] = e3;
      return o0 === e0 && o1 === e1 && o2 === e2 && o3 === e3;
    }
    const r = Math.round(o0 + (editData[off] - o0) * m / 255);
    const g = Math.round(o1 + (editData[off + 1] - o1) * m / 255);
    const b = Math.round(o2 + (editData[off + 2] - o2) * m / 255);
    const a = Math.round(o3 + (editData[off + 3] - o3) * m / 255);
    outData[off] = r;
    outData[off + 1] = g;
    outData[off + 2] = b;
    outData[off + 3] = a;
    return r === o0 && g === o1 && b === o2 && a === o3;
  }

  const rowHas = new Uint8Array(gridHeight);
  const rowMin = new Int32Array(gridHeight);
  const rowMax = new Int32Array(gridHeight);
  for (let gy = 0; gy < gridHeight; gy++) {
    const base = gy * gridWidth;
    let min = gridWidth;
    let max = -1;
    for (let gx = 0; gx < gridWidth; gx++) {
      if (alpha[base + gx] !== 0) {
        if (gx < min) min = gx;
        if (gx > max) max = gx;
      }
    }
    if (max !== -1) {
      rowHas[gy] = 1;
      rowMin[gy] = min;
      rowMax[gy] = max;
    }
  }

  let exactCount = 0;
  let maskCount = 0;

  if (factor === 1) {
    for (let y = 0; y < height; y++) {
      if (!rowHas[y]) {
        exactCount += width;
        continue;
      }
      const minX = rowMin[y];
      const maxX = rowMax[y];
      exactCount += minX + (width - 1 - maxX);
      const base = y * width;
      const offBase = base * 4;
      for (let x = minX; x <= maxX; x++) {
        const m = alpha[base + x];
        if (m === 0) {
          exactCount++;
          continue;
        }
        mask[base + x] = m;
        maskCount++;
        if (blendPixel(offBase + x * 4, m)) exactCount++;
      }
    }
  } else {
    const colX0 = new Int32Array(width);
    const colX1 = new Int32Array(width);
    const colFx = new Float64Array(width);
    for (let x = 0; x < width; x++) {
      let gx = (x + 0.5) / factor - 0.5;
      if (gx < 0) gx = 0;
      else if (gx > gridWidth - 1) gx = gridWidth - 1;
      const x0 = Math.floor(gx);
      const x1 = x0 + 1 < gridWidth ? x0 + 1 : x0;
      colX0[x] = x0;
      colX1[x] = x1;
      colFx[x] = x1 === x0 ? 0 : gx - x0;
    }

    for (let y = 0; y < height; y++) {
      let gy = (y + 0.5) / factor - 0.5;
      if (gy < 0) gy = 0;
      else if (gy > gridHeight - 1) gy = gridHeight - 1;
      const y0 = Math.floor(gy);
      const y1 = y0 + 1 < gridHeight ? y0 + 1 : y0;
      const fy = y1 === y0 ? 0 : gy - y0;
      if (!rowHas[y0] && !rowHas[y1]) {
        exactCount += width;
        continue;
      }
      let minCol;
      let maxCol;
      if (rowHas[y0] && rowHas[y1]) {
        minCol = rowMin[y0] < rowMin[y1] ? rowMin[y0] : rowMin[y1];
        maxCol = rowMax[y0] > rowMax[y1] ? rowMax[y0] : rowMax[y1];
      } else if (rowHas[y0]) {
        minCol = rowMin[y0];
        maxCol = rowMax[y0];
      } else {
        minCol = rowMin[y1];
        maxCol = rowMax[y1];
      }
      let xStart = Math.ceil(factor * (minCol - 0.5) - 0.5);
      if (xStart < 0) xStart = 0;
      let xEnd = Math.ceil(factor * (maxCol + 1.5) - 0.5) - 1;
      if (xEnd >= width) xEnd = width - 1;
      while (xStart < width && colX1[xStart] < minCol) xStart++;
      while (xStart > 0 && colX1[xStart - 1] >= minCol) xStart--;
      while (xEnd >= 0 && colX0[xEnd] > maxCol) xEnd--;
      while (xEnd + 1 < width && colX0[xEnd + 1] <= maxCol) xEnd++;
      if (xStart > xEnd) {
        exactCount += width;
        continue;
      }
      exactCount += xStart + (width - 1 - xEnd);
      const row0Base = y0 * gridWidth;
      const row1Base = y1 * gridWidth;
      const base = y * width;
      const offBase = base * 4;
      for (let x = xStart; x <= xEnd; x++) {
        const x0 = colX0[x];
        const x1 = colX1[x];
        const fx = colFx[x];
        let v;
        if (y0 === y1) {
          v = (1 - fx) * alpha[row0Base + x0] + fx * alpha[row0Base + x1];
        } else if (fx === 0) {
          v = (1 - fy) * alpha[row0Base + x0] + fy * alpha[row1Base + x0];
        } else {
          v = (1 - fy) * ((1 - fx) * alpha[row0Base + x0] + fx * alpha[row0Base + x1])
            + fy * ((1 - fx) * alpha[row1Base + x0] + fx * alpha[row1Base + x1]);
        }
        const m = Math.round(v);
        if (m === 0) {
          exactCount++;
          continue;
        }
        mask[base + x] = m;
        maskCount++;
        if (blendPixel(offBase + x * 4, m)) exactCount++;
      }
    }
  }

  return {
    image: { width, height, data: outData },
    mask,
    exactPercent: 100 * exactCount / total,
    maskPercent: 100 * maskCount / total,
  };
}