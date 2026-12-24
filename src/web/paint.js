/**
 * Hand-painted overrides on the work-grid mask: 0 = automatic, 1 = always the edit, 2 = always the original.
 * No DOM. Undo keeps only the bounding box and old bytes of each stroke, not the full grid.
 */

/** Always the edit. */
export const KEEP = 1;
/** Always the original. */
export const RESTORE = 2;

const MAX_UNDO = 50;

/**
 * @param {number} width work-grid width in cells
 * @param {number} height work-grid height in cells
 * @returns {{mask: Uint8Array, begin(): void, line(x0: number, y0: number, x1: number, y1: number, radius: number, value: number): void, end(): void, undo(): boolean, clear(): void, canUndo: boolean, isEmpty: boolean}}
 */
export function createPaint(width, height) {
  const mask = new Uint8Array(width * height);
  const spare = new Uint8Array(width * height); // mask as it was at begin()
  /** @type {{x0: number, y0: number, x1: number, y1: number, data: Uint8Array}[]} */
  const undoStack = [];

  let active = false;
  let changed = false;
  let bx0 = 0;
  let by0 = 0;
  let bx1 = -1;
  let by1 = -1;

  function pushUndo(x0, y0, x1, y1, data) {
    undoStack.push({ x0, y0, x1, y1, data });
    if (undoStack.length > MAX_UNDO) undoStack.shift();
  }

  function copyBox(source, x0, y0, x1, y1) {
    const w = x1 - x0 + 1;
    const data = new Uint8Array(w * (y1 - y0 + 1));
    for (let y = y0; y <= y1; y++) {
      data.set(source.subarray(y * width + x0, y * width + x1 + 1), (y - y0) * w);
    }
    return data;
  }

  function restoreBox(entry) {
    const w = entry.x1 - entry.x0 + 1;
    for (let y = entry.y0; y <= entry.y1; y++) {
      mask.set(entry.data.subarray((y - entry.y0) * w, (y - entry.y0 + 1) * w), y * width + entry.x0);
    }
  }

  function set(x, y, value) {
    const i = y * width + x;
    if (mask[i] !== value) {
      mask[i] = value;
      if (!changed) {
        bx0 = x; by0 = y; bx1 = x; by1 = y;
        changed = true;
      } else {
        if (x < bx0) bx0 = x;
        if (x > bx1) bx1 = x;
        if (y < by0) by0 = y;
        if (y > by1) by1 = y;
      }
    }
  }

  return {
    mask,

    begin() {
      spare.set(mask);
      active = true;
      changed = false;
      bx0 = 0;
      by0 = 0;
      bx1 = -1;
      by1 = -1;
    },

    line(x0, y0, x1, y1, radius, value) {
      if (!active || width <= 0 || height <= 0) return;
      const r = Math.max(0, radius);
      const loX = Math.min(x0, x1);
      const hiX = Math.max(x0, x1);
      const loY = Math.min(y0, y1);
      const hiY = Math.max(y0, y1);
      const ix0 = Math.max(0, Math.ceil(loX - r));
      const ix1 = Math.min(width - 1, Math.floor(hiX + r));
      const iy0 = Math.max(0, Math.ceil(loY - r));
      const iy1 = Math.min(height - 1, Math.floor(hiY + r));

      const dx = x1 - x0;
      const dy = y1 - y0;
      const lenSq = dx * dx + dy * dy;
      let painted = false;

      for (let y = iy0; y <= iy1; y++) {
        for (let x = ix0; x <= ix1; x++) {
          let t = 0;
          if (lenSq > 0) {
            t = ((x - x0) * dx + (y - y0) * dy) / lenSq;
            if (t < 0) t = 0;
            else if (t > 1) t = 1;
          }
          const ddx = x - (x0 + t * dx);
          const ddy = y - (y0 + t * dy);
          if (ddx * ddx + ddy * ddy > r * r) continue;
          painted = true;
          set(x, y, value);
        }
      }

      if (!painted) {
        // Tiny radius between cells: still set the nearest cell to the segment, if inside.
        const fx0 = Math.max(0, Math.ceil(loX) - 1);
        const fx1 = Math.min(width - 1, Math.floor(hiX) + 1);
        const fy0 = Math.max(0, Math.ceil(loY) - 1);
        const fy1 = Math.min(height - 1, Math.floor(hiY) + 1);
        let best = null;
        let bestDist = Infinity;
        for (let y = fy0; y <= fy1; y++) {
          for (let x = fx0; x <= fx1; x++) {
            let t = 0;
            if (lenSq > 0) {
              t = ((x - x0) * dx + (y - y0) * dy) / lenSq;
              if (t < 0) t = 0;
              else if (t > 1) t = 1;
            }
            const ddx = x - (x0 + t * dx);
            const ddy = y - (y0 + t * dy);
            const d = ddx * ddx + ddy * ddy;
            if (d < bestDist) {
              bestDist = d;
              best = [x, y];
            }
          }
        }
        if (best) set(best[0], best[1], value);
      }
    },

    end() {
      if (!active) return;
      active = false;
      if (changed) pushUndo(bx0, by0, bx1, by1, copyBox(spare, bx0, by0, bx1, by1));
      changed = false;
    },

    undo() {
      const entry = undoStack.pop();
      if (!entry) return false;
      restoreBox(entry);
      return true;
    },

    clear() {
      let x0 = width;
      let y0 = height;
      let x1 = -1;
      let y1 = -1;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          if (mask[y * width + x] !== 0) {
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
        }
      }
      if (x1 < 0) return;
      pushUndo(x0, y0, x1, y1, copyBox(mask, x0, y0, x1, y1));
      mask.fill(0);
    },

    get canUndo() {
      return undoStack.length > 0;
    },

    get isEmpty() {
      for (let i = 0; i < mask.length; i++) {
        if (mask[i] !== 0) return false;
      }
      return true;
    },
  };
}