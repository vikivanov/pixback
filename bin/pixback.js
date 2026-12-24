#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { analyze, composite, defaultFeather } from '../src/core/index.js';
import { decodePng, encodePng } from '../src/png.js';

const USAGE = 'Usage: pixback original.png edited.png [-o out.png] [--mask mask.png] [--sensitivity 0-100] [--feather px] [--json]';

const HELP = `${USAGE}

  -o, --output file    the result: your original with only the edit pasted in
  --mask file          what was pasted, as a grey picture (white = the edit)
  --sensitivity 0-100  higher finds fainter changes (default: 50)
  --feather px         width of the soft edge (default: 0.6% of the longest side)
  --json               print a report as JSON
  -h, --help           show this help

Give at least one of -o and --mask. Input and output are 8-bit PNG.
Exit codes: 0 done, 1 bad input, 2 refused (the pictures don't line up, or the edit changed everything).`;

const round1 = (ms) => Math.round(ms * 10) / 10;
const floor2 = (value) => Math.floor(value * 100) / 100;

function parseNumber(value) {
  return value === '' ? NaN : Number(value);
}

function usageError(message) {
  console.error(`pixback: ${message}`);
  console.error(USAGE);
  return 1;
}

function samePath(a, b) {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

async function loadImage(file) {
  const buffer = await readFile(file);
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    throw new Error('it is a JPEG file; the command line reads PNG only (the web app reads JPEG and WebP)');
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    throw new Error('it is a WebP file; the command line reads PNG only (the web app reads JPEG and WebP)');
  }
  return decodePng(buffer);
}

function reportJson({ analysis, result, sensitivity, feather, output, mask, timings }) {
  const color = analysis.color
    ? { drift: analysis.color.drift, inliers: analysis.color.inliers, matrix: Array.from(analysis.color.matrix) }
    : null;
  return {
    ok: result !== null,
    refusal: analysis.refusal,
    warnings: analysis.warnings,
    alignment: analysis.alignment,
    color,
    regions: result ? result.regions : analysis.regions,
    stats: {
      changedPercent: analysis.stats.changedPercent,
      exactPercent: result ? result.stats.exactPercent : null,
      maskPercent: result ? result.stats.maskPercent : null,
    },
    sensitivity,
    feather,
    output: output ?? null,
    mask: mask ?? null,
    timings,
  };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        output: { type: 'string', short: 'o' },
        mask: { type: 'string' },
        sensitivity: { type: 'string' },
        feather: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: true,
    });
  } catch (error) {
    return usageError(error.message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (positionals.length !== 2) return usageError('exactly two input files are required: original.png and edited.png');
  if (!values.output && !values.mask) return usageError('nothing to write: give -o out.png, --mask mask.png or both');
  let sensitivity = 50;
  if (values.sensitivity !== undefined) {
    sensitivity = parseNumber(values.sensitivity);
    if (!Number.isFinite(sensitivity) || sensitivity < 0 || sensitivity > 100) {
      return usageError('sensitivity must be a number between 0 and 100');
    }
  }
  let feather = null;
  if (values.feather !== undefined) {
    feather = parseNumber(values.feather);
    if (!Number.isFinite(feather) || feather < 0) return usageError('feather must be a number of 0 or more');
  }
  const [originalPath, editedPath] = positionals;
  for (const [label, target] of [['output', values.output], ['mask', values.mask]]) {
    if (!target) continue;
    if (/\.(jpg|jpeg|webp)$/i.test(target)) {
      return usageError(`${label} is written as PNG; use a name that ends in .png`);
    }
    if (samePath(target, originalPath) || samePath(target, editedPath)) {
      return usageError(`${label} would overwrite an input file`);
    }
  }
  if (values.output && values.mask && samePath(values.output, values.mask)) return usageError('output and mask must be different files');

  let original;
  let edited;
  const decodeStart = performance.now();
  let file = originalPath;
  try {
    original = await loadImage(file);
    file = editedPath;
    edited = await loadImage(file);
  } catch (error) {
    const reason = { ENOENT: 'no such file', EISDIR: 'it is a folder' }[error.code] ?? error.message;
    console.error(`pixback: cannot read ${file}: ${reason}`);
    return 1;
  }
  const decodeMs = performance.now() - decodeStart;
  if (feather === null) feather = defaultFeather(original.width, original.height);

  const analysis = analyze(original, edited);
  const timings = {
    decode: round1(decodeMs),
    ...Object.fromEntries(Object.entries(analysis.timings).map(([k, v]) => [k, round1(v)])),
    composite: null,
    encode: null,
  };
  const { output, mask } = values;
  const printReport = (result) => {
    console.log(JSON.stringify(reportJson({ analysis, result, sensitivity, feather, output, mask, timings })));
  };
  if (analysis.refusal) {
    if (values.json) {
      printReport(null);
    } else {
      console.error(analysis.refusal.message);
    }
    return 2;
  }

  const compositeStart = performance.now();
  const result = composite(analysis, { sensitivity, feather });
  timings.composite = round1(performance.now() - compositeStart);

  const encodeStart = performance.now();
  const outBuffer = values.output ? encodePng(result.image, { colorChunks: original.colorChunks }) : null;
  const maskBuffer = values.mask
    ? encodePng(
        { width: result.image.width, height: result.image.height, data: result.mask },
        { grey: true },
      )
    : null;
  timings.encode = round1(performance.now() - encodeStart);
  try {
    if (outBuffer) await writeFile(values.output, outBuffer);
    if (maskBuffer) await writeFile(values.mask, maskBuffer);
  } catch (error) {
    console.error(`pixback: cannot write the result: ${error.message}`);
    return 1;
  }

  if (values.json) {
    printReport(result);
    return 0;
  }
  for (const warning of analysis.warnings) console.error(`Warning: ${warning.message}`);
  const { shift, scale, score } = analysis.alignment;
  const scalePercent = Math.round(((scale.x + scale.y) / 2) * 100);
  console.log(
    `Aligned: shift ${Math.round(shift.x)}, ${Math.round(shift.y)} px, scale ${scalePercent}%, match ${Math.round(score * 100)}%`,
  );
  const { regions } = result;
  console.log(`Changes kept: ${regions.length} ${regions.length === 1 ? 'region' : 'regions'}`);
  for (const region of regions) {
    console.log(`  ${region.areaPercent.toFixed(2)}% at (${region.bbox.x}, ${region.bbox.y}) ${region.bbox.width}x${region.bbox.height}`);
  }
  console.log(`${floor2(result.stats.exactPercent).toFixed(2)}% of pixels are exactly the original`);
  if (values.output) console.log(values.output);
  if (values.mask) console.log(values.mask);
  return 0;
}

process.exitCode = await main().catch((error) => {
  console.error(`pixback: ${error.message}`);
  return 1;
});
