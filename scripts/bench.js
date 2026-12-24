import { analyze, composite } from '../src/core/index.js';
import { makePhoto, drawEdit, defaultShapes, distort } from '../test/helpers/synthetic.js';
import { encodePng, decodePng } from '../src/png.js';

// `node scripts/bench.js 1792` times only that width.
const SIZES = [[1792, 2400, 2000], [4000, 3000, 6000]].filter(([width]) => !process.argv[2] || width === Number(process.argv[2]));
const DISTORT = { shiftX: 17.3, shiftY: -9.6, scale: 1.012, gain: 1.06, offset: -5, noise: 3, blockiness: 3 };
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const timed = (fn) => { const s = performance.now(); const r = fn(); return { r, ms: performance.now() - s }; };

for (const [width, height, target] of SIZES) {
  console.log(`${width}x${height} (target ${target} ms)`);
  const original = makePhoto(width, height, 1);
  const edited = distort(drawEdit(original, defaultShapes(width, height)).image, DISTORT);
  analyze(original, edited); // warm-up
  const runs = Array.from({ length: 3 }, () => timed(() => analyze(original, edited)));
  runs.sort((a, b) => a.ms - b.ms);
  const { r: analysis, ms: total } = runs[1];
  const sum = Object.values(analysis.timings).reduce((a, b) => a + b, 0);
  for (const [name, ms] of Object.entries(analysis.timings)) {
    console.log(`  ${name}: ${ms.toFixed(1)} ms (${(100 * ms / total).toFixed(1)}%)`);
  }
  const other = Math.max(0, total - sum);
  console.log(`  other: ${other.toFixed(1)} ms (${(100 * other / total).toFixed(1)}%)`);
  console.log(`  total: ${total.toFixed(1)} ms ${total <= target ? 'PASS' : 'OVER'}`);

  const bench = (label, make) => {
    const m = median(Array.from({ length: 5 }, (_, i) => timed(() => composite(analysis, make(i))).ms));
    console.log(`  composite ${label}: ${m.toFixed(1)} ms${width === 1792 ? ` ${m <= 150 ? 'PASS' : 'OVER'} (target 150 ms)` : ''}`);
  };
  const { width: gw, height: gh } = analysis.diff;
  const paint = (i) => {
    const p = new Uint8Array(gw * gh);
    const x0 = Math.floor(gw / 2) - 30, y0 = Math.floor(gh / 2) - 30;
    for (let y = y0; y < y0 + 60; y++) for (let x = x0; x < x0 + 60; x++) p[y * gw + x] = 1 + (i % 2);
    return p;
  };
  bench('feather', (i) => ({ feather: i % 2 ? 25 : 5 }));
  bench('region toggle', (i) => ({ disabledRegions: i % 2 ? [analysis.regions[0]?.id ?? 0] : [] }));
  bench('paint', (i) => ({ paint: paint(i) }));
  bench('sensitivity', (i) => ({ sensitivity: i % 2 ? 55 : 45 }));

  const enc = timed(() => encodePng(original));
  console.log(`  png encode: ${enc.ms.toFixed(1)} ms`);
  console.log(`  png decode: ${timed(() => decodePng(enc.r)).ms.toFixed(1)} ms`);
}