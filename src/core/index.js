/**
 * Pixback's public API. See docs/architecture.md.
 *
 * @typedef {import('./image.js').Image} Image
 * @typedef {import('./image.js').Plane} Plane
 * @typedef {import('./image.js').Transform} Transform
 * @typedef {{code: string, message: string}} Notice
 * @typedef {{id: number, bbox: {x: number, y: number, width: number, height: number}, area: number,
 *   areaPercent: number, meanChange: number, enabled: boolean}} Region
 */
import { checkImage, downsampleImage, flattenAlpha, luma } from './image.js';
import { align } from './align.js';
import { coverage, warpImage } from './warp.js';
import { applyColor, fitColor } from './color.js';
import { differenceMap } from './diff.js';
import { applyDrift, driftField } from './drift.js';
import { chamfer, changeThreshold, findRegions } from './regions.js';
import { blend, buildAlpha } from './composite.js';

/** Longest side of the work grid, on which changes are found. */
const WORK_SIDE = 1400;
/** Below this share of matching tiles, the pair is not the same picture in the same place. */
const MIN_ALIGNMENT_SCORE = 0.2;
/** Above this, the edit replaced the picture instead of a part of it. */
const MAX_CHANGED_PERCENT = 60;
/** Mean colour correction, in levels, above which the edit is a relight or a new style, not drift. */
const MAX_COLOR_DRIFT = 40;
/** The same when no local change was found: then the new light or tone was the edit. */
const MAX_COLOR_DRIFT_ALONE = 15;
const DEFAULT_SENSITIVITY = 50;

/** The default feather in original pixels: 0.6% of the longest side. */
export function defaultFeather(width, height) {
  return Math.max(2, Math.round(Math.max(width, height) * 0.006));
}

/**
 * How many times smaller the work grid is. Never finer than the edit itself: a low-resolution edit lacks the
 * original's fine detail everywhere, and that must not count as a change.
 */
function workFactor(width, height, { a, e }) {
  const forSpeed = Math.ceil(Math.max(width, height) / WORK_SIDE);
  const forDetail = Math.round(1 / Math.min(a, e));
  return Math.max(forSpeed, forDetail);
}

/**
 * Everything that depends only on the two images: alignment, colour, differences.
 * @param {Image} original
 * @param {Image} edited may have another size
 * @param {{onStage?: (name: string, ms: number) => void}} [options]
 */
export function analyze(original, edited, { onStage } = {}) {
  checkImage(original, 'original');
  checkImage(edited, 'edited');
  const { width, height } = original;
  const timings = {};
  const stage = (name, work) => {
    const start = performance.now();
    const value = work();
    timings[name] = performance.now() - start;
    onStage?.(name, timings[name]);
    return value;
  };

  const analysis = {
    original, width, height,
    refusal: null, warnings: [],
    alignment: null, color: null, aligned: null, diff: null, valid: null, invalidDistance: null,
    factor: 1,
    regions: [], stats: { changedPercent: 0 }, timings, cache: null,
  };

  // Transparency is judged as it looks on white; the result still uses the real pixels.
  const flatOriginal = flattenAlpha(original);
  const flatEdited = flattenAlpha(edited);
  const alignment = stage('align', () => align(luma(flatOriginal), luma(flatEdited)));
  analysis.alignment = alignment;
  if (alignment.score < MIN_ALIGNMENT_SCORE) {
    analysis.refusal = {
      code: 'cannot-align',
      message: 'These two pictures do not line up: too little of the original is still in the same place. '
        + 'Check that the second picture is an edit of the first.',
    };
    return analysis;
  }

  const { transform } = alignment;
  const factor = workFactor(width, height, transform);
  analysis.factor = factor;
  const covered = coverage(transform, edited.width, edited.height, width, height, factor);
  analysis.valid = covered.valid;
  const aligned = stage('warp', () => warpImage(edited, transform, width, height));
  analysis.aligned = aligned;
  const [smallOriginal, smallEdited] = stage('downsample', () => [
    downsampleImage(flatOriginal, factor), downsampleImage(flattenAlpha(aligned), factor),
  ]);

  const color = stage('color', () => {
    const fit = fitColor(smallOriginal, smallEdited, covered.valid);
    applyColor(aligned, fit);
    // At factor 1 the small image can be the aligned one itself, which is corrected already.
    if (smallEdited.data !== aligned.data) applyColor(smallEdited, fit);
    return fit;
  });
  analysis.color = color;

  const diff = stage('diff', () => differenceMap(smallOriginal, smallEdited, covered.valid));
  analysis.diff = diff;
  stage('drift', () => {
    const unchanged = changeThreshold(diff, covered.valid, DEFAULT_SENSITIVITY);
    const field = driftField(smallOriginal, smallEdited, diff, covered.valid, unchanged);
    applyDrift(aligned, field, factor);
  });
  if (covered.percent < 100) {
    analysis.invalidDistance = chamfer(covered.valid, diff.width, diff.height, true);
  }

  const found = stage('regions', () => regionsAt(analysis, DEFAULT_SENSITIVITY));
  analysis.regions = found.regions;
  const changedPercent = found.regions.reduce((sum, region) => sum + region.areaPercent, 0);
  analysis.stats = { changedPercent };

  const maxDrift = found.regions.length > 0 ? MAX_COLOR_DRIFT : MAX_COLOR_DRIFT_ALONE;
  if (color.drift > maxDrift || changedPercent > MAX_CHANGED_PERCENT) {
    analysis.refusal = {
      code: 'global-edit',
      message: 'This edit changed the whole picture (new light, colours or style), so there is no untouched part to restore.',
    };
    return analysis;
  }
  analysis.warnings = collectWarnings(analysis, covered.percent);
  return analysis;
}

function collectWarnings({ alignment, width, regions }, coveredPercent) {
  const warnings = [];
  const { a, e } = alignment.transform;
  if (Math.min(a, e) < 0.8) {
    warnings.push({
      code: 'low-resolution-edit',
      message: `The edited picture has less detail than the original (${Math.round(Math.min(a, e) * 100)}% of its `
        + 'resolution), so the kept parts will look softer.',
    });
  }
  if (coveredPercent < 98) {
    warnings.push({
      code: 'partial-coverage',
      message: `The edited picture shows only ${Math.round(coveredPercent)}% of the original's frame. `
        + 'The rest stays original.',
    });
  }
  if (regions.length === 0) {
    warnings.push({ code: 'no-change', message: 'No edit was found. Raise the sensitivity to look for fainter changes.' });
  }
  return warnings;
}

/** Regions at one sensitivity; the last answer is kept, so other sliders do not pay for it again. */
function regionsAt(analysis, sensitivity) {
  if (analysis.cache?.sensitivity !== sensitivity) {
    const { diff, valid, factor, width, height } = analysis;
    analysis.cache = { sensitivity, ...findRegions(diff, valid, factor, width, height, sensitivity) };
  }
  return analysis.cache;
}

/**
 * Paste the chosen changes onto the original. Fast enough for a slider.
 * @param {ReturnType<typeof analyze>} analysis
 * @param {{sensitivity?: number, feather?: number, disabledRegions?: Iterable<number>, paint?: Uint8Array | null}} [options]
 * @returns {{image: Image, mask: Uint8Array, regions: Region[], stats: {exactPercent: number, maskPercent: number}}}
 */
export function composite(analysis, options = {}) {
  if (analysis.refusal) throw new Error(analysis.refusal.message);
  const { original, aligned, valid, invalidDistance, factor, diff, width, height } = analysis;
  const {
    sensitivity = DEFAULT_SENSITIVITY,
    feather = defaultFeather(width, height),
    disabledRegions = [],
    paint = null,
  } = options;
  if (!(sensitivity >= 0 && sensitivity <= 100)) throw new RangeError('sensitivity must be between 0 and 100');
  if (!(feather >= 0 && Number.isFinite(feather))) throw new RangeError('feather must be 0 or more');
  if (paint && paint.length !== valid.length) {
    throw new RangeError(`paint must have ${diff.width} x ${diff.height} values`);
  }

  const { labels, regions } = regionsAt(analysis, sensitivity);
  const disabled = new Set(disabledRegions);
  const alpha = buildAlpha({
    labels, regions, disabled, paint, valid, invalidDistance, factor,
    gridWidth: diff.width, gridHeight: diff.height, feather,
  });
  const { image, mask, exactPercent, maskPercent } = blend(original, aligned, alpha, diff.width, diff.height, factor);
  return {
    image,
    mask,
    regions: regions.map((region) => ({ ...region, enabled: !disabled.has(region.id) })),
    stats: { exactPercent, maskPercent },
  };
}
