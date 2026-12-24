/**
 * Pure view maths for a picture shown in a stage: fit, zoom, pan clamping and
 * coordinate conversion. No DOM, no imports.
 *
 * A view is a plain object `{scale, x, y}`: `scale` is stage px per image px,
 * and `x`, `y` is the stage position of the image's top left corner.
 * Functions never change their arguments.
 */

/** Largest zoom, as stage px per image px. */
export const MAX_SCALE = 8;

/** Largest scale a picture is blown up to when fitting, however large the stage. */
const MAX_FIT_SCALE = 4;

/**
 * Largest scale at which the whole image fits inside the stage minus `pad` on
 * every side, capped at 4, centred in the stage.
 * @param {{width: number, height: number}} stage
 * @param {{width: number, height: number}} image
 * @param {number} [pad=0] padding in stage px on every side
 * @returns {{scale: number, x: number, y: number}}
 */
export function fitView(stage, image, pad = 0) {
  if (!(stage.width > 0) || !(stage.height > 0) || !(image.width > 0) || !(image.height > 0)) {
    return { scale: 1, x: 0, y: 0 };
  }
  // Keep the scale finite and above 0 even when the padding swallows the stage.
  const availableWidth = Math.max(stage.width - 2 * pad, 1);
  const availableHeight = Math.max(stage.height - 2 * pad, 1);
  const scale = Math.min(availableWidth / image.width, availableHeight / image.height, MAX_FIT_SCALE);
  return {
    scale,
    x: (stage.width - image.width * scale) / 2,
    y: (stage.height - image.height * scale) / 2,
  };
}

/**
 * New view at `scale`, clamped between the fit scale and the maximum, keeping
 * the image point under `point` under `point`, then clamped to the stage.
 * @param {{scale: number, x: number, y: number}} view
 * @param {{width: number, height: number}} stage
 * @param {{width: number, height: number}} image
 * @param {number} scale requested scale
 * @param {{x: number, y: number}} point stage px
 * @param {number} [pad=0] padding used for the fit scale, in stage px
 * @returns {{scale: number, x: number, y: number}}
 */
export function zoomAt(view, stage, image, scale, point, pad = 0) {
  const fitScale = fitView(stage, image, pad).scale;
  const clampedScale = Math.min(Math.max(scale, fitScale), Math.max(MAX_SCALE, fitScale));
  const imagePoint = toImage(view, point);
  return clampView(
    {
      scale: clampedScale,
      x: point.x - imagePoint.x * clampedScale,
      y: point.y - imagePoint.y * clampedScale,
    },
    stage,
    image,
  );
}

/**
 * Clamp a view per axis: centre the image when it is smaller than the stage,
 * otherwise keep the stage fully covered.
 * @param {{scale: number, x: number, y: number}} view
 * @param {{width: number, height: number}} stage
 * @param {{width: number, height: number}} image
 * @returns {{scale: number, x: number, y: number}}
 */
export function clampView(view, stage, image) {
  const scaledWidth = image.width * view.scale;
  const scaledHeight = image.height * view.scale;
  return {
    scale: view.scale,
    x: scaledWidth < stage.width
      ? (stage.width - scaledWidth) / 2
      : Math.min(0, Math.max(stage.width - scaledWidth, view.x)),
    y: scaledHeight < stage.height
      ? (stage.height - scaledHeight) / 2
      : Math.min(0, Math.max(stage.height - scaledHeight, view.y)),
  };
}

/**
 * Whether the view is at the fit scale, within 0.1%.
 * @param {{scale: number, x: number, y: number}} view
 * @param {{width: number, height: number}} stage
 * @param {{width: number, height: number}} image
 * @param {number} [pad=0] padding used for the fit scale, in stage px
 * @returns {boolean}
 */
export function isFit(view, stage, image, pad = 0) {
  const fitScale = fitView(stage, image, pad).scale;
  return Math.abs(view.scale - fitScale) <= fitScale * 0.001;
}

/**
 * Next zoom step for the plus (1) and minus (-1) buttons: the fit scale, then
 * 0.25, 0.5, 1, 2, 4, 8 that are larger than the fit scale. Returns the nearest
 * step strictly beyond `scale` in that direction, within 0.1% tolerance, or
 * the last/first step when there is none.
 * @param {number} scale current scale
 * @param {number} fit fit scale
 * @param {number} direction 1 for plus, -1 for minus
 * @returns {number}
 */
export function nextStep(scale, fit, direction) {
  const steps = [fit, ...[0.25, 0.5, 1, 2, 4, 8].filter((step) => step > fit)];
  if (direction < 0) {
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i] < scale * 0.999) return steps[i];
    }
    return steps[0];
  }
  for (const step of steps) {
    if (step > scale * 1.001) return step;
  }
  return steps[steps.length - 1];
}

/**
 * Stage px to image px (floats).
 * @param {{scale: number, x: number, y: number}} view
 * @param {{x: number, y: number}} point stage px
 * @returns {{x: number, y: number}} image px
 */
export function toImage(view, point) {
  return {
    x: (point.x - view.x) / view.scale,
    y: (point.y - view.y) / view.scale,
  };
}

/**
 * Image px to stage px.
 * @param {{scale: number, x: number, y: number}} view
 * @param {{x: number, y: number}} point image px
 * @returns {{x: number, y: number}} stage px
 */
export function toStage(view, point) {
  return {
    x: view.x + point.x * view.scale,
    y: view.y + point.y * view.scale,
  };
}