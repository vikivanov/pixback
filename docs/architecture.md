# Architecture

One core of pure functions on typed arrays, shared by the browser (inside a Web Worker) and the Node CLI.
No DOM, no `node:` imports, no dependencies in `src/core/`. Only `src/png.js`, `bin/` and `scripts/` use Node.

```
original ─┐                                                     ┌─ regions (sensitivity)
          ├─ align ─ warp ─ colour fit ─ difference map ─ drift ─┤
edited ───┘  └──────────────── analyze() ───────────────┘        └─ select + paint ─ feather ─ blend
                 once per pair, about a second                       composite(): every slider change
```

## Modules

| Module | Job |
| --- | --- |
| `src/core/image.js` | Image and plane helpers: checks, luma, downsample, box blur, coordinate transforms |
| `src/core/align.js` | Find the transform from original to edit coordinates, and a match score |
| `src/core/refine.js` | Robust Gauss-Newton step used by align.js |
| `src/core/warp.js` | Resample the edit onto the original's grid |
| `src/core/color.js` | Fit and apply the global colour/tone transform |
| `src/core/drift.js` | Measure and remove the slow local colour difference that is left, so seams match |
| `src/core/diff.js` | Perceptual, misalignment-tolerant difference map |
| `src/core/regions.js` | Threshold, clean up, split into regions |
| `src/core/composite.js` | Region selection, paint, feather, blend, statistics |
| `src/core/index.js` | Public API: `analyze`, `composite`, `defaultFeather(width, height)` |
| `src/png.js` | PNG decode/encode (Node only) |
| `bin/pixback.js` | CLI |

## Types and conventions

- **Image**: `{width, height, data}`, `data` is a `Uint8ClampedArray` of RGBA, 4 bytes per pixel (same shape as `ImageData`).
- **Plane**: `{width, height, data}`, `data` is a `Float32Array`, one value per pixel.
- **Transform**: `{a, b, c, d, e, f}` maps an original pixel index `(x, y)` to edit pixel indexes
  `u = a*x + b*y + c`, `v = d*x + e*y + f`. Pixel indexes are pixel centres. When a grid is box-downsampled by `s`,
  `x_full = (x_small + 0.5) * s - 0.5`.
- **Work grid**: the difference, regions, paint and feather live on a grid `factor` times smaller than the original
  (`factor = max(ceil(max(width, height) / 1400), round(1 / edit scale))`: 1 for small images, 2 at 1792x2400, 3 at 4000x3000, and never finer than the edit's own resolution).
  Size: `ceil(width / factor) x ceil(height / factor)`. Only the warp and the final blend touch every full-size pixel.

## Public API (`src/core/index.js`)

```js
const analysis = analyze(original, edited, { onStage });   // onStage(name, ms) is optional
const result = composite(analysis, { sensitivity, feather, disabledRegions, paint });
```

`analysis`:

| Field | Meaning |
| --- | --- |
| `refusal` | `null`, or `{code, message}`: `cannot-align` or `global-edit` (`global-edit`: more than 60% changed, a mean colour change above 40 levels, or above 15 with no local change). Then `composite` throws. |
| `warnings` | `[{code, message}]`: `low-resolution-edit`, `no-change`, `partial-coverage` |
| `alignment` | `{transform, score, shift: {x, y}, scale: {x, y}, rotation}`; score 0..1 = share of textured tiles that match |
| `color` | `{matrix, curves, inliers, drift}`; drift = mean colour change in levels (0-255) |
| `aligned` | Image: the edit on the original's grid, colour corrected. `null` when refused as `cannot-align` |
| `diff` | Plane on the work grid, roughly CIELAB units |
| `valid` | `Uint8Array` on the work grid: 1 where the edit covers the original |
| `factor` | Work grid factor |
| `regions` | Regions at the default sensitivity |
| `stats` | `{changedPercent}` at the default sensitivity |
| `timings` | `{stage: ms}` |

A **region** is `{id, bbox: {x, y, width, height}, area, areaPercent, meanChange, enabled}`; `bbox` and `area` in original pixels.
Regions are sorted by area, largest first. `id` is the work-grid index of the region's strongest pixel, so a region
usually keeps its id when the sensitivity changes.

`composite` options, all optional:

| Option | Default | Meaning |
| --- | --- | --- |
| `sensitivity` | 50 | 0-100; higher finds fainter changes |
| `feather` | 0.6% of the longest side | Width of the soft border, in original pixels, outside the mask |
| `disabledRegions` | `[]` | Ids of rejected regions. A list of *rejected* ids, so regions that appear at a higher sensitivity start enabled |
| `paint` | `null` | `Uint8Array` on the work grid: 0 = automatic, 1 = always the edit, 2 = always the original |

`result`: `{image, mask, regions, stats: {exactPercent, maskPercent}}`. `mask` is a full-size `Uint8Array` of the blend
alpha (0 = original byte for byte). `composite` never changes `analysis`, except for a cache of the last sensitivity's regions.

**In a Web Worker**: keep `analysis` in the worker, post only option objects in and `result.image` / `result.mask`
buffers out (transferable: they are new on every call).

## Algorithms

**Alignment**: coarse exhaustive search, then robust direct refinement.
1. On a grid of at most 96 px, both images are locally normalised (minus local mean, over local deviation), which
   removes tone changes and stops a strong edit from dominating. Correlation is tried for every shift and scale, for each way the
   edit's frame may map to the original's (stretched, cropped, extended).
2. The best few candidates are refined with Gauss-Newton on the luma pyramid: similarity at coarse levels, affine
   later, with gain and offset as extra unknowns and Tukey weights, so edited pixels lose their vote. Only the strongest gradient in
   each cell is used, and levels above 2000 px are skipped, so the cost hardly grows with the image.
3. The winner has the highest score: the share of textured tiles whose correlation with the original passes 0.6.
   Few matching tiles means `cannot-align`.

Why not feature points or phase correlation: features need a descriptor and matcher for the same result, and phase
correlation finds one shift, not scale, and is easily fooled by large edits.

**Colour**: a 3x4 matrix (saturation drift is common, and per-channel gains can't express it) plus a small per-channel
tone curve. It starts from a RANSAC per-channel gain/offset, so that a large recoloured object can't pull it, and is
polished with reweighted least squares that ignores clipped pixels. The remaining slow drift is measured where nothing changed
and interpolated under the edits, so pasted regions meet the photo at the same colour.

**Difference**: CIELAB with chroma-weighted distance at two scales. The fine scale compares each pixel with
the range of its neighbours in the other image, both ways, so a one-pixel misalignment is not a change, while a removed
thin line is. The coarse scale compares local means, which ignores redrawn texture.

**Regions**: hysteresis (weak pixels count only when connected to a strong core), closing, hole filling, a
safety margin, and removal of specks (tiny pieces, and small ones that are also faint). The threshold follows the pair's own noise (5.5 times the lower quartile of the difference map, kept between 4 and 12), so a clean edit gets a sensitive mask and a redrawn one does not light up everywhere. Nearby pieces share one region, so a word is one region, not six letters.
A strongly changed object that touches a large, much fainter change is split off (at a third of its peak difference), so a new
top can be kept while the redrawn skirt under it is rejected. The split happens only when the strong part has a crisp edge: its
outline must hardly grow (at most 1.3 times the area) when the level is halved. Otherwise it is one object with soft shading.
Two touching changes of similar strength stay one region.

**Blend**: chamfer distance outside the mask, smoothstep ramp over the feather width, linear blend. Alpha 0 is copied, never
computed, which is what guarantees exactness. Poisson blending was rejected: it bleeds colour through the whole region.

## Limits

- One global transform: an object the AI moved on its own is a change, not a misalignment.
- PNG: 8-bit, non-interlaced only. The browser decodes images itself.
