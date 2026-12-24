/**
 * Deterministic synthetic image pairs with a known edit mask.
 * Used by tests and by scripts/bench.js. No dependencies.
 *
 * @typedef {{ width: number, height: number, data: Uint8ClampedArray | Uint8Array }} Image
 */

/**
 * mulberry32 PRNG: same seed, same sequence, on every platform.
 * @param {number} seed
 * @returns {() => number} values in [0, 1)
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {number} rng
 * @returns {number} integer in 40..215
 */
function mutedChannel(rng) {
  return 40 + Math.floor(rng() * 176);
}

/**
 * Random value-noise grid for bilinear interpolation.
 * @param {number} width
 * @param {number} height
 * @param {number} cell
 * @param {number} amplitude
 * @param {() => number} rng
 * @returns {{ nx: number, ny: number, data: Float32Array }}
 */
function noiseGrid(width, height, cell, amplitude, rng) {
  const nx = Math.ceil(width / cell) + 1;
  const ny = Math.ceil(height / cell) + 1;
  const data = new Float32Array(nx * ny);
  for (let i = 0; i < data.length; i++) data[i] = (rng() * 2 - 1) * amplitude;
  return { nx, ny, data };
}

/**
 * Bilinear sample of a noise grid at pixel (x, y).
 * @param {{ nx: number, ny: number, data: Float32Array }} grid
 * @param {number} cell
 * @param {number} x
 * @param {number} y
 * @returns {number}
 */
function sampleGrid(grid, cell, x, y) {
  const gx = x / cell;
  const gy = y / cell;
  const x0 = Math.min(Math.floor(gx), grid.nx - 2);
  const y0 = Math.min(Math.floor(gy), grid.ny - 2);
  const fx = Math.min(Math.max(gx - x0, 0), 1);
  const fy = Math.min(Math.max(gy - y0, 0), 1);
  const i00 = y0 * grid.nx + x0;
  const top = grid.data[i00] * (1 - fx) + grid.data[i00 + 1] * fx;
  const bottom = grid.data[i00 + grid.nx] * (1 - fx) + grid.data[i00 + grid.nx + 1] * fx;
  return top * (1 - fy) + bottom * fy;
}

/**
 * A photo-like scene: gradient, ~60 shaded shapes, two scales of
 * bilinear value noise and per-pixel noise. Texture everywhere.
 * @param {number} width
 * @param {number} height
 * @param {number} [seed=1]
 * @returns {Image}
 */
export function makePhoto(width, height, seed = 1) {
  const rng = mulberry32(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  const c1 = [mutedChannel(rng), mutedChannel(rng), mutedChannel(rng)];
  const c2 = [mutedChannel(rng), mutedChannel(rng), mutedChannel(rng)];
  const dx = Math.max(1, width - 1);
  const dy = Math.max(1, height - 1);

  for (let y = 0; y < height; y++) {
    const ty = y / dy;
    for (let x = 0; x < width; x++) {
      const t = (x / dx + ty) * 0.5;
      const i = (y * width + x) * 4;
      data[i] = Math.round(c1[0] + (c2[0] - c1[0]) * t);
      data[i + 1] = Math.round(c1[1] + (c2[1] - c1[1]) * t);
      data[i + 2] = Math.round(c1[2] + (c2[2] - c1[2]) * t);
      data[i + 3] = 255;
    }
  }

  for (let s = 0; s < 60; s++) {
    const w = Math.max(1, Math.round(width * (0.01 + rng() * 0.24)));
    const h = Math.max(1, Math.round(height * (0.01 + rng() * 0.24)));
    const x0 = Math.floor(rng() * Math.max(1, width - w + 1));
    const y0 = Math.floor(rng() * Math.max(1, height - h + 1));
    const r = mutedChannel(rng);
    const g = mutedChannel(rng);
    const b = mutedChannel(rng);
    const ellipse = rng() < 0.5;
    const cx = x0 + w / 2;
    const cy = y0 + h / 2;
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        let shade;
        if (ellipse) {
          const nx = (x + 0.5 - cx) / (w / 2);
          const ny = (y + 0.5 - cy) / (h / 2);
          const d2 = nx * nx + ny * ny;
          if (d2 > 1) continue;
          shade = 1 + 0.12 * (1 - d2) - 0.06 * ny;
        } else {
          shade = 0.94 + 0.12 * ((x - x0 + 0.5) / w) - 0.04 * ((y - y0 + 0.5) / h);
        }
        const i = (y * width + x) * 4;
        data[i] = Math.round(r * shade);
        data[i + 1] = Math.round(g * shade);
        data[i + 2] = Math.round(b * shade);
      }
    }
  }

  const fine = noiseGrid(width, height, Math.max(1, width / 100), 6, rng);
  const coarse = noiseGrid(width, height, Math.max(1, width / 25), 10, rng);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const n = sampleGrid(fine, Math.max(1, width / 100), x, y)
        + sampleGrid(coarse, Math.max(1, width / 25), x, y)
        + (Math.floor(rng() * 5) - 2);
      data[i] = Math.round(data[i] + n);
      data[i + 1] = Math.round(data[i + 1] + n);
      data[i + 2] = Math.round(data[i + 2] + n);
    }
  }
  return { width, height, data };
}

/**
 * Paint saturated flat shapes over a copy of the image.
 * @param {Image} image
 * @param {Array<{ type: 'ellipse' | 'rect', x: number, y: number, width: number, height: number, color: [number, number, number] }>} shapes
 * @returns {{ image: Image, mask: Uint8Array }}
 */
export function drawEdit(image, shapes) {
  const data = new Uint8ClampedArray(image.data);
  const mask = new Uint8Array(image.width * image.height);
  for (const shape of shapes) {
    const x0 = Math.max(0, Math.floor(shape.x));
    const y0 = Math.max(0, Math.floor(shape.y));
    const x1 = Math.min(image.width, Math.ceil(shape.x + shape.width));
    const y1 = Math.min(image.height, Math.ceil(shape.y + shape.height));
    const cx = shape.x + shape.width / 2;
    const cy = shape.y + shape.height / 2;
    for (let y = y0; y < y1; y++) {
      const shade = -10 + 20 * ((y - shape.y + 0.5) / shape.height);
      for (let x = x0; x < x1; x++) {
        if (shape.type === 'ellipse') {
          const nx = (x + 0.5 - cx) / (shape.width / 2);
          const ny = (y + 0.5 - cy) / (shape.height / 2);
          if (nx * nx + ny * ny > 1) continue;
        }
        const i = (y * image.width + x) * 4;
        data[i] = Math.round(shape.color[0] + shade);
        data[i + 1] = Math.round(shape.color[1] + shade);
        data[i + 2] = Math.round(shape.color[2] + shade);
        data[i + 3] = 255;
        mask[y * image.width + x] = 1;
      }
    }
  }
  return { image: { width: image.width, height: image.height, data }, mask };
}

/**
 * @param {number} width
 * @param {number} height
 * @returns {Array<{ type: 'ellipse' | 'rect', x: number, y: number, width: number, height: number, color: [number, number, number] }>}
 */
export function defaultShapes(width, height) {
  return [
    {
      type: 'ellipse',
      x: Math.round(0.3 * width),
      y: Math.round(0.4 * height),
      width: Math.round(0.22 * width),
      height: Math.round(0.26 * height),
      color: [205, 30, 40],
    },
    {
      type: 'rect',
      x: Math.round(0.65 * width),
      y: Math.round(0.6 * height),
      width: Math.round(0.14 * width),
      height: Math.round(0.18 * height),
      color: [25, 60, 200],
    },
  ];
}

/**
 * What an AI editor does to the whole frame: resample with shift/scale
 * about the centre, then gain, offset, noise and optional JPEG-like
 * 8x8 blockiness. Output pixel (u, v) samples the input bilinearly
 * (clamped) at x = ((u + 0.5) * image.width / outWidth - 0.5 - cx - shiftX) / scale + cx.
 * @param {Image} image
 * @param {{ shiftX?: number, shiftY?: number, scale?: number, gain?: number, offset?: number, noise?: number, blockiness?: number, outWidth?: number, outHeight?: number, seed?: number }} [options]
 * @returns {Image}
 */
export function distort(image, options = {}) {
  const {
    shiftX = 0,
    shiftY = 0,
    scale = 1,
    gain = 1,
    offset = 0,
    noise = 0,
    blockiness = 0,
    outWidth = image.width,
    outHeight = image.height,
    seed = 7,
  } = options;
  const rng = mulberry32(seed);
  const src = image.data;
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  const cx = (image.width - 1) / 2;
  const cy = (image.height - 1) / 2;
  const xRatio = image.width / outWidth;
  const yRatio = image.height / outHeight;

  for (let v = 0; v < outHeight; v++) {
    const sy = ((v + 0.5) * yRatio - 0.5 - cy - shiftY) / scale + cy;
    const yClamped = Math.min(Math.max(sy, 0), image.height - 1);
    const y0 = Math.floor(yClamped);
    const y1 = Math.min(y0 + 1, image.height - 1);
    const fy = yClamped - y0;
    for (let u = 0; u < outWidth; u++) {
      const sx = ((u + 0.5) * xRatio - 0.5 - cx - shiftX) / scale + cx;
      const xClamped = Math.min(Math.max(sx, 0), image.width - 1);
      const x0 = Math.floor(xClamped);
      const x1 = Math.min(x0 + 1, image.width - 1);
      const fx = xClamped - x0;
      const i00 = (y0 * image.width + x0) * 4;
      const i10 = (y0 * image.width + x1) * 4;
      const i01 = (y1 * image.width + x0) * 4;
      const i11 = (y1 * image.width + x1) * 4;
      const o = (v * outWidth + u) * 4;
      for (let c = 0; c < 3; c++) {
        const top = src[i00 + c] * (1 - fx) + src[i10 + c] * fx;
        const bottom = src[i01 + c] * (1 - fx) + src[i11 + c] * fx;
        let value = (top * (1 - fy) + bottom * fy) * gain + offset;
        if (noise > 0) value += (rng() * 2 - 1) * noise;
        out[o + c] = Math.round(value);
      }
      out[o + 3] = 255;
    }
  }

  if (blockiness > 0) {
    for (let by = 0; by < outHeight; by += 8) {
      const bh = Math.min(8, outHeight - by);
      for (let bx = 0; bx < outWidth; bx += 8) {
        const bw = Math.min(8, outWidth - bx);
        const sums = [0, 0, 0];
        for (let y = by; y < by + bh; y++) {
          for (let x = bx; x < bx + bw; x++) {
            const i = (y * outWidth + x) * 4;
            sums[0] += out[i];
            sums[1] += out[i + 1];
            sums[2] += out[i + 2];
          }
        }
        const count = bw * bh;
        const offsets = [
          (rng() * 2 - 1) * blockiness,
          (rng() * 2 - 1) * blockiness,
          (rng() * 2 - 1) * blockiness,
        ];
        for (let y = by; y < by + bh; y++) {
          for (let x = bx; x < bx + bw; x++) {
            const i = (y * outWidth + x) * 4;
            out[i] = Math.round(out[i] * 0.7 + (sums[0] / count) * 0.3 + offsets[0]);
            out[i + 1] = Math.round(out[i + 1] * 0.7 + (sums[1] / count) * 0.3 + offsets[1]);
            out[i + 2] = Math.round(out[i + 2] * 0.7 + (sums[2] / count) * 0.3 + offsets[2]);
          }
        }
      }
    }
  }
  return { width: outWidth, height: outHeight, data: out };
}

/**
 * @param {Uint8Array} resultMask
 * @param {Uint8Array} truthMask
 * @returns {{ caught: number, spill: number }}
 */
export function maskStats(resultMask, truthMask) {
  let truthTotal = 0;
  let caughtTotal = 0;
  let nonTruthTotal = 0;
  let spillTotal = 0;
  for (let i = 0; i < truthMask.length; i++) {
    const hit = i < resultMask.length && resultMask[i] > 0;
    if (truthMask[i] > 0) {
      truthTotal++;
      if (hit) caughtTotal++;
    } else {
      nonTruthTotal++;
      if (hit) spillTotal++;
    }
  }
  return {
    caught: truthTotal === 0 ? 0 : caughtTotal / truthTotal,
    spill: nonTruthTotal === 0 ? 0 : spillTotal / nonTruthTotal,
  };
}
