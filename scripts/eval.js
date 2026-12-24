import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze, composite } from '../src/core/index.js';
import { decodePng, encodePng } from '../src/png.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const folder = resolve(process.argv[2] ?? join(root, 'test/fixtures/real'));
const outDir = join(root, 'out');

const floor2 = (v) => (Math.floor(v * 100) / 100).toFixed(2);
const pct = (v) => (v == null ? '-' : (v * 100).toFixed(1));
const num = (v, d = 3) => (v == null ? '-' : v.toFixed(d));

function pairs() {
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((f) => f.endsWith('-original.png'))
    .map((f) => f.slice(0, -'-original.png'.length))
    .filter((name) => existsSync(join(folder, `${name}-edited.png`)))
    .sort((a, b) => a.localeCompare(b));
}

function writePng(name, image) {
  writeFileSync(join(outDir, name), encodePng(image));
}

function diffImage(diff) {
  const data = new Uint8ClampedArray(diff.width * diff.height * 4);
  for (let i = 0; i < diff.data.length; i++) {
    const v = Math.min(255, diff.data[i] * 6);
    data.set([v, v, v, 255], i * 4);
  }
  return { width: diff.width, height: diff.height, data };
}

function overlayImage(original, result, regions) {
  const { width, height } = original;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = original.data.subarray(i * 4, i * 4 + 4);
    const r = result.image.data.subarray(i * 4, i * 4 + 4);
    const grey = 0.35 * (0.299 * o[0] + 0.587 * o[1] + 0.114 * o[2]);
    const a = result.mask[i] / 255;
    data.set([grey * (1 - a) + r[0] * a, grey * (1 - a) + r[1] * a, grey * (1 - a) + r[2] * a, 255], i * 4);
  }
  for (const { bbox } of regions) {
    for (let y = bbox.y; y < bbox.y + bbox.height; y++) {
      for (let x = bbox.x; x < bbox.x + bbox.width; x++) {
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        if (x - bbox.x < 2 || bbox.x + bbox.width - 1 - x < 2 || y - bbox.y < 2 || bbox.y + bbox.height - 1 - y < 2) {
          data.set([255, 0, 255, 255], (y * width + x) * 4);
        }
      }
    }
  }
  return { width, height, data };
}

function run(name) {
  const original = decodePng(readFileSync(join(folder, `${name}-original.png`)));
  const edited = decodePng(readFileSync(join(folder, `${name}-edited.png`)));
  const start = performance.now();
  const analysis = analyze(original, edited);
  let result = null;
  if (!analysis.refusal) result = composite(analysis);
  const ms = Math.round(performance.now() - start);
  if (analysis.diff) writePng(`${name}-diff.png`, diffImage(analysis.diff));
  if (result) {
    writePng(`${name}-result.png`, result.image);
    writePng(`${name}-overlay.png`, overlayImage(original, result, result.regions));
  }
  const a = analysis.alignment ?? {};
  const c = analysis.color ?? {};
  const regions = result?.regions ?? analysis.regions ?? [];
  return {
    row: [name, a.score == null ? '-' : (a.score * 100).toFixed(1), num(a.shift?.x), num(a.shift?.y),
      num(a.scale?.x), num(a.scale?.y), c.drift == null ? '-' : c.drift.toFixed(1), pct(c.inliers),
      String(regions.length), result ? floor2(result.stats.maskPercent) : '-', result ? floor2(result.stats.exactPercent) : '-',
      String(ms), analysis.refusal?.code ?? 'ok'],
    regions,
  };
}

const names = pairs();
if (!names.length) {
  console.error(`No pairs found in ${folder} (expected <name>-original.png / <name>-edited.png)`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
const runs = names.map(run);
const header = ['pair', 'match %', 'shift x', 'shift y', 'scale x', 'scale y', 'drift', 'inliers %', 'regions', 'masked %', 'exact %', 'ms', 'status'];
const widths = header.map((h, i) => Math.max(h.length, ...runs.map((r) => r.row[i].length)));
const line = (cells) => console.log(cells.map((c, i) => c.padEnd(widths[i])).join('  '));
line(header);
for (const { row, regions } of runs) {
  line(row);
  for (const r of regions) {
    console.log(`${row[0]} region ${r.id}: bbox ${r.bbox.x},${r.bbox.y} ${r.bbox.width}x${r.bbox.height} area ${r.areaPercent.toFixed(2)}% mean ${r.meanChange.toFixed(1)}`);
  }
}