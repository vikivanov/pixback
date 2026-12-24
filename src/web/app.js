/**
 * App: wires the stage, worker engine and file slots together.
 * `pictures` is the pair currently being analysed or shown (the example
 * or the visitor's pair); `mine` is the visitor's own pair, kept apart
 * so the example can stay on the stage while only one file is in.
 * `info` is the worker's load result for `pictures` (null until loaded);
 * `display` holds the canvases the stage draws from, rebuilt per pair.
 */
import { createEngine } from './engine.js';
import { createStage } from './stage.js';
import { openFile, openImage, readPixels, canvasIsExact, receiveFiles } from './files.js';
import { createPaint, KEEP, RESTORE } from './paint.js';
import { percent, areaPercent, alignmentSentence, colourSentence, regionNames, summaryTitle, stageWords, refusalAdvice, guessOrder, downloadName } from './words.js';
import './page.js';

const $ = (id) => document.getElementById(id);
const canvasExact = canvasIsExact();
const EXAMPLE_NAME = 'mug.webp';

// Pair being analysed or shown, the visitor's own pair, and whether it is the example.
let pictures = [null, null];
let mine = [null, null];
let isExample = false;
// Worker load result for the current pair.
let info = null;
// Render options sent to the worker.
let options = { sensitivity: 50, feather: 3, disabled: new Set(), paint: null };
// Current view and left-side choice.
let view = 'drift';
let left = 'ai';
// Canvases the stage draws from.
let display = { original: null, ai: null, result: null, driftLeft: null, driftRight: null };
// Result and drift state for the current pair.
let hasResult = false;
let firstResultDone = false;
let firstResultEver = false;
let hasDriftViews = false;
let driftStale = true;
// Refusal and interaction state.
let refusalActive = false;
let interacted = false;
let pendingWork = false;
// Bookkeeping for loads, the example and the brush.
let analysisToken = 0;
let pageFilled = false;
let exampleLoading = false;
let brushMode = 'off';
let brushSize = 60;
// Stage canvas identity cache.
let stageLeftCanvas = null;
let stageRightCanvas = null;
// Region row cache.
let regionKey = '';
const regionById = new Map();
let hoveredRegion = null;
let focusedRegion = null;
const slotTokens = [0, 0];

const stageEl = $('stage');
const canvasEl = $('stage-canvas');
const dividerEl = $('divider');
const handleEl = $('handle');
const labelLeft = $('label-left');
const labelRight = $('label-right');
const panel = $('panel');
const resultPanel = $('result-panel');
const refusalEl = $('refusal');
const progressEl = $('progress');
const progressText = $('progress-text');
const progressBar = $('progress-bar');
const announceEl = $('announce');
const summaryEl = $('summary');
const summaryTitleEl = $('summary-title');
const noticesEl = $('notices');
// Windows with room for the open summary and three changes.
const roomy = window.matchMedia('(min-width: 900px) and (min-height: 800px)');
const fileProblem = $('file-problem');
const readoutEl = document.querySelector('.readout');
const viewFieldset = $('view');
const leftFieldset = $('left-side');
const zoomFitBtn = $('zoom-fit');
const downloadBtn = $('download');
const sensitivityInput = $('sensitivity');
const featherInput = $('feather');
const brushSizeInput = $('brush-size');
const undoBtn = $('undo');
const clearBtn = $('clear-paint');
const regionsEl = $('regions');
const noRegionsEl = $('no-regions');
const changeCountEl = $('change-count');
const sampleOriginal = $('sample-original');
const sampleEdited = $('sample-edited');

function announce(message) {
  announceEl.textContent = message;
}

function notice(text) {
  const p = document.createElement('p');
  p.className = 'notice';
  p.textContent = text;
  return p;
}

function showProblem(text) {
  if (document.body.dataset.mode === 'intro') {
    fileProblem.hidden = false;
    fileProblem.textContent = 'Problem: ' + text;
  } else if (refusalActive) {
    const li = document.createElement('li');
    li.textContent = 'Problem: ' + text;
    $('refusal-advice').appendChild(li);
    announce(text);
  } else {
    noticesEl.prepend(notice('Problem: ' + text));
    summaryEl.open = true;
  }
}

function clearProblem() {
  fileProblem.hidden = true;
  fileProblem.textContent = '';
}

function setRadio(name, value) {
  document.querySelectorAll(`input[name="${name}"]`).forEach((input) => {
    input.checked = input.value === value;
  });
}

function updateLegends() {
  const driftLegend = $('legend-drift');
  const photoLegend = $('legend-photo');
  if (view === 'drift') {
    driftLegend.hidden = false;
    photoLegend.hidden = true;
  } else {
    driftLegend.hidden = true;
    photoLegend.hidden = false;
    if (!hasResult) {
      photoLegend.textContent = "Left: the AI version. Right: your original.";
    } else if (left === 'original') {
      photoLegend.textContent = "Left: your original. Right: Pixback's result.";
    } else {
      photoLegend.textContent = "Left: the AI's file as it came. Right: Pixback's result.";
    }
  }
}

function updateSwitches() {
  viewFieldset.disabled = refusalActive;
  leftFieldset.disabled = view === 'drift' || refusalActive;
}

function makeCanvas(width, height) {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c;
}

function drawInto(source, dest) {
  dest.getContext('2d').drawImage(source, 0, 0, dest.width, dest.height);
}

function createDisplayCanvases(original, edited) {
  display.original = makeCanvas(original.width, original.height);
  drawInto(original.canvas, display.original);
  display.ai = makeCanvas(original.width, original.height);
  drawInto(edited.canvas, display.ai);
  display.result = makeCanvas(original.width, original.height);
  display.driftLeft = makeCanvas(original.width, original.height);
  display.driftRight = makeCanvas(original.width, original.height);
}

function putImage(image, dest) {
  if (!image || !dest) return;
  const data = image.data instanceof Uint8ClampedArray ? image.data : new Uint8ClampedArray(image.data);
  dest.getContext('2d').putImageData(new ImageData(data, image.width, image.height), 0, 0);
}

function refreshStage() {
  if (!display.ai || !display.original) return;
  let leftCanvas;
  let rightCanvas;
  let leftText;
  let rightText;
  if (!hasResult) {
    leftCanvas = display.ai;
    rightCanvas = display.original;
    leftText = 'AI version';
    rightText = 'Original';
  } else if (view === 'drift' && hasDriftViews && !driftStale) {
    leftCanvas = display.driftLeft;
    rightCanvas = display.driftRight;
    leftText = 'AI version';
    rightText = 'Pixback';
  } else if (view === 'drift') {
    return;
  } else {
    leftCanvas = left === 'original' ? display.original : display.ai;
    rightCanvas = display.result;
    leftText = left === 'original' ? 'Original' : 'AI version';
    rightText = 'Pixback';
  }
  labelLeft.textContent = leftText;
  labelRight.textContent = rightText;
  if (stageLeftCanvas !== leftCanvas || stageRightCanvas !== rightCanvas) {
    stageLeftCanvas = leftCanvas;
    stageRightCanvas = rightCanvas;
    stage.setPictures({ width: display.original.width, height: display.original.height, left: leftCanvas, right: rightCanvas });
  } else {
    stage.refresh();
  }
}

function setControlsEnabled(enabled) {
  ['group-changes', 'group-tune', 'group-brush'].forEach((id) => {
    $(id).inert = !enabled;
  });
  downloadBtn.disabled = !enabled;
}

function setupAnalysingUI() {
  resultPanel.hidden = false;
  refusalEl.hidden = true;
  readoutEl.hidden = true;
  setControlsEnabled(false);
  progressEl.hidden = false;
  progressBar.value = 0;
  progressText.textContent = stageWords(null);
  updateSwitches();
}

function setModeWork() {
  document.body.dataset.mode = 'work';
  panel.hidden = false;
  view = 'photo';
  setRadio('view', 'photo');
  stage.setDivider(0.5);
  window.scrollTo(0, 0);
  updateLegends();
  updateSwitches();
  refreshStage();
}

function enterWork() {
  setModeWork();
  panel.focus();
}

function optionsForRender() {
  return {
    sensitivity: options.sensitivity,
    feather: options.feather,
    disabledRegions: [...options.disabled],
    paint: options.paint && !options.paint.isEmpty ? options.paint.mask : null,
  };
}

function requestRender() {
  if (!info || info.refusal) return;
  const drift = view === 'drift';
  if (!drift) driftStale = true;
  engine.render(optionsForRender(), drift);
}

function updateBrushButtons() {
  undoBtn.disabled = !options.paint || !options.paint.canUndo;
  clearBtn.disabled = !options.paint || options.paint.isEmpty;
}

function syncControlsAfterLoad() {
  options.sensitivity = 50;
  options.feather = info.defaultFeather ?? 3;
  options.disabled = new Set();
  sensitivityInput.value = '50';
  $('sensitivity-value').textContent = '50';
  featherInput.value = String(options.feather);
  $('feather-value').textContent = `${options.feather} px`;
  const longest = Math.max(pictures[0].width, pictures[0].height);
  brushSizeInput.min = String(Math.max(2, Math.round(longest / 200)));
  brushSizeInput.max = String(Math.round(longest / 4));
  brushSize = Math.round(longest / 16);
  brushSizeInput.value = String(brushSize);
  $('brush-size-value').textContent = `${brushSize} px`;
  brushMode = 'off';
  setRadio('brush', 'off');
  stage.setBrush(null);
  updateBrushButtons();
}

/** The pictures and figures in the page's sections come from the example's real result. */
function fillPage(message) {
  if (pageFilled) return;
  pageFilled = true;
  const figures = {
    'ai-exact': percent(message.ai.exactPercent),
    'mean-levels': message.ai.meanLevels.toFixed(1),
    'our-exact': percent(message.stats.exactPercent),
  };
  for (const [name, text] of Object.entries(figures)) {
    document.querySelector(`[data-figure="${name}"]`).textContent = text;
  }
  const scale = display.original.width / 512;
  const sx = 150 * scale;
  const sy = 200 * scale;
  const sw = 256 * scale;
  const sh = 256 * scale;
  drawInto(display.driftLeft, $('why-ai'));
  drawInto(display.driftRight, $('why-ours'));
  $('step-find').getContext('2d').drawImage(display.driftRight, sx, sy, sw, sh, 0, 0, 512, 512);
  $('step-putback').getContext('2d').drawImage(display.result, sx, sy, sw, sh, 0, 0, 512, 512);
}

function drawRegionThumb(canvas, region) {
  if (!display.ai) return;
  const bbox = region.bbox;
  const mx = bbox.width * 0.12;
  const my = bbox.height * 0.12;
  const w = bbox.width + mx * 2;
  const h = bbox.height + my * 2;
  const side = Math.max(w, h);
  const cx = bbox.x + bbox.width / 2;
  const cy = bbox.y + bbox.height / 2;
  let x0 = cx - side / 2;
  let y0 = cy - side / 2;
  const maxSide = Math.min(display.ai.width, display.ai.height);
  const s = Math.min(side, maxSide);
  x0 = Math.max(0, Math.min(display.ai.width - s, x0));
  y0 = Math.max(0, Math.min(display.ai.height - s, y0));
  canvas.getContext('2d').drawImage(display.ai, x0, y0, s, s, 0, 0, 80, 80);
}

/** The row under the pointer wins; without one, the focused row keeps its outline. */
function updateOutline() {
  const region = regionById.get(hoveredRegion) ?? regionById.get(focusedRegion);
  stage.setOutline(region?.bbox ?? null);
}

function clearRegionRows() {
  regionKey = '';
  regionById.clear();
  regionsEl.replaceChildren();
  hoveredRegion = null; // a removed row never sends its pointerleave
  focusedRegion = null;
}

function makeRegionRow(region, name) {
  const li = document.createElement('li');
  const label = document.createElement('label');
  label.className = 'region';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.checked = !options.disabled.has(region.id);
  const thumb = document.createElement('canvas');
  thumb.width = 80;
  thumb.height = 80;
  const nameEl = document.createElement('span');
  nameEl.className = 'region-name';
  nameEl.textContent = name;
  const areaEl = document.createElement('span');
  areaEl.className = 'region-area';
  areaEl.textContent = areaPercent(region.areaPercent);
  label.append(checkbox, thumb, nameEl, areaEl);
  li.append(label);
  drawRegionThumb(thumb, region);
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) options.disabled.delete(region.id);
    else options.disabled.add(region.id);
    requestRender();
  });
  label.addEventListener('pointerenter', () => { hoveredRegion = region.id; updateOutline(); });
  label.addEventListener('pointerleave', () => { hoveredRegion = null; updateOutline(); });
  label.addEventListener('focusin', () => { focusedRegion = region.id; updateOutline(); });
  label.addEventListener('focusout', () => { focusedRegion = null; updateOutline(); });
  regionById.set(region.id, { li, label, checkbox, thumb, nameEl, areaEl, bbox: region.bbox });
  return li;
}

function updateRegions(regions) {
  const width = pictures[0]?.width ?? 0;
  const height = pictures[0]?.height ?? 0;
  const names = regionNames(regions, width, height);
  const key = regions.map((r) => r.id).join('|');
  changeCountEl.textContent = `(${regions.length})`;
  noRegionsEl.hidden = regions.length > 0;
  if (key !== regionKey) {
    clearRegionRows();
    regionKey = key;
    regions.forEach((region, i) => regionsEl.appendChild(makeRegionRow(region, names[i])));
  } else {
    regions.forEach((region, i) => {
      const entry = regionById.get(region.id);
      if (!entry) return;
      entry.checkbox.checked = !options.disabled.has(region.id);
      entry.nameEl.textContent = names[i];
      entry.areaEl.textContent = areaPercent(region.areaPercent);
      entry.bbox = region.bbox;
      drawRegionThumb(entry.thumb, region);
    });
  }
  updateOutline();
}

function handleLoaded(loaded, token, introExample) {
  if (token !== analysisToken || loaded === null) return;
  console.info(`Pixback: analysed ${loaded.width} × ${loaded.height} in ${loaded.milliseconds} ms`);
  info = loaded;
  if (pendingWork && introExample) {
    pendingWork = false;
    setModeWork();
    setupAnalysingUI();
  }
  if (loaded.refusal) {
    refusalActive = true;
    progressEl.hidden = true;
    resultPanel.hidden = true;
    refusalEl.hidden = false;
    $('refusal-title').textContent = loaded.refusal.code === 'cannot-align'
      ? "These two don't line up"
      : loaded.refusal.code === 'global-edit'
        ? 'The whole picture changed'
        : 'This pair cannot be used';
    $('refusal-reason').textContent = loaded.refusal.message ?? '';
    const adviceEl = $('refusal-advice');
    adviceEl.replaceChildren();
    refusalAdvice(loaded.refusal.code).forEach((text) => {
      const li = document.createElement('li');
      li.textContent = text;
      adviceEl.appendChild(li);
    });
    view = 'photo';
    left = 'ai';
    setRadio('view', 'photo');
    setRadio('left', 'ai');
    updateLegends();
    updateSwitches();
    refreshStage();
    return;
  }
  refusalActive = false;
  resultPanel.hidden = false;
  refusalEl.hidden = true;
  noticesEl.replaceChildren();
  if (!canvasExact) {
    noticesEl.appendChild(notice('Note: your browser adds noise to pictures read by web pages, so the result may not be exact. Try another browser, or allow canvas access for this page.'));
    summaryEl.open = true; // it is about the main promise, so never folded away
  }
  (loaded.warnings ?? []).forEach((warning) => {
    if (warning.code === 'no-change') return;
    noticesEl.appendChild(notice('Note: ' + (warning.message ?? '')));
  });
  summaryTitleEl.textContent = summaryTitle(noticesEl.children.length);
  if (loaded.alignment && pictures[0] && pictures[1]) {
    $('alignment-line').textContent = alignmentSentence(
      loaded.alignment,
      { width: pictures[0].width, height: pictures[0].height },
      { width: pictures[1].width, height: pictures[1].height },
    );
  }
  $('colour-line').textContent = colourSentence(loaded.colorDrift ?? 0);
  options.paint = createPaint(loaded.gridWidth, loaded.gridHeight);
  syncControlsAfterLoad();
  const drift = view === 'drift' || isExample;
  if (!drift) driftStale = true;
  engine.render(optionsForRender(), drift);
}

function analyse(pair) {
  pictures = pair;
  info = null;
  hasResult = false;
  firstResultDone = false;
  hasDriftViews = false;
  driftStale = true;
  refusalActive = false;
  stageLeftCanvas = null;
  stageRightCanvas = null;
  clearRegionRows();
  updateOutline();
  changeCountEl.textContent = '';
  noRegionsEl.hidden = true;
  $('alignment-line').textContent = '';
  $('colour-line').textContent = '';
  noticesEl.replaceChildren();
  summaryTitleEl.textContent = summaryTitle(0);
  summaryEl.open = roomy.matches;
  createDisplayCanvases(pair[0], pair[1]);
  const token = ++analysisToken;
  const introExample = isExample && document.body.dataset.mode === 'intro' && !pendingWork;
  pendingWork = false;
  if (introExample) {
    sampleOriginal.hidden = false;
    sampleEdited.hidden = false;
    progressEl.hidden = true;
  } else {
    sampleOriginal.hidden = true;
    sampleEdited.hidden = true;
    setModeWork();
    setupAnalysingUI();
  }
  engine.load(readPixels(pair[0]), readPixels(pair[1])).then(
    (loaded) => handleLoaded(loaded, token, introExample),
    (error) => {
      if (token !== analysisToken) return;
      progressEl.hidden = true;
      showProblem(error.message ?? 'The pictures could not be analysed.');
    },
  );
}

async function loadExample() {
  if (exampleLoading) return;
  exampleLoading = true;
  if (!(mine[0] && mine[1])) {
    progressEl.hidden = false;
    progressText.textContent = 'Loading the example';
    progressBar.value = 0;
  }
  try {
    for (const sample of [sampleOriginal, sampleEdited]) {
      if (!sample.hasAttribute('src')) sample.src = sample.dataset.src;
    }
    const [original, edited] = await Promise.all([
      openImage(sampleOriginal, EXAMPLE_NAME),
      openImage(sampleEdited, 'mug-edited.webp'),
    ]);
    document.body.dataset.example = 'ready';
    if (mine[0] && mine[1]) return; // the visitor was faster with their own pair
    isExample = true;
    analyse([original, edited]);
  } catch {
    sampleOriginal.removeAttribute('src'); // so that "Try the example" fetches them again
    sampleEdited.removeAttribute('src');
    if (mine[0] && mine[1]) return;
    pendingWork = false;
    progressEl.hidden = true;
    showProblem('The example could not be loaded. You can still use your own pictures.');
  } finally {
    exampleLoading = false;
  }
}

function updateSlotUI(index, picture) {
  const slotEl = index === 0 ? $('slot-original') : $('slot-edited');
  const thumb = slotEl.querySelector('.slot-thumb');
  const title = slotEl.querySelector('.slot-title');
  const hint = slotEl.querySelector('.slot-hint');
  if (!picture) {
    slotEl.classList.remove('filled');
    thumb.hidden = true;
    title.textContent = index === 0 ? 'Your original' : "The AI's version";
    hint.textContent = 'Choose a file, or drop or paste it here';
    return;
  }
  slotEl.classList.add('filled');
  thumb.hidden = false;
  const scale = Math.max(112 / picture.width, 112 / picture.height);
  const sw = 112 / scale;
  const sh = 112 / scale;
  thumb.getContext('2d').drawImage(picture.canvas, (picture.width - sw) / 2, (picture.height - sh) / 2, sw, sh, 0, 0, 112, 112);
  title.textContent = picture.name;
  hint.textContent = `${picture.width} × ${picture.height} · Replace`;
}

async function onFiles(files, slot) {
  if (!files.length) return;
  clearProblem();
  if (files.length >= 2) {
    const ordered = guessOrder(files.slice(0, 2));
    const tokens = [++slotTokens[0], ++slotTokens[1]];
    try {
      const opened = await Promise.all(ordered.map((file) => openFile(file)));
      if (tokens[0] !== slotTokens[0] || tokens[1] !== slotTokens[1]) return;
      mine = opened;
      updateSlotUI(0, opened[0]);
      updateSlotUI(1, opened[1]);
      isExample = false;
      analyse([...mine]);
    } catch (error) {
      showProblem(error.message ?? 'That file could not be opened.');
    }
    return;
  }
  let target;
  if (slot !== null && slot !== undefined) {
    target = slot;
  } else if (mine[0]) {
    target = 1;
  } else {
    target = 0;
  }
  const token = ++slotTokens[target];
  try {
    const opened = await openFile(files[0]);
    if (token !== slotTokens[target]) return;
    mine[target] = opened;
    updateSlotUI(target, opened);
    if (mine[0] && mine[1]) {
      isExample = false;
      analyse([...mine]);
    } else {
      if (document.body.dataset.mode === 'work') showIntro();
      announce(target === 0 ? "Original added. Now add the AI's version." : "AI's version added. Now add your original.");
    }
  } catch (error) {
    showProblem(error.message ?? 'That file could not be opened.');
  }
}

function onDrag(state) {
  if (state.active) {
    document.body.dataset.dragging = 'true';
  } else {
    delete document.body.dataset.dragging;
  }
  document.querySelectorAll('.slot.over').forEach((el) => el.classList.remove('over'));
  if (state.active && state.slot !== null && state.slot !== undefined) {
    const slotEl = state.slot === 0 ? $('slot-original') : $('slot-edited');
    slotEl.classList.add('over');
  }
}

function handleStroke(kind, from, to) {
  if (!info || !options.paint || brushMode === 'off') return;
  if (kind === 'end') {
    options.paint.end();
    updateBrushButtons();
    return;
  }
  const factor = info.factor || 1;
  const value = brushMode === 'keep' ? KEEP : RESTORE;
  const radius = (brushSize / 2) / factor;
  const convert = (point) => ({ x: (point.x + 0.5) / factor - 0.5, y: (point.y + 0.5) / factor - 0.5 });
  const a = convert(from);
  const b = convert(to);
  if (kind === 'start') options.paint.begin();
  options.paint.line(a.x, a.y, b.x, b.y, radius, value);
  requestRender();
}

function turnBrushOff() {
  brushMode = 'off';
  setRadio('brush', 'off');
  stage.setBrush(null);
}

function selectTab(name, focus = false) {
  const previous = panel.dataset.tab;
  panel.dataset.tab = name;
  [['changes', 'tab-changes'], ['tune', 'tab-tune'], ['brush', 'tab-brush']].forEach(([key, id]) => {
    const btn = $(id);
    const active = key === name;
    btn.setAttribute('aria-selected', String(active));
    btn.tabIndex = active ? 0 : -1;
    if (active && focus) btn.focus();
  });
  if (previous === 'brush' && name !== 'brush') turnBrushOff();
}

let worker;
try {
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
} catch {
  showProblem('The engine could not start. Open this page through a web server, in a current browser.');
  throw new Error('Worker unavailable');
}

const stage = createStage(
  { root: stageEl, canvas: canvasEl, range: dividerEl, handle: handleEl, leftLabel: labelLeft, rightLabel: labelRight },
  {
    onView: ({ percent: pct, isFit }) => {
      zoomFitBtn.textContent = isFit ? 'Fit' : `${pct}%`;
    },
    onStroke: handleStroke,
    onInteract: () => { interacted = true; },
  },
);

const engine = createEngine(worker, {
  onStage: (name) => {
    if (document.body.dataset.mode === 'intro' && isExample && !pendingWork) return;
    progressEl.hidden = false;
    progressBar.value = Math.min(7, Number(progressBar.value) + 1);
    progressText.textContent = stageWords(name);
  },
  onResult: (message) => {
    if (!info) return;
    putImage(message.image, display.result);
    if (message.driftViews) {
      const { width, height } = message.image;
      putImage({ width, height, data: message.driftViews.left }, display.driftLeft);
      putImage({ width, height, data: message.driftViews.right }, display.driftRight);
      hasDriftViews = true;
      driftStale = false;
    }
    $('exact').textContent = percent(message.stats.exactPercent);
    $('ai-exact').textContent = 'AI version: ' + percent(message.ai.exactPercent);
    updateRegions(message.regions ?? []);
    const isFirst = !firstResultDone;
    hasResult = true;
    refreshStage();
    if (isFirst) {
      updateLegends();
      if (pendingWork) {
        pendingWork = false;
        setModeWork();
      }
      firstResultDone = true;
      firstResultEver = true;
      progressEl.hidden = true;
      readoutEl.hidden = false;
      setControlsEnabled(true);
      const swapped = pictures[0].name !== EXAMPLE_NAME;
      if (isExample && !swapped && message.driftViews) fillPage(message);
      if (isExample && document.body.dataset.mode === 'intro') {
        sampleOriginal.hidden = true;
        sampleEdited.hidden = true;
        if (!interacted) {
          stage.setDivider(1);
          setTimeout(() => {
            if (document.body.dataset.mode === 'intro' && !interacted) stage.sweep(1, 0.5, 1400);
          }, 300);
        } else {
          stage.setDivider(0.5);
        }
      }
      if (document.body.dataset.mode !== 'intro') {
        const count = (message.regions ?? []).length;
        announce(`Done. ${percent(message.stats.exactPercent)} of pixels are exactly your original. ${count} change${count === 1 ? '' : 's'} found.`);
        panel.focus();
      }
    }
  },
  onError: (message) => {
    if (!firstResultEver) {
      showProblem('The engine could not start. Open this page through a web server, in a current browser.');
    } else {
      showProblem(message);
    }
  },
});

receiveFiles({
  slots: [
    { element: $('slot-original'), input: $('file-original') },
    { element: $('slot-edited'), input: $('file-edited') },
  ],
  onFiles,
  onDrag,
});

document.querySelectorAll('input[name="view"]').forEach((input) => {
  input.addEventListener('change', () => {
    view = input.value;
    updateLegends();
    updateSwitches();
    if (view === 'drift' && hasResult && (driftStale || !hasDriftViews)) {
      requestRender();
    } else {
      refreshStage();
    }
  });
});

document.querySelectorAll('input[name="left"]').forEach((input) => {
  input.addEventListener('change', () => {
    left = input.value;
    updateLegends();
    refreshStage();
  });
});

document.querySelectorAll('input[name="brush"]').forEach((input) => {
  input.addEventListener('change', () => {
    brushMode = input.value;
    if (brushMode === 'off') {
      stage.setBrush(null);
    } else {
      stage.setBrush({ radius: brushSize / 2, keep: brushMode === 'keep' });
    }
  });
});

$('zoom-out').addEventListener('click', () => stage.zoom(-1));
$('zoom-in').addEventListener('click', () => stage.zoom(1));
zoomFitBtn.addEventListener('click', () => stage.fit());

sensitivityInput.addEventListener('input', () => {
  options.sensitivity = Number(sensitivityInput.value);
  $('sensitivity-value').textContent = sensitivityInput.value;
  requestRender();
});

featherInput.addEventListener('input', () => {
  options.feather = Number(featherInput.value);
  $('feather-value').textContent = `${featherInput.value} px`;
  requestRender();
});

brushSizeInput.addEventListener('input', () => {
  brushSize = Number(brushSizeInput.value);
  $('brush-size-value').textContent = `${brushSize} px`;
  if (brushMode !== 'off') stage.setBrush({ radius: brushSize / 2, keep: brushMode === 'keep' });
});

undoBtn.addEventListener('click', () => {
  if (options.paint?.undo()) {
    updateBrushButtons();
    requestRender();
  }
});

clearBtn.addEventListener('click', () => {
  if (options.paint) {
    options.paint.clear();
    updateBrushButtons();
    requestRender();
  }
});

document.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
  if (document.body.dataset.mode !== 'work') return;
  const target = event.target;
  if (target.isContentEditable || target.tagName === 'TEXTAREA'
    || (target.tagName === 'INPUT' && ['text', 'search', 'email', 'url', 'password'].includes(target.type))) return;
  if (options.paint?.undo()) {
    event.preventDefault();
    updateBrushButtons();
    requestRender();
  }
});

[['changes', 'tab-changes'], ['tune', 'tab-tune'], ['brush', 'tab-brush']].forEach(([name, id]) => {
  $(id).addEventListener('click', () => selectTab(name));
});
document.querySelector('.tabs').addEventListener('keydown', (event) => {
  const names = ['changes', 'tune', 'brush'];
  const current = names.indexOf(panel.dataset.tab || 'changes');
  let next = null;
  if (event.key === 'ArrowRight') next = names[(current + 1) % names.length];
  else if (event.key === 'ArrowLeft') next = names[(current + names.length - 1) % names.length];
  else if (event.key === 'Home') next = names[0];
  else if (event.key === 'End') next = names[names.length - 1];
  if (next) {
    event.preventDefault();
    selectTab(next, true);
  }
});

$('try-example').addEventListener('click', () => {
  if (isExample && hasResult && info && !info.refusal) {
    enterWork();
  } else if (isExample && pictures[0]) {
    pendingWork = true;
  } else {
    pendingWork = true;
    loadExample();
  }
});

function showIntro() {
  pendingWork = false;
  interacted = false;
  document.body.dataset.mode = 'intro';
  panel.hidden = true;
  refusalEl.hidden = true;
  resultPanel.hidden = false;
  noticesEl.replaceChildren();
  view = 'drift';
  left = 'ai';
  setRadio('view', 'drift');
  setRadio('left', 'ai');
  turnBrushOff();
  updateLegends();
  updateSwitches();
  info = null;
  hasResult = false;
  firstResultDone = false;
  isExample = false;
  stage.fit();
  stage.setDivider(0.5);
  stage.setPictures(null);
  progressEl.hidden = true;
  loadExample();
}

function startOver() {
  clearProblem();
  mine = [null, null];
  updateSlotUI(0, null);
  updateSlotUI(1, null);
  showIntro();
  $('try-example').focus();
}

$('start-over').addEventListener('click', startOver);
$('refusal-restart').addEventListener('click', startOver);

function swapPictures() {
  if (!pictures[0] || !pictures[1]) return;
  if (!isExample) {
    [mine[0], mine[1]] = [mine[1], mine[0]];
    updateSlotUI(0, mine[0]);
    updateSlotUI(1, mine[1]);
  }
  analyse([pictures[1], pictures[0]]);
}

$('swap').addEventListener('click', swapPictures);
$('refusal-swap').addEventListener('click', swapPictures);

downloadBtn.addEventListener('click', async () => {
  if (downloadBtn.disabled) return;
  downloadBtn.disabled = true;
  downloadBtn.textContent = 'Saving';
  const token = analysisToken;
  try {
    const bytes = await engine.exportPng();
    const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = downloadName(pictures[0]?.name);
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    announce('Saved.');
  } catch (error) {
    if (token === analysisToken) showProblem(error.message ?? 'The download failed.');
  } finally {
    downloadBtn.textContent = 'Download PNG';
    downloadBtn.disabled = !hasResult;
  }
});

selectTab('changes');

/** The example is 1.6 MB, so it waits until the page has been painted. */
function loadExampleAfterPaint() {
  requestAnimationFrame(() => setTimeout(() => {
    if (!isExample && !(mine[0] && mine[1])) loadExample();
  }, 0));
}
if (document.readyState === 'complete') loadExampleAfterPaint();
else window.addEventListener('load', loadExampleAfterPaint);
