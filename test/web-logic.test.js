import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  percent,
  areaPercent,
  alignmentSentence,
  colourSentence,
  regionNames,
  summaryTitle,
  guessOrder,
  downloadName,
} from '../src/web/words.js';
import { fitView, zoomAt, clampView, nextStep, toImage } from '../src/web/viewport.js';
import { createPaint, KEEP, RESTORE } from '../src/web/paint.js';
import { driftViews } from '../src/web/overlay.js';
import { encodePng } from '../src/web/png-encode.js';
import { decodePng } from '../src/png.js';
import { createEngine } from '../src/web/engine.js';

const img = (width, height, fill) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(fill(i), i * 4);
  return { width, height, data };
};

test('percent: never rounds to 100 or 0, formats two decimals', () => {
  assert.equal(percent(99.996), '99.99%');
  assert.equal(percent(0.001), 'under 0.01%');
  assert.equal(percent(91.208), '91.21%');
  assert.equal(percent(100), '100%');
  assert.equal(percent(0), '0%');
});

test('areaPercent: zero, under 0.1, and one decimal', () => {
  assert.equal(areaPercent(0), '0%');
  assert.equal(areaPercent(0.05), 'under 0.1%');
  assert.equal(areaPercent(12.34), '12.3%');
});

test('alignmentSentence: identity is already lined up', () => {
  const size = { width: 512, height: 512 };
  assert.equal(
    alignmentSentence({ transform: { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0 } }, size, size),
    'Already lined up.',
  );
});

test('alignmentSentence: pure resize says resized and lined up', () => {
  assert.equal(
    alignmentSentence(
      { transform: { a: 0.5, b: 0, c: -0.25, d: 0, e: 0.5, f: -0.25 } },
      { width: 1024, height: 1024 },
      { width: 512, height: 512 },
    ),
    'Edit resized from 512 × 512 to 1024 × 1024. Already lined up.',
  );
});

test('alignmentSentence: shift right and up', () => {
  const size = { width: 512, height: 512 };
  assert.equal(
    alignmentSentence({ transform: { a: 1, b: 0, c: 12, d: 0, e: 1, f: -3 } }, size, size),
    'The AI moved the picture 12 px right and 3 px up. Moved back.',
  );
});

test('colourSentence: below threshold and drifted', () => {
  assert.equal(colourSentence(0.2), 'Colours already match.');
  assert.equal(colourSentence(5.34), 'Colour drift of 5.3 levels (of 255) removed.');
});

const regionAt = (x, y, areaPercent = 1) => ({ bbox: { x: x - 10, y: y - 10, width: 20, height: 20 }, areaPercent });

test('regionNames: each cell of the 3x3 grid has its own name, a large region is most of the picture', () => {
  const cells = [100, 300, 500].flatMap((y) => [50, 150, 250].map((x) => regionAt(x, y)));
  assert.deepEqual(regionNames(cells, 300, 600), [
    'Top left', 'Top centre', 'Top right',
    'Middle left', 'Centre', 'Middle right',
    'Lower left', 'Lower centre', 'Lower right',
  ]);
  assert.deepEqual(
    regionNames([{ bbox: { x: 0, y: 0, width: 200, height: 200 }, areaPercent: 40 }], 300, 300),
    ['Most of the picture'],
  );
  assert.deepEqual(regionNames([], 300, 300), []);
});

test('regionNames: regions in the same cell are told apart by size, in any order', () => {
  const names = (...areas) => regionNames(areas.map((area) => regionAt(150, 50, area)), 300, 300);
  assert.deepEqual(names(1, 15), ['Top centre, small', 'Top centre, large']);
  assert.deepEqual(names(3, 1, 2), ['Top centre, large', 'Top centre, small', 'Top centre, medium']);
  assert.equal(new Set(names(1, 1, 1, 1, 1)).size, 5);
  assert.deepEqual(
    regionNames([regionAt(150, 50, 2), regionAt(50, 250), regionAt(150, 50, 1)], 300, 300),
    ['Top centre, large', 'Lower left', 'Top centre, small'],
  );
});

test('summaryTitle: says when there are notes to read', () => {
  assert.equal(summaryTitle(0), 'Alignment and colour');
  assert.equal(summaryTitle(1), 'Alignment, colour and 1 note');
  assert.equal(summaryTitle(2), 'Alignment, colour and 2 notes');
});

test('guessOrder: AI name swaps, plain names keep, original name wins, mountain is not AI', () => {
  const byName = (names) => names.map((name) => ({ name }));
  assert.deepEqual(
    guessOrder(byName(['ChatGPT Image.png', 'IMG_1.jpg'])).map((f) => f.name),
    ['IMG_1.jpg', 'ChatGPT Image.png'],
  );
  assert.deepEqual(guessOrder(byName(['a.png', 'b.png'])).map((f) => f.name), ['a.png', 'b.png']);
  assert.deepEqual(
    guessOrder(byName(['x_edited.png', 'x_original.png'])).map((f) => f.name),
    ['x_original.png', 'x_edited.png'],
  );
  assert.deepEqual(
    guessOrder(byName(['mountain.jpg', 'IMG_2.jpg'])).map((f) => f.name),
    ['mountain.jpg', 'IMG_2.jpg'],
  );
});

test('downloadName: keeps base, falls back when empty', () => {
  assert.equal(downloadName('фото.jpg'), 'фото-pixback.png');
  assert.equal(downloadName(''), 'pixback.png');
});

test('fitView: centres and caps scale at 4', () => {
  assert.deepEqual(fitView({ width: 100, height: 100 }, { width: 10, height: 10 }), { scale: 4, x: 30, y: 30 });
  assert.deepEqual(fitView({ width: 200, height: 100 }, { width: 100, height: 100 }), { scale: 1, x: 50, y: 0 });
});

test('zoomAt: keeps the image point under the cursor', () => {
  const view = { scale: 1, x: 0, y: 0 };
  const next = zoomAt(view, { width: 100, height: 100 }, { width: 100, height: 100 }, 2, { x: 50, y: 50 });
  assert.deepEqual(next, { scale: 2, x: -50, y: -50 });
  assert.deepEqual(toImage(next, { x: 50, y: 50 }), { x: 50, y: 50 });
});

test('clampView: never leaves a gap', () => {
  const stage = { width: 100, height: 100 };
  const image = { width: 100, height: 100 };
  assert.deepEqual(clampView({ scale: 2, x: 10, y: 10 }, stage, image), { scale: 2, x: 0, y: 0 });
  assert.deepEqual(clampView({ scale: 2, x: -150, y: -150 }, stage, image), { scale: 2, x: -100, y: -100 });
});

test('nextStep: up and down from fit 0.3', () => {
  assert.equal(nextStep(0.3, 0.3, 1), 0.5);
  assert.equal(nextStep(0.5, 0.3, -1), 0.3);
  assert.equal(nextStep(0.3, 0.3, -1), 0.3);
  assert.equal(nextStep(0.5, 0.3, 1), 1);
});

test('paint: dot and line set the right cells', () => {
  const paint = createPaint(3, 3);
  paint.begin();
  paint.line(1, 1, 1, 1, 0, KEEP);
  paint.end();
  assert.equal(paint.mask[1 * 3 + 1], KEEP);
  assert.equal(paint.mask[0], 0);

  const line = createPaint(3, 1);
  line.begin();
  line.line(0, 0, 2, 0, 0, RESTORE);
  line.end();
  assert.deepEqual([...line.mask], [RESTORE, RESTORE, RESTORE]);
});

test('paint: off-grid strokes are safe and add no undo', () => {
  const paint = createPaint(3, 3);
  paint.begin();
  paint.line(-10, -10, -5, -5, 1, KEEP);
  paint.end();
  assert.equal(paint.isEmpty, true);
  assert.equal(paint.canUndo, false);
});

test('paint: undo restores exact bytes over two overlapping strokes', () => {
  const paint = createPaint(3, 1);
  paint.begin();
  paint.line(0, 0, 2, 0, 0, KEEP);
  paint.end();
  paint.begin();
  paint.line(1, 0, 1, 0, 0, RESTORE);
  paint.end();
  assert.deepEqual([...paint.mask], [KEEP, RESTORE, KEEP]);
  assert.equal(paint.undo(), true);
  assert.deepEqual([...paint.mask], [KEEP, KEEP, KEEP]);
  assert.equal(paint.undo(), true);
  assert.deepEqual([...paint.mask], [0, 0, 0]);
});

test('paint: clear is undoable', () => {
  const paint = createPaint(2, 1);
  paint.begin();
  paint.line(0, 0, 1, 0, 0, KEEP);
  paint.end();
  paint.clear();
  assert.equal(paint.isEmpty, true);
  assert.equal(paint.undo(), true);
  assert.deepEqual([...paint.mask], [KEEP, KEEP]);
});

test('paint: a stroke that changes nothing adds no undo step', () => {
  const paint = createPaint(1, 1);
  paint.begin();
  paint.line(0, 0, 0, 0, 0, KEEP);
  paint.end();
  paint.begin();
  paint.line(0, 0, 0, 0, 0, KEEP);
  paint.end();
  assert.equal(paint.undo(), true);
  assert.equal(paint.isEmpty, true);
  assert.equal(paint.canUndo, false);
});

test('driftViews: unchanged is grey both sides, drift glows only left, kept shows raw left and result right', () => {
  const original = img(3, 1, () => [100, 100, 100, 255]);
  const raw = img(3, 1, (i) => (i === 2 ? [10, 20, 30, 255] : [100, 100, 100, 255]));
  const result = img(3, 1, (i) => (i === 2 ? [200, 100, 50, 255] : [100, 100, 100, 255]));
  const { left, right } = driftViews(original, raw, result, Uint8Array.of(0, 36, 0), Uint8Array.of(0, 0, 255));
  assert.deepEqual([...left.slice(0, 4)], [...right.slice(0, 4)]);
  assert.deepEqual([...right.slice(4, 8)], [86, 86, 86, 255]);
  assert.notDeepEqual([...left.slice(4, 8)], [...right.slice(4, 8)]);
  assert.deepEqual([...left.slice(8, 12)], [10, 20, 30, 255]);
  assert.deepEqual([...right.slice(8, 12)], [200, 100, 50, 255]);
});

function randomImage(width, height, withAlpha) {
  let seed = 123456789;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % 256;
  };
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = next();
    data[i * 4 + 1] = next();
    data[i * 4 + 2] = next();
    data[i * 4 + 3] = withAlpha ? next() : 255;
  }
  return { width, height, data };
}

test('encodePng: opaque round trip is byte-identical', async () => {
  const image = randomImage(300, 200, false);
  const decoded = decodePng(await encodePng(image));
  assert.equal(decoded.width, 300);
  assert.equal(decoded.height, 200);
  assert.deepEqual(decoded.data, image.data);
});

test('encodePng: alpha round trip is byte-identical', async () => {
  const image = randomImage(300, 200, true);
  const decoded = decodePng(await encodePng(image));
  assert.deepEqual(decoded.data, image.data);
});

test('encodePng: Uint8Array with PNG signature, 1x1 round trip', async () => {
  const bytes = await encodePng({ width: 1, height: 1, data: new Uint8ClampedArray([1, 2, 3, 255]) });
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual([...bytes.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const decoded = decodePng(bytes);
  assert.equal(decoded.width, 1);
  assert.equal(decoded.height, 1);
  assert.deepEqual([...decoded.data], [1, 2, 3, 255]);
});

function fakeEngine(handlers = {}) {
  const sent = [];
  const worker = { postMessage(m) { sent.push(m); }, onmessage: null, onerror: null, onmessageerror: null };
  const engine = createEngine(worker, handlers);
  const deliver = (data) => worker.onmessage({ data });
  return { sent, worker, engine, deliver };
}

const loadArgs = () => [
  { data: new Uint8ClampedArray(4) },
  { data: new Uint8ClampedArray(4) },
];

test('engine: three renders while one runs send only first and last', () => {
  const { sent, engine, deliver } = fakeEngine();
  engine.render({ n: 1 });
  engine.render({ n: 2 });
  engine.render({ n: 3 });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { n: 1 });
  deliver({ type: 'result', job: 0 });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].options, { n: 3 });
});

test('engine: old job result is ignored', () => {
  let results = 0;
  const { engine, deliver } = fakeEngine({ onResult: () => results++ });
  engine.load(...loadArgs());
  engine.load(...loadArgs());
  deliver({ type: 'result', job: 1 });
  assert.equal(results, 0);
  deliver({ type: 'result', job: 2 });
  assert.equal(results, 1);
});

test('engine: older load resolves null when a new one starts', async () => {
  const { engine } = fakeEngine();
  const first = engine.load(...loadArgs());
  engine.load(...loadArgs());
  assert.equal(await first, null);
});

test('engine: exportPng waits for running render and returns same promise', async () => {
  const { sent, engine, deliver } = fakeEngine();
  engine.render({});
  const first = engine.exportPng();
  const second = engine.exportPng();
  assert.equal(first, second);
  assert.equal(sent.filter((m) => m.type === 'export').length, 0);
  deliver({ type: 'result', job: 0 });
  assert.equal(sent.filter((m) => m.type === 'export').length, 1);
  const bytes = new Uint8Array([1, 2, 3]);
  deliver({ type: 'exported', job: 0, bytes });
  assert.equal(await first, bytes);
});

test('engine: render error calls onError and queue goes on', () => {
  const errors = [];
  const { sent, engine, deliver } = fakeEngine({ onError: (text) => errors.push(text) });
  engine.render({ n: 1 });
  deliver({ type: 'error', job: 0, message: 'boom' });
  assert.deepEqual(errors, ['boom']);
  engine.render({ n: 2 });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].options, { n: 2 });
});
