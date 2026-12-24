/**
 * Stage: draws the two pictures with a divider and handles divider, pan,
 * zoom and brush input. Pure view maths come from `./viewport.js`.
 */
import { fitView, zoomAt, clampView, isFit, nextStep, toImage } from './viewport.js';

const INK = '#141414';
const LIGHT_LINE = '#FFFFFF';
const YELLOW = '#F2D400';

/** Cubic-bezier easing, evaluated by solving x(u) = t. */
function cubicBezier(x1, y1, x2, y2) {
  return function ease(t) {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let u = t;
    for (let i = 0; i < 8; i++) {
      const x = 3 * (1 - u) * (1 - u) * u * x1 + 3 * (1 - u) * u * u * x2 + u * u * u;
      const dx = 3 * (1 - u) * (1 - u) * x1 + 6 * (1 - u) * u * (x2 - x1) + 3 * u * u * (1 - x2);
      if (Math.abs(dx) < 1e-6) break;
      u -= (x - t) / dx;
    }
    return 3 * (1 - u) * (1 - u) * u * y1 + 3 * (1 - u) * u * u * y2 + u * u * u;
  };
}

const SWEEP_EASE = cubicBezier(0.65, 0, 0.2, 1);

// 78% down the visible picture, so the handle does not cover the subject.
const HANDLE_HEIGHT = 0.78;
// Extra clearance beyond the label width, so the handle never covers a label.
const LABEL_CLEARANCE = 38;

/**
 * Create a stage bound to the given elements.
 * @param {{root: HTMLElement, canvas: HTMLCanvasElement, range: HTMLInputElement, handle: HTMLElement, leftLabel: HTMLElement, rightLabel: HTMLElement}} elements
 * @param {{onView?: Function, onStroke?: Function, onInteract?: Function}} [callbacks]
 * @returns {{setPictures: Function, setDivider: Function, divider: number, sweep: Function, setOutline: Function, setBrush: Function, zoom: Function, fit: Function, refresh: Function}}
 */
export function createStage(elements, callbacks = {}) {
  const { root, canvas, range, handle, leftLabel, rightLabel } = elements;
  const onView = callbacks.onView || (() => {});
  const onStroke = callbacks.onStroke || (() => {});
  const onInteract = callbacks.onInteract || (() => {});

  const ctx = canvas.getContext('2d');

  let pictures = null;
  let view = { scale: 1, x: 0, y: 0 };
  let dividerFraction = 0.5;
  let outline = null;
  let brush = null;
  let brushCursor = null;
  let dpr = window.devicePixelRatio || 1;
  let lastSize = { width: 0, height: 0 };
  let interacted = false;
  let drawPending = false;
  let sweepId = null;

  const pointers = new Map();
  let dragMode = null;
  let lastPanPoint = null;
  let lastPaintPoint = null;
  let pinchPrev = null;

  function stageSize() {
    return { width: root.clientWidth, height: root.clientHeight };
  }

  function imageSize() {
    return pictures ? { width: pictures.width, height: pictures.height } : null;
  }

  function markInteract() {
    if (!interacted) {
      interacted = true;
      onInteract();
    }
  }

  function stopSweep() {
    if (sweepId !== null) {
      cancelAnimationFrame(sweepId);
      sweepId = null;
    }
  }

  function updateTouchAction() {
    const size = stageSize();
    const fit = !pictures || !size.width || !size.height
      ? true
      : isFit(view, size, imageSize());
    root.style.touchAction = fit && !brush ? 'pan-y' : 'none';
  }

  function emitView() {
    const size = stageSize();
    if (!pictures || !size.width || !size.height) return;
    onView({
      percent: Math.round(view.scale * 100),
      isFit: isFit(view, size, imageSize()),
    });
  }

  function setView(nextView) {
    view = nextView;
    updateTouchAction();
    emitView();
    scheduleDraw();
  }

  function scheduleDraw() {
    if (drawPending) return;
    drawPending = true;
    requestAnimationFrame(() => {
      drawPending = false;
      draw();
    });
  }

  function syncDividerUI() {
    const pct = Math.round(dividerFraction * 100);
    range.value = String(pct);
    const leftText = (leftLabel.textContent || '').trim() || 'Left';
    const rightText = (rightLabel.textContent || '').trim() || 'Right';
    range.setAttribute('aria-valuetext', `${pct}% ${leftText}, ${100 - pct}% ${rightText}`);
  }

  function setDividerInternal(fraction) {
    dividerFraction = Math.min(1, Math.max(0, fraction));
    syncDividerUI();
    scheduleDraw();
  }

  function visibleRect() {
    const size = stageSize();
    if (!pictures || !size.width || !size.height) return null;
    const x = Math.max(view.x, 0);
    const y = Math.max(view.y, 0);
    const right = Math.min(view.x + pictures.width * view.scale, size.width);
    const bottom = Math.min(view.y + pictures.height * view.scale, size.height);
    if (right - x <= 0 || bottom - y <= 0) return null;
    return { x, y, width: right - x, height: bottom - y };
  }

  function fractionFromStageX(x) {
    const rect = visibleRect();
    if (!rect) return dividerFraction;
    return Math.min(1, Math.max(0, (x - rect.x) / rect.width));
  }

  function stagePoint(event) {
    const rect = root.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function syncCanvasSize() {
    const size = stageSize();
    dpr = window.devicePixelRatio || 1;
    const cw = Math.round(size.width * dpr);
    const ch = Math.round(size.height * dpr);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
  }

  function draw() {
    const size = stageSize();
    if (!size.width || !size.height) return;
    syncCanvasSize();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);

    if (!pictures) {
      handle.style.visibility = 'hidden';
      leftLabel.style.visibility = 'hidden';
      rightLabel.style.visibility = 'hidden';
      return;
    }

    const rect = visibleRect();
    if (!rect) {
      handle.style.visibility = 'hidden';
      leftLabel.style.visibility = 'hidden';
      rightLabel.style.visibility = 'hidden';
      return;
    }

    const dividerX = rect.x + dividerFraction * rect.width;
    const devicePerImage = view.scale * dpr;
    ctx.imageSmoothingEnabled = devicePerImage <= 2;
    if (ctx.imageSmoothingEnabled) ctx.imageSmoothingQuality = 'high';

    // Left picture, clipped to the left of the divider.
    if (dividerX > rect.x) {
      const sx = (rect.x - view.x) / view.scale;
      const sy = (rect.y - view.y) / view.scale;
      const sw = (dividerX - rect.x) / view.scale;
      const sh = rect.height / view.scale;
      ctx.save();
      ctx.beginPath();
      ctx.rect(rect.x, rect.y, dividerX - rect.x, rect.height);
      ctx.clip();
      ctx.drawImage(pictures.left, sx, sy, sw, sh, rect.x, rect.y, dividerX - rect.x, rect.height);
      ctx.restore();
    }
    // Right picture, clipped to the right of the divider.
    if (dividerX < rect.x + rect.width) {
      const sx = (dividerX - view.x) / view.scale;
      const sy = (rect.y - view.y) / view.scale;
      const sw = (rect.x + rect.width - dividerX) / view.scale;
      const sh = rect.height / view.scale;
      ctx.save();
      ctx.beginPath();
      ctx.rect(dividerX, rect.y, rect.x + rect.width - dividerX, rect.height);
      ctx.clip();
      ctx.drawImage(pictures.right, sx, sy, sw, sh, dividerX, rect.y, rect.x + rect.width - dividerX, rect.height);
      ctx.restore();
    }

    // Divider: 1px light line, 2px ink line, 1px light line, over the picture height only.
    ctx.fillStyle = LIGHT_LINE;
    ctx.fillRect(dividerX - 2, rect.y, 1, rect.height);
    ctx.fillStyle = INK;
    ctx.fillRect(dividerX - 1, rect.y, 2, rect.height);
    ctx.fillStyle = LIGHT_LINE;
    ctx.fillRect(dividerX + 1, rect.y, 1, rect.height);

    if (outline) {
      const ox = view.x + outline.x * view.scale;
      const oy = view.y + outline.y * view.scale;
      const ow = outline.width * view.scale;
      const oh = outline.height * view.scale;
      ctx.lineWidth = 4;
      ctx.strokeStyle = INK;
      ctx.strokeRect(ox, oy, ow, oh);
      ctx.lineWidth = 2;
      ctx.strokeStyle = YELLOW;
      ctx.strokeRect(ox, oy, ow, oh);
    }

    if (brush && brushCursor) {
      const cx = view.x + brushCursor.x * view.scale;
      const cy = view.y + brushCursor.y * view.scale;
      const r = brush.radius * view.scale;
      if (brush.keep) {
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(242,212,0,0.2)';
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(255,255,255,0.6)';
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = INK;
      ctx.stroke();
    }

    handle.style.visibility = 'visible';
    handle.style.transform = `translate(${dividerX}px, ${rect.y + rect.height * HANDLE_HEIGHT}px) translate(-50%, -50%)`;

    const leftWidth = dividerX - rect.x;
    const rightWidth = rect.x + rect.width - dividerX;
    leftLabel.style.visibility = leftWidth < leftLabel.offsetWidth + LABEL_CLEARANCE ? 'hidden' : 'visible';
    leftLabel.style.transform = `translate(${rect.x + 8}px, ${rect.y + rect.height - 8}px) translate(0, -100%)`;
    rightLabel.style.visibility = rightWidth < rightLabel.offsetWidth + LABEL_CLEARANCE ? 'hidden' : 'visible';
    rightLabel.style.transform = `translate(${rect.x + rect.width - 8}px, ${rect.y + rect.height - 8}px) translate(-100%, -100%)`;
  }

  function handleResize() {
    const size = stageSize();
    if (size.width === lastSize.width && size.height === lastSize.height) return;
    const wasFit = pictures && lastSize.width && lastSize.height
      ? isFit(view, lastSize, imageSize())
      : true;
    lastSize = { ...size };
    if (pictures && size.width && size.height) {
      view = wasFit
        ? fitView(size, imageSize())
        : clampView(view, size, imageSize());
      updateTouchAction();
      emitView();
    }
    scheduleDraw();
  }

  function centerBrushCursor() {
    if (!pictures) return { x: 0, y: 0 };
    return { x: pictures.width / 2, y: pictures.height / 2 };
  }

  function setPictures(next) {
    if (!next) {
      pictures = null;
      handle.style.visibility = 'hidden';
      leftLabel.style.visibility = 'hidden';
      rightLabel.style.visibility = 'hidden';
      scheduleDraw();
      return;
    }
    const isNewSize = !pictures || pictures.width !== next.width || pictures.height !== next.height;
    pictures = { width: next.width, height: next.height, left: next.left, right: next.right };
    const size = stageSize();
    if (isNewSize) {
      view = size.width && size.height ? fitView(size, imageSize()) : { scale: 1, x: 0, y: 0 };
      lastSize = size; // the size this view fits, so that the next resize fits it again
    } else if (size.width && size.height) {
      view = clampView(view, size, imageSize());
    }
    updateTouchAction();
    emitView();
    scheduleDraw();
  }

  function setDivider(fraction) {
    stopSweep();
    setDividerInternal(fraction);
  }

  function sweep(from, to, milliseconds) {
    stopSweep();
    if (!milliseconds || milliseconds <= 0 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setDividerInternal(to);
      return;
    }
    const start = performance.now();
    const frame = (now) => {
      const progress = Math.min(1, Math.max(0, (now - start) / milliseconds));
      setDividerInternal(from + (to - from) * SWEEP_EASE(progress));
      if (progress < 1) {
        sweepId = requestAnimationFrame(frame);
      } else {
        sweepId = null;
      }
    };
    sweepId = requestAnimationFrame(frame);
  }

  function setOutline(bbox) {
    outline = bbox || null;
    scheduleDraw();
  }

  function setBrush(next) {
    brush = next || null;
    brushCursor = null;
    if (brush) {
      root.setAttribute('tabindex', '0');
    } else {
      root.removeAttribute('tabindex');
    }
    updateTouchAction();
    scheduleDraw();
  }

  function fit() {
    if (!pictures) return;
    const size = stageSize();
    if (!size.width || !size.height) return;
    setView(fitView(size, imageSize()));
  }

  function zoom(direction) {
    if (!pictures) return;
    const size = stageSize();
    if (!size.width || !size.height) return;
    const fitScale = fitView(size, imageSize()).scale;
    const next = nextStep(view.scale, fitScale, direction);
    setView(zoomAt(view, size, imageSize(), next, { x: size.width / 2, y: size.height / 2 }));
  }

  function refresh() {
    scheduleDraw();
  }

  // --- Pointer input ---

  root.addEventListener('pointerdown', (event) => {
    stopSweep();
    markInteract();
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const point = stagePoint(event);
    try { root.setPointerCapture(event.pointerId); } catch { /* already released */ }
    pointers.set(event.pointerId, point);

    if (pointers.size === 2) {
      if (dragMode === 'paint') {
        onStroke('end');
        dragMode = null;
      }
      const [a, b] = [...pointers.values()];
      pinchPrev = {
        dist: Math.hypot(a.x - b.x, a.y - b.y),
        mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      };
      dragMode = 'pinch';
      return;
    }
    if (pointers.size > 2) return;

    if (event.target === handle || handle.contains(event.target)) {
      dragMode = 'divider';
      setDividerInternal(fractionFromStageX(point.x));
      return;
    }
    if (!pictures) return;
    const imgPoint = toImage(view, point);
    const inside = imgPoint.x >= 0 && imgPoint.x <= pictures.width
      && imgPoint.y >= 0 && imgPoint.y <= pictures.height;
    if (brush) {
      if (inside) {
        dragMode = 'paint';
        brushCursor = { ...imgPoint };
        lastPaintPoint = { ...imgPoint };
        onStroke('start', { ...imgPoint }, { ...imgPoint });
        scheduleDraw();
      }
      return;
    }
    const size = stageSize();
    if (!size.width || !size.height) return;
    if (isFit(view, size, imageSize())) {
      if (inside) {
        dragMode = 'divider';
        if (event.pointerType !== 'touch') {
          setDividerInternal(fractionFromStageX(point.x));
        }
      }
    } else {
      dragMode = 'pan';
      lastPanPoint = point;
    }
  });

  root.addEventListener('pointermove', (event) => {
    const point = stagePoint(event);
    if (pointers.has(event.pointerId)) pointers.set(event.pointerId, point);

    if (dragMode === 'pinch' && pointers.size >= 2 && pictures) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      if (pinchPrev && pinchPrev.dist > 0) {
        const size = stageSize();
        let nextView = zoomAt(view, size, imageSize(), view.scale * (dist / pinchPrev.dist), mid);
        nextView = clampView({
          scale: nextView.scale,
          x: nextView.x + (mid.x - pinchPrev.mid.x),
          y: nextView.y + (mid.y - pinchPrev.mid.y),
        }, size, imageSize());
        setView(nextView);
      }
      pinchPrev = { dist, mid };
      return;
    }
    if (dragMode === 'divider') {
      setDividerInternal(fractionFromStageX(point.x));
      return;
    }
    if (dragMode === 'pan' && pictures) {
      if (lastPanPoint) {
        const size = stageSize();
        setView(clampView({
          scale: view.scale,
          x: view.x + (point.x - lastPanPoint.x),
          y: view.y + (point.y - lastPanPoint.y),
        }, size, imageSize()));
      }
      lastPanPoint = point;
      return;
    }
    if (dragMode === 'paint' && pictures) {
      const imgPoint = toImage(view, point);
      brushCursor = { ...imgPoint };
      if (lastPaintPoint) onStroke('move', { ...lastPaintPoint }, { ...imgPoint });
      lastPaintPoint = { ...imgPoint };
      scheduleDraw();
      return;
    }
    if (brush && pictures && !event.buttons) {
      const imgPoint = toImage(view, point);
      const inside = imgPoint.x >= 0 && imgPoint.x <= pictures.width
        && imgPoint.y >= 0 && imgPoint.y <= pictures.height;
      if (inside) {
        if (!brushCursor || brushCursor.x !== imgPoint.x || brushCursor.y !== imgPoint.y) {
          brushCursor = imgPoint;
          scheduleDraw();
        }
      } else if (brushCursor) {
        brushCursor = null;
        scheduleDraw();
      }
    }
  });

  function endPointer(event, isUp = false) {
    if (isUp && dragMode === 'divider' && event.pointerType === 'touch') {
      setDividerInternal(fractionFromStageX(stagePoint(event).x));
    }
    const wasPaint = dragMode === 'paint' && pointers.has(event.pointerId);
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinchPrev = null;
    if (wasPaint) onStroke('end');
    if (pointers.size <= 1) {
      dragMode = null;
      lastPanPoint = null;
      lastPaintPoint = null;
    }
  }

  root.addEventListener('pointerup', (event) => endPointer(event, true));
  root.addEventListener('pointercancel', (event) => endPointer(event, false));
  root.addEventListener('pointerleave', () => {
    if (brush && dragMode !== 'paint' && brushCursor) {
      brushCursor = null;
      scheduleDraw();
    }
  });

  root.addEventListener('wheel', (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    if (!pictures) return;
    event.preventDefault();
    markInteract();
    const size = stageSize();
    if (!size.width || !size.height) return;
    const factor = event.deltaY < 0 ? 1.2 : 1 / 1.2;
    setView(zoomAt(view, size, imageSize(), view.scale * factor, stagePoint(event)));
  }, { passive: false });

  // --- Keyboard input ---

  range.addEventListener('input', () => {
    stopSweep();
    markInteract();
    setDividerInternal(Number(range.value) / 100);
  });

  range.addEventListener('keydown', (event) => {
    stopSweep();
    markInteract();
    if (event.key === '+' || event.key === '-' || event.key === '0') {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === '+') zoom(1);
      else if (event.key === '-') zoom(-1);
      else fit();
    }
  });

  root.addEventListener('keydown', (event) => {
    stopSweep();
    markInteract();
    if (event.target !== root) return;
    if (event.key === '+' || event.key === '-' || event.key === '0') {
      event.preventDefault();
      if (event.key === '+') zoom(1);
      else if (event.key === '-') zoom(-1);
      else fit();
      return;
    }
    if (!brush) return;
    if (event.key.startsWith('Arrow')) {
      event.preventDefault();
      if (!brushCursor) brushCursor = centerBrushCursor();
      const step = Math.max(1, brush.radius / 2);
      if (event.key === 'ArrowLeft') brushCursor.x -= step;
      else if (event.key === 'ArrowRight') brushCursor.x += step;
      else if (event.key === 'ArrowUp') brushCursor.y -= step;
      else if (event.key === 'ArrowDown') brushCursor.y += step;
      if (pictures) {
        brushCursor.x = Math.min(pictures.width, Math.max(0, brushCursor.x));
        brushCursor.y = Math.min(pictures.height, Math.max(0, brushCursor.y));
      }
      scheduleDraw();
      return;
    }
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (!brushCursor) brushCursor = centerBrushCursor();
      onStroke('start', { ...brushCursor }, { ...brushCursor });
      onStroke('end');
    }
  });

  handle.style.touchAction = 'none';
  new ResizeObserver(handleResize).observe(root);
  syncDividerUI();
  updateTouchAction();
  scheduleDraw();

  return {
    setPictures,
    setDivider,
    get divider() { return dividerFraction; },
    sweep,
    setOutline,
    setBrush,
    zoom,
    fit,
    refresh,
  };
}