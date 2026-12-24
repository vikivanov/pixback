/** A region needs a core this many times stronger than the threshold that draws its outline. */
const HIGH_RATIO = 2;
/** Untouched pixels stay below about this many times the map's lower quartile, on clean and redrawn pictures alike. */
const NOISE_MULTIPLE = 5.5;
const MIN_THRESHOLD = 4;
const MAX_THRESHOLD = 12;
/** Shares of the picture below which a piece is dropped, always or when it is also faint. */
const MIN_AREA_SHARE = 0.0002;
const SMALL_AREA_SHARE = 0.0015;
/** Two touching changes: the strong one is above a third of its peak, and halving that cut must hardly grow it. */
const STRONG_RATIO = 3;
const MAX_EDGE_GROWTH = 1.3;

const CAP = 65000;

/**
 * 3-4 chamfer distance to the nearest target pixel.
 * Target is `mask === 1`, or `mask === 0` when `invert` is true.
 * Units are thirds of a pixel; capped at 65000.
 *
 * @param {Uint8Array} mask
 * @param {number} width
 * @param {number} height
 * @param {boolean} [invert]
 * @returns {Uint16Array}
 */
export function chamfer(mask, width, height, invert = false) {
  const dist = new Uint16Array(width * height);
  for (let i = 0; i < dist.length; i++) {
    dist[i] = invert ? (mask[i] === 0 ? 0 : CAP) : (mask[i] === 1 ? 0 : CAP);
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (dist[idx] === 0) continue;
      if (y > 0) {
        const top = dist[idx - width];
        if (top !== CAP && top + 3 < dist[idx]) dist[idx] = top + 3;
        if (x > 0) {
          const tl = dist[idx - width - 1];
          if (tl !== CAP && tl + 4 < dist[idx]) dist[idx] = tl + 4;
        }
        if (x + 1 < width) {
          const tr = dist[idx - width + 1];
          if (tr !== CAP && tr + 4 < dist[idx]) dist[idx] = tr + 4;
        }
      }
      if (x > 0) {
        const left = dist[idx - 1];
        if (left !== CAP && left + 3 < dist[idx]) dist[idx] = left + 3;
      }
    }
  }
  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const idx = y * width + x;
      if (dist[idx] === 0) continue;
      if (y + 1 < height) {
        const bottom = dist[idx + width];
        if (bottom !== CAP && bottom + 3 < dist[idx]) dist[idx] = bottom + 3;
        if (x > 0) {
          const bl = dist[idx + width - 1];
          if (bl !== CAP && bl + 4 < dist[idx]) dist[idx] = bl + 4;
        }
        if (x + 1 < width) {
          const br = dist[idx + width + 1];
          if (br !== CAP && br + 4 < dist[idx]) dist[idx] = br + 4;
        }
      }
      if (x + 1 < width) {
        const right = dist[idx + 1];
        if (right !== CAP && right + 3 < dist[idx]) dist[idx] = right + 3;
      }
    }
  }
  return dist;
}

/**
 * Pixels within `radius` (chamfer distance <= 3 * radius) of a 1.
 *
 * @param {Uint8Array} mask
 * @param {number} width
 * @param {number} height
 * @param {number} radius
 * @returns {Uint8Array}
 */
export function dilate(mask, width, height, radius) {
  const dist = chamfer(mask, width, height, false);
  const limit = 3 * radius;
  const out = new Uint8Array(width * height);
  for (let i = 0; i < out.length; i++) {
    out[i] = dist[i] <= limit ? 1 : 0;
  }
  return out;
}

/**
 * Pixels whose distance to the nearest 0 is > 3 * radius.
 * The image border does not erode: outside pixels are not 0s.
 *
 * @param {Uint8Array} mask
 * @param {number} width
 * @param {number} height
 * @param {number} radius
 * @returns {Uint8Array}
 */
export function erode(mask, width, height, radius) {
  const dist = chamfer(mask, width, height, true);
  const limit = 3 * radius;
  const out = new Uint8Array(width * height);
  for (let i = 0; i < out.length; i++) {
    out[i] = dist[i] > limit ? 1 : 0;
  }
  return out;
}

/**
 * Flood-fill one connected component of `source` pixels equal to `value`,
 * starting at `start`. Marks `visited` and stores the component in
 * `stack[0..count)`. Returns the component size.
 *
 * @param {Uint8Array} source
 * @param {number} width
 * @param {number} height
 * @param {number} start
 * @param {number} value
 * @param {Uint8Array} visited
 * @param {Int32Array} stack
 * @param {number} connectivity 4 or 8
 * @returns {number}
 */
function floodComponent(source, width, height, start, value, visited, stack, connectivity) {
  let count = 0;
  stack[count++] = start;
  visited[start] = 1;
  for (let head = 0; head < count; head++) {
    const idx = stack[head];
    const x = idx % width;
    const y = (idx / width) | 0;
    if (x > 0) {
      const n = idx - 1;
      if (!visited[n] && source[n] === value) { visited[n] = 1; stack[count++] = n; }
    }
    if (x + 1 < width) {
      const n = idx + 1;
      if (!visited[n] && source[n] === value) { visited[n] = 1; stack[count++] = n; }
    }
    if (y > 0) {
      const n = idx - width;
      if (!visited[n] && source[n] === value) { visited[n] = 1; stack[count++] = n; }
    }
    if (y + 1 < height) {
      const n = idx + width;
      if (!visited[n] && source[n] === value) { visited[n] = 1; stack[count++] = n; }
    }
    if (connectivity === 8) {
      if (x > 0 && y > 0) {
        const n = idx - width - 1;
        if (!visited[n] && source[n] === value) { visited[n] = 1; stack[count++] = n; }
      }
      if (x + 1 < width && y > 0) {
        const n = idx - width + 1;
        if (!visited[n] && source[n] === value) { visited[n] = 1; stack[count++] = n; }
      }
      if (x > 0 && y + 1 < height) {
        const n = idx + width - 1;
        if (!visited[n] && source[n] === value) { visited[n] = 1; stack[count++] = n; }
      }
      if (x + 1 < width && y + 1 < height) {
        const n = idx + width + 1;
        if (!visited[n] && source[n] === value) { visited[n] = 1; stack[count++] = n; }
      }
    }
  }
  return count;
}

/**
 * Fill 4-connected background components of at most `maxArea` pixels. In place.
 * Border components count too: an object cut off by the frame has holes that are open on that side.
 *
 * @param {Uint8Array} mask
 * @param {number} width
 * @param {number} height
 * @param {number} maxArea
 * @returns {Uint8Array} the mask
 */
export function fillHoles(mask, width, height, maxArea) {
  const n = width * height;
  if (n === 0) return mask;
  const visited = new Uint8Array(n);
  const stack = new Int32Array(n);
  for (let seed = 0; seed < n; seed++) {
    if (mask[seed] !== 0 || visited[seed]) continue;
    const count = floodComponent(mask, width, height, seed, 0, visited, stack, 4);
    if (count <= maxArea) {
      for (let j = 0; j < count; j++) mask[stack[j]] = 1;
    }
  }
  return mask;
}

/**
 * Keep only 8-connected components of `weak` containing a `core` pixel.
 *
 * @param {Uint8Array} weak
 * @param {Uint8Array} core
 * @param {number} width
 * @param {number} height
 * @returns {Uint8Array}
 */
function keepCoreComponents(weak, core, width, height) {
  const kept = new Uint8Array(width * height);
  const visited = new Uint8Array(width * height);
  const stack = new Int32Array(width * height);
  for (let i = 0; i < core.length; i++) {
    if (!core[i] || !weak[i] || visited[i]) continue;
    const count = floodComponent(weak, width, height, i, 1, visited, stack, 8);
    for (let j = 0; j < count; j++) kept[stack[j]] = 1;
  }
  return kept;
}

/**
 * Remove specks: 8-connected components that are tiny, or small and faint at once. A small real edit is clearly
 * different from the original; a small patch barely over the threshold is redrawn texture. In place.
 *
 * @param {Uint8Array} mask
 * @param {{width: number, height: number, data: Float32Array}} diff
 * @param {number} threshold the difference that drew the outline
 */
function removeSpecks(mask, diff, threshold) {
  const { width, height, data } = diff;
  const minSize = Math.max(12, MIN_AREA_SHARE * mask.length);
  const smallSize = SMALL_AREA_SHARE * mask.length;
  const visited = new Uint8Array(mask.length);
  const stack = new Int32Array(mask.length);
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || visited[i]) continue;
    const count = floodComponent(mask, width, height, i, 1, visited, stack, 8);
    let sum = 0;
    for (let j = 0; j < count; j++) sum += data[stack[j]];
    const faint = sum / count < 2 * threshold;
    if (count < minSize || (count < smallSize && faint)) {
      for (let j = 0; j < count; j++) mask[stack[j]] = 0;
    }
  }
}

/**
 * Two changes that touch, such as a recoloured top over a slightly redrawn skirt, are told apart by strength: the
 * strong one ends sharply, with a wide, much fainter area around it. Cuts such areas out of a group, so that they
 * become regions of their own. A soft rim, or an edit that fades out, stays with its object.
 *
 * @param {Int32Array} pixels work-grid indexes of one group
 * @param {{width: number, height: number, data: Float32Array}} diff
 * @param {number} threshold the difference that drew the outline
 * @param {number} margin how far a strong change's soft rim reaches
 * @param {number} minRadius a faint area must hold a disc of this radius
 * @returns {Array<Int32Array | number[]>} the pixels, in one part or more
 */
function splitByStrength(pixels, diff, threshold, margin, minRadius) {
  const { width, data } = diff;
  // The peak is the level that a small object's worth of pixels exceeds: a few extreme pixels don't set it.
  const peakSize = Math.max(12, SMALL_AREA_SHARE * data.length);
  const bins = new Uint32Array(1024); // 0.25 per bin
  let minX = width;
  let minY = Infinity;
  let maxX = 0;
  let maxY = 0;
  for (const idx of pixels) {
    bins[Math.min(1023, (data[idx] * 4) | 0)]++;
    const x = idx % width;
    const y = (idx / width) | 0;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  let bin = 1023;
  for (let above = bins[bin]; above < peakSize && bin > 0; above += bins[bin]) bin--;
  const cut = bin / 4 / STRONG_RATIO;
  if (cut / 2 <= threshold) return [pixels]; // nothing in the group can be faint enough

  // Work in the group's own frame, with an empty pixel on every side.
  const w = maxX - minX + 3;
  const h = maxY - minY + 3;
  const local = (idx) => (((idx / width) | 0) - minY + 1) * w + (idx % width) - minX + 1;
  const level = new Float32Array(w * h);
  const rest = new Uint8Array(w * h);
  const inside = new Uint8Array(w * h);
  let above = 0;
  for (const idx of pixels) {
    const p = local(idx);
    level[p] = data[idx];
    rest[p] = 1;
    if (level[p] > cut / 2) inside[p] = 1;
    if (level[p] > cut) above++;
  }
  const strong = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let extent = 0;
  for (let p = 0; p < level.length; p++) {
    if (level[p] > cut && !strong[p]) extent += floodComponent(inside, w, h, p, 1, strong, stack, 8);
  }
  if (extent > MAX_EDGE_GROWTH * above) return [pixels];

  const rim = dilate(strong, w, h, margin);
  for (let p = 0; p < rest.length; p++) if (rim[p]) rest[p] = 0;
  const wide = erode(rest, w, h, minRadius);
  const visited = new Uint8Array(w * h);
  const partOf = new Uint16Array(w * h);
  let parts = 1;
  for (let p = 0; p < wide.length; p++) {
    if (!wide[p] || visited[p]) continue;
    const count = floodComponent(rest, w, h, p, 1, visited, stack, 8);
    let sum = 0;
    for (let j = 0; j < count; j++) sum += level[stack[j]];
    // Below the threshold it is no change at all, but a filled hole in the strong object.
    if (sum / count <= threshold || sum / count >= cut / 2) continue;
    for (let j = 0; j < count; j++) partOf[stack[j]] = parts;
    parts++;
  }
  if (parts === 1) return [pixels];
  const split = Array.from({ length: parts }, () => []);
  for (const idx of pixels) split[partOf[local(idx)]].push(idx);
  return split;
}

/**
 * Turn each 8-connected component of `grouped` into a region, or more when it holds two changes. Only `mask` pixels
 * get a label. Sorted by area descending.
 *
 * @param {Uint8Array} mask
 * @param {Uint8Array} grouped `mask` with nearby pieces joined
 * @param {{width: number, height: number, data: Float32Array}} diff
 * @param {(pixels: Int32Array) => Array<Int32Array | number[]>} split
 * @param {number} factor
 * @param {number} imageWidth
 * @param {number} imageHeight
 * @returns {{labels: Int32Array, regions: Array}}
 */
function describeRegions(mask, grouped, diff, split, factor, imageWidth, imageHeight) {
  const width = diff.width;
  const height = diff.height;
  const labels = new Int32Array(width * height);
  const visited = new Uint8Array(width * height);
  const stack = new Int32Array(width * height);
  const groups = [];
  let nextLabel = 1;
  for (let i = 0; i < grouped.length; i++) {
    if (!grouped[i] || visited[i]) continue;
    const count = floodComponent(grouped, width, height, i, 1, visited, stack, 8);
    const pixels = stack.subarray(0, count).filter((idx) => mask[idx]);
    for (const part of split(pixels)) {
      let sum = 0;
      let bestIdx = -1;
      let bestDiff = -Infinity;
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;
      let area = 0;
      for (const idx of part) {
        const d = diff.data[idx];
        sum += d;
        if (d > bestDiff) { bestDiff = d; bestIdx = idx; }
        const x = idx % width;
        const y = (idx / width) | 0;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        area += Math.min(factor, imageWidth - x * factor) * Math.min(factor, imageHeight - y * factor);
        labels[idx] = nextLabel;
      }
      groups.push({ tempLabel: nextLabel++, id: bestIdx, minX, minY, maxX, maxY, area, meanChange: sum / part.length });
    }
  }
  groups.sort((a, b) => b.area - a.area);
  const remap = new Int32Array(nextLabel);
  for (let s = 0; s < groups.length; s++) remap[groups[s].tempLabel] = s + 1;
  for (let i = 0; i < labels.length; i++) {
    if (labels[i] !== 0) labels[i] = remap[labels[i]];
  }
  const regions = groups.map((g) => {
    const x = g.minX * factor;
    const y = g.minY * factor;
    return {
      id: g.id,
      bbox: {
        x,
        y,
        width: Math.min((g.maxX + 1) * factor, imageWidth) - x,
        height: Math.min((g.maxY + 1) * factor, imageHeight) - y,
      },
      area: g.area,
      areaPercent: 100 * g.area / (imageWidth * imageHeight),
      meanChange: g.meanChange,
      enabled: true,
    };
  });
  return { labels, regions };
}

/**
 * The difference above which a pixel may belong to a change. It follows the pair's own noise, read from the lower
 * quartile, which stays honest while up to about 70% of the picture is edited.
 *
 * @param {{width: number, height: number, data: Float32Array}} diff
 * @param {Uint8Array} valid
 * @param {number} sensitivity 0-100; 50 is neutral, 25 steps halve or double the threshold
 * @returns {number}
 */
export function changeThreshold(diff, valid, sensitivity) {
  const bins = new Uint32Array(1024); // 0.05 per bin, so up to 51
  let count = 0;
  for (let i = 0; i < valid.length; i++) {
    if (!valid[i]) continue;
    bins[Math.min(1023, (diff.data[i] * 20) | 0)]++;
    count++;
  }
  let bin = 0;
  for (let seen = bins[0]; seen < count / 4 && bin < 1023; seen += bins[bin]) bin++;
  const neutral = Math.min(MAX_THRESHOLD, Math.max(MIN_THRESHOLD, NOISE_MULTIPLE * (bin / 20)));
  return neutral * 2 ** ((50 - sensitivity) / 25);
}

/**
 * Threshold a difference plane and split it into regions.
 *
 * @param {{width: number, height: number, data: Float32Array}} diff
 * @param {Uint8Array} valid
 * @param {number} factor
 * @param {number} imageWidth
 * @param {number} imageHeight
 * @param {number} sensitivity 0-100
 * @returns {{labels: Int32Array, regions: Array}}
 */
export function findRegions(diff, valid, factor, imageWidth, imageHeight, sensitivity) {
  const width = diff.width;
  const height = diff.height;
  const n = width * height;
  const L = Math.max(width, height);
  const low = changeThreshold(diff, valid, sensitivity);
  const high = HIGH_RATIO * low;
  const weak = new Uint8Array(n);
  const strong = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!valid[i]) continue;
    const d = diff.data[i];
    if (d > low) weak[i] = 1;
    if (d > high) strong[i] = 1;
  }
  const core = erode(strong, width, height, Math.max(1, Math.round(L * 0.002)));
  let mask = keepCoreComponents(weak, core, width, height);
  const closeRadius = Math.max(2, Math.round(L * 0.006));
  mask = erode(dilate(mask, width, height, closeRadius), width, height, closeRadius);
  fillHoles(mask, width, height, Math.floor(n * 0.01));
  for (let i = 0; i < n; i++) if (!valid[i]) mask[i] = 0;
  removeSpecks(mask, diff, low);
  mask = dilate(mask, width, height, Math.max(1, Math.round(L * 0.002)));
  for (let i = 0; i < n; i++) if (!valid[i]) mask[i] = 0;
  const groupRadius = Math.max(2, Math.round(L * 0.012));
  const grouped = dilate(mask, width, height, groupRadius);
  const split = (pixels) => splitByStrength(pixels, diff, low, closeRadius, groupRadius);
  return describeRegions(mask, grouped, diff, split, factor, imageWidth, imageHeight);
}