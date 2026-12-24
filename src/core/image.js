/**
 * @typedef {{ width: number, height: number, data: Uint8ClampedArray | Uint8Array }} Image
 * @typedef {{ width: number, height: number, data: Float32Array }} Plane
 * @typedef {{ a: number, b: number, c: number, d: number, e: number, f: number }} Transform
 */

/**
 * @param {Image} image
 * @param {string} name
 * @returns {void}
 */
export function checkImage(image, name) {
  if (!image || typeof image !== 'object') {
    throw new TypeError(`${name} must be an object with width, height and data`);
  }
  if (!Number.isInteger(image.width) || image.width <= 0) {
    throw new TypeError(`${name}.width must be a positive integer`);
  }
  if (!Number.isInteger(image.height) || image.height <= 0) {
    throw new TypeError(`${name}.height must be a positive integer`);
  }
  if (!(image.data instanceof Uint8ClampedArray || image.data instanceof Uint8Array)) {
    throw new TypeError(`${name}.data must be a Uint8ClampedArray or Uint8Array`);
  }
  if (image.data.length !== image.width * image.height * 4) {
    throw new TypeError(`${name}.data length must be width * height * 4`);
  }
}

/**
 * @param {Image} image
 * @returns {Image}
 */
export function flattenAlpha(image) {
  const data = image.data;
  let opaque = true;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      opaque = false;
      break;
    }
  }
  if (opaque) return image;
  const out = new Uint8ClampedArray(data.length);
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    const inv = 255 - a;
    out[i] = Math.round((data[i] * a + 255 * inv) / 255);
    out[i + 1] = Math.round((data[i + 1] * a + 255 * inv) / 255);
    out[i + 2] = Math.round((data[i + 2] * a + 255 * inv) / 255);
    out[i + 3] = 255;
  }
  return { width: image.width, height: image.height, data: out };
}

/**
 * @param {Image} image
 * @returns {Plane}
 */
export function luma(image) {
  const data = image.data;
  const out = new Float32Array(image.width * image.height);
  for (let i = 0, j = 0; i < data.length; i += 4, j++) {
    out[j] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  return { width: image.width, height: image.height, data: out };
}

/**
 * @param {Plane} plane
 * @returns {Plane}
 */
export function halve(plane) {
  const outWidth = Math.max(1, Math.floor(plane.width / 2));
  const outHeight = Math.max(1, Math.floor(plane.height / 2));
  const data = plane.data;
  const out = new Float32Array(outWidth * outHeight);
  for (let y = 0; y < outHeight; y++) {
    const y0 = 2 * y;
    const y1 = Math.min(y0 + 1, plane.height - 1); // reuse the only row when height is 1
    for (let x = 0; x < outWidth; x++) {
      const x0 = 2 * x;
      const x1 = Math.min(x0 + 1, plane.width - 1); // reuse the only column when width is 1
      out[y * outWidth + x] =
        (data[y0 * plane.width + x0] + data[y0 * plane.width + x1] +
          data[y1 * plane.width + x0] + data[y1 * plane.width + x1]) * 0.25;
    }
  }
  return { width: outWidth, height: outHeight, data: out };
}

/**
 * @param {Plane} plane
 * @param {number} minSide
 * @returns {Plane[]}
 */
export function pyramid(plane, minSide) {
  const levels = [plane];
  let current = plane;
  for (;;) {
    const next = halve(current);
    if (next.width === current.width && next.height === current.height) break;
    if (Math.max(next.width, next.height) < minSide) break;
    levels.push(next);
    current = next;
  }
  return levels;
}

/**
 * @param {Image} image
 * @param {number} factor
 * @returns {Image}
 */
export function downsampleImage(image, factor) {
  if (factor === 1) return image;
  const outWidth = Math.ceil(image.width / factor);
  const outHeight = Math.ceil(image.height / factor);
  const sums = new Uint32Array(outWidth * outHeight * 4);
  const data = image.data;
  for (let y = 0; y < image.height; y++) {
    const oy = Math.floor(y / factor);
    for (let x = 0; x < image.width; x++) {
      const ox = Math.floor(x / factor);
      const dst = (oy * outWidth + ox) * 4;
      const src = (y * image.width + x) * 4;
      sums[dst] += data[src];
      sums[dst + 1] += data[src + 1];
      sums[dst + 2] += data[src + 2];
      sums[dst + 3] += data[src + 3];
    }
  }
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  for (let oy = 0; oy < outHeight; oy++) {
    const blockHeight = Math.min(factor, image.height - oy * factor);
    for (let ox = 0; ox < outWidth; ox++) {
      const blockWidth = Math.min(factor, image.width - ox * factor);
      const count = blockWidth * blockHeight;
      const src = (oy * outWidth + ox) * 4;
      out[src] = Math.round(sums[src] / count);
      out[src + 1] = Math.round(sums[src + 1] / count);
      out[src + 2] = Math.round(sums[src + 2] / count);
      out[src + 3] = Math.round(sums[src + 3] / count);
    }
  }
  return { width: outWidth, height: outHeight, data: out };
}

/**
 * @param {Plane} plane
 * @param {number} radius
 * @returns {Plane}
 */
export function boxBlur(plane, radius) {
  if (radius === 0) {
    return { width: plane.width, height: plane.height, data: plane.data.slice() };
  }
  const width = plane.width;
  const height = plane.height;
  const data = plane.data;
  const tmp = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    const hi0 = Math.min(radius, width - 1);
    for (let x = 0; x <= hi0; x++) sum += data[row + x];
    for (let x = 0; x < width; x++) {
      const lo = Math.max(x - radius, 0);
      const hi = Math.min(x + radius, width - 1);
      tmp[row + x] = sum / (hi - lo + 1);
      const outIdx = x - radius;
      if (outIdx >= 0) sum -= data[row + outIdx];
      const inIdx = x + radius + 1;
      if (inIdx < width) sum += data[row + inIdx];
    }
  }
  const out = new Float32Array(width * height);
  const colSums = new Float64Array(width); // column sums keep the vertical pass row by row
  const hi0 = Math.min(radius, height - 1);
  for (let y = 0; y <= hi0; y++) {
    for (let x = 0; x < width; x++) colSums[x] += tmp[y * width + x];
  }
  for (let y = 0; y < height; y++) {
    const lo = Math.max(y - radius, 0);
    const hi = Math.min(y + radius, height - 1);
    const count = hi - lo + 1;
    const row = y * width;
    for (let x = 0; x < width; x++) out[row + x] = colSums[x] / count;
    const outRow = y - radius;
    if (outRow >= 0) {
      for (let x = 0; x < width; x++) colSums[x] -= tmp[outRow * width + x];
    }
    const inRow = y + radius + 1;
    if (inRow < height) {
      for (let x = 0; x < width; x++) colSums[x] += tmp[inRow * width + x];
    }
  }
  return { width, height, data: out };
}

/**
 * @param {Transform} t
 * @param {number} originalFactor
 * @param {number} editFactor
 * @returns {Transform}
 */
export function transformAtScale(t, originalFactor, editFactor) {
  const k = 0.5 * originalFactor - 0.5;
  const scale = originalFactor / editFactor;
  return {
    a: t.a * scale,
    b: t.b * scale,
    c: (t.a * k + t.b * k + t.c + 0.5) / editFactor - 0.5,
    d: t.d * scale,
    e: t.e * scale,
    f: (t.d * k + t.e * k + t.f + 0.5) / editFactor - 0.5,
  };
}

/**
 * @param {Transform} t
 * @param {number} originalFactor
 * @param {number} editFactor
 * @returns {Transform}
 */
export function transformFromScale(t, originalFactor, editFactor) {
  const k = 0.5 * originalFactor - 0.5;
  const scale = editFactor / originalFactor;
  const a = t.a * scale;
  const b = t.b * scale;
  const d = t.d * scale;
  const e = t.e * scale;
  return {
    a,
    b,
    c: (t.c + 0.5) * editFactor - 0.5 - a * k - b * k,
    d,
    e,
    f: (t.f + 0.5) * editFactor - 0.5 - d * k - e * k,
  };
}
