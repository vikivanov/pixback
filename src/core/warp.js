/**
 * @typedef {{ width: number, height: number, data: Uint8ClampedArray | Uint8Array }} Image
 * @typedef {{ a: number, b: number, c: number, d: number, e: number, f: number }} Transform
 */

import { downsampleImage, transformAtScale } from './image.js';

const EDGE_TOLERANCE = 2;

// Catmull-Rom (a = -0.5) weights, 256 phases x 4 taps, fixed point 1<<12.
const WEIGHTS = new Int32Array(256 * 4);

function cubicKernel(distance) {
  if (distance < 1) {
    return 1.5 * distance * distance * distance - 2.5 * distance * distance + 1;
  }
  if (distance < 2) {
    return -0.5 * distance * distance * distance + 2.5 * distance * distance - 4 * distance + 2;
  }
  return 0;
}

for (let phase = 0; phase < 256; phase++) {
  const t = phase / 256;
  const raw = [
    cubicKernel(1 + t),
    cubicKernel(t),
    cubicKernel(1 - t),
    cubicKernel(2 - t),
  ];
  let sum = 0;
  let largest = 0;
  for (let k = 0; k < 4; k++) {
    WEIGHTS[phase * 4 + k] = Math.round(raw[k] * 4096);
    sum += WEIGHTS[phase * 4 + k];
    if (raw[k] > raw[largest]) largest = k;
  }
  WEIGHTS[phase * 4 + largest] += 4096 - sum;
}

function splitCoordinate(value) {
  let base = Math.floor(value);
  let phase = Math.round((value - base) * 256);
  if (phase === 256) {
    base += 1;
    phase = 0;
  }
  return { base, phase };
}

function clampIndex(index, max) {
  return index < 0 ? 0 : index > max ? max : index;
}

/**
 * @param {Image} edited
 * @param {Transform} transform
 * @param {number} width
 * @param {number} height
 * @returns {Image}
 */
export function warpImage(edited, transform, width, height) {
  if (
    transform.a === 1 && transform.b === 0 && transform.c === 0 &&
    transform.d === 0 && transform.e === 1 && transform.f === 0 &&
    width === edited.width && height === edited.height
  ) {
    return { width, height, data: edited.data.slice() };
  }

  let source = edited;
  let t = transform;
  const scale = Math.max(Math.abs(transform.a), Math.abs(transform.e));
  if (scale > 1.5) {
    const factor = Math.round(scale);
    source = downsampleImage(edited, factor);
    t = transformAtScale(transform, 1, factor);
  }

  const out = new Uint8ClampedArray(width * height * 4);
  const srcData = source.data;
  const srcWidth = source.width;
  const srcHeight = source.height;

  const separable =
    (t.b === 0 && t.d === 0) ||
    (Math.abs(t.b) * height < 0.02 && Math.abs(t.d) * width < 0.02);

  if (separable) {
    const cx = (width - 1) / 2;
    const cy = (height - 1) / 2;
    const cOffset = t.b * cy;
    const fOffset = t.d * cx;

    // Per output column: four clamped source byte offsets and weights.
    const colOffsets = new Int32Array(width * 4);
    const colWeights = new Int32Array(width * 4);
    for (let x = 0; x < width; x++) {
      const { base, phase } = splitCoordinate(t.a * x + cOffset + t.c);
      const w = phase * 4;
      for (let k = 0; k < 4; k++) {
        colOffsets[x * 4 + k] = clampIndex(base - 1 + k, srcWidth - 1) * 4;
        colWeights[x * 4 + k] = WEIGHTS[w + k];
      }
    }

    // Ring buffer of 4 horizontally filtered rows, indexed by source row % 4.
    const ring = new Int32Array(4 * width * 4);
    const ringRow = new Int32Array(4).fill(-1);

    const ensureRow = (row) => {
      const slot = row & 3;
      if (ringRow[slot] === row) return slot;
      const rowBase = row * srcWidth * 4;
      const dstBase = slot * width * 4;
      for (let x = 0; x < width; x++) {
        const o = x * 4;
        const w0 = colWeights[o];
        const w1 = colWeights[o + 1];
        const w2 = colWeights[o + 2];
        const w3 = colWeights[o + 3];
        const p0 = rowBase + colOffsets[o];
        const p1 = rowBase + colOffsets[o + 1];
        const p2 = rowBase + colOffsets[o + 2];
        const p3 = rowBase + colOffsets[o + 3];
        ring[dstBase + o] = (w0 * srcData[p0] + w1 * srcData[p1] + w2 * srcData[p2] + w3 * srcData[p3]) >> 4;
        ring[dstBase + o + 1] = (w0 * srcData[p0 + 1] + w1 * srcData[p1 + 1] + w2 * srcData[p2 + 1] + w3 * srcData[p3 + 1]) >> 4;
        ring[dstBase + o + 2] = (w0 * srcData[p0 + 2] + w1 * srcData[p1 + 2] + w2 * srcData[p2 + 2] + w3 * srcData[p3 + 2]) >> 4;
        ring[dstBase + o + 3] = (w0 * srcData[p0 + 3] + w1 * srcData[p1 + 3] + w2 * srcData[p2 + 3] + w3 * srcData[p3 + 3]) >> 4;
      }
      ringRow[slot] = row;
      return slot;
    };

    for (let y = 0; y < height; y++) {
      const { base, phase } = splitCoordinate(t.e * y + fOffset + t.f);
      const w = phase * 4;
      const slots = [
        ensureRow(clampIndex(base - 1, srcHeight - 1)),
        ensureRow(clampIndex(base, srcHeight - 1)),
        ensureRow(clampIndex(base + 1, srcHeight - 1)),
        ensureRow(clampIndex(base + 2, srcHeight - 1)),
      ];
      const v0 = WEIGHTS[w];
      const v1 = WEIGHTS[w + 1];
      const v2 = WEIGHTS[w + 2];
      const v3 = WEIGHTS[w + 3];
      const r0 = slots[0] * width * 4;
      const r1 = slots[1] * width * 4;
      const r2 = slots[2] * width * 4;
      const r3 = slots[3] * width * 4;
      const dst = y * width * 4;
      for (let x = 0; x < width; x++) {
        const o = x * 4;
        for (let ch = 0; ch < 4; ch++) {
          const acc = v0 * ring[r0 + o + ch] + v1 * ring[r1 + o + ch] + v2 * ring[r2 + o + ch] + v3 * ring[r3 + o + ch];
          let value = (acc + (1 << 19)) >> 20;
          out[dst + o + ch] = value < 0 ? 0 : value > 255 ? 255 : value;
        }
      }
    }
    return { width, height, data: out };
  }

  // General path: 16 taps, via 4 horizontal intermediates per pixel.
  const horiz = new Int32Array(16); // 4 rows x 4 channels
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = t.a * x + t.b * y + t.c;
      const v = t.d * x + t.e * y + t.f;
      const hu = splitCoordinate(u);
      const hv = splitCoordinate(v);
      const hw = hu.phase * 4;
      const vw = hv.phase * 4;
      for (let j = 0; j < 4; j++) {
        const row = clampIndex(hv.base - 1 + j, srcHeight - 1) * srcWidth * 4;
        const w0 = WEIGHTS[hw];
        const w1 = WEIGHTS[hw + 1];
        const w2 = WEIGHTS[hw + 2];
        const w3 = WEIGHTS[hw + 3];
        const p0 = row + clampIndex(hu.base - 1, srcWidth - 1) * 4;
        const p1 = row + clampIndex(hu.base, srcWidth - 1) * 4;
        const p2 = row + clampIndex(hu.base + 1, srcWidth - 1) * 4;
        const p3 = row + clampIndex(hu.base + 2, srcWidth - 1) * 4;
        horiz[j * 4] = (w0 * srcData[p0] + w1 * srcData[p1] + w2 * srcData[p2] + w3 * srcData[p3]) >> 4;
        horiz[j * 4 + 1] = (w0 * srcData[p0 + 1] + w1 * srcData[p1 + 1] + w2 * srcData[p2 + 1] + w3 * srcData[p3 + 1]) >> 4;
        horiz[j * 4 + 2] = (w0 * srcData[p0 + 2] + w1 * srcData[p1 + 2] + w2 * srcData[p2 + 2] + w3 * srcData[p3 + 2]) >> 4;
        horiz[j * 4 + 3] = (w0 * srcData[p0 + 3] + w1 * srcData[p1 + 3] + w2 * srcData[p2 + 3] + w3 * srcData[p3 + 3]) >> 4;
      }
      const dst = (y * width + x) * 4;
      for (let ch = 0; ch < 4; ch++) {
        const acc =
          WEIGHTS[vw] * horiz[ch] +
          WEIGHTS[vw + 1] * horiz[4 + ch] +
          WEIGHTS[vw + 2] * horiz[8 + ch] +
          WEIGHTS[vw + 3] * horiz[12 + ch];
        let value = (acc + (1 << 19)) >> 20;
        out[dst + ch] = value < 0 ? 0 : value > 255 ? 255 : value;
      }
    }
  }
  return { width, height, data: out };
}

/**
 * @param {Transform} transform
 * @param {number} editWidth
 * @param {number} editHeight
 * @param {number} width
 * @param {number} height
 * @param {number} factor
 * @returns {{ valid: Uint8Array, percent: number }}
 */
export function coverage(transform, editWidth, editHeight, width, height, factor) {
  const gridWidth = Math.ceil(width / factor);
  const gridHeight = Math.ceil(height / factor);
  const valid = new Uint8Array(gridWidth * gridHeight);
  const scaleX = Math.abs(transform.a);
  const scaleY = Math.abs(transform.e);
  const marginX = EDGE_TOLERANCE * Math.max(1, scaleX) - 0.5 * factor * scaleX;
  const marginY = EDGE_TOLERANCE * Math.max(1, scaleY) - 0.5 * factor * scaleY;
  let count = 0;
  for (let j = 0; j < gridHeight; j++) {
    const y = Math.min((j + 0.5) * factor - 0.5, height - 1);
    for (let i = 0; i < gridWidth; i++) {
      const x = Math.min((i + 0.5) * factor - 0.5, width - 1);
      const u = transform.a * x + transform.b * y + transform.c;
      const v = transform.d * x + transform.e * y + transform.f;
      if (u >= -marginX && u <= editWidth - 1 + marginX && v >= -marginY && v <= editHeight - 1 + marginY) {
        valid[j * gridWidth + i] = 1;
        count++;
      }
    }
  }
  return { valid, percent: (count / (gridWidth * gridHeight)) * 100 };
}
