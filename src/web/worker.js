/**
 * Worker: runs the analysis and compositing off the main thread, then
 * posts back results, drift views and PNG exports. The `ai` drift numbers
 * are measured once, with the first mask, so they do not move with the sliders.
 */
import { analyze, composite, defaultFeather } from '../core/index.js';
import { stretchTo, measureDrift } from './measure.js';
import { driftViews } from './overlay.js';
import { encodePng } from './png-encode.js';

let job = 0;
let original = null;
let raw = null;
let analysis = null;
let lastResult = null;
let ai = null;

function plainAlignment(alignment) {
  if (!alignment) return null;
  return {
    transform: { ...alignment.transform },
    score: alignment.score,
    shift: { ...alignment.shift },
    scale: { ...alignment.scale },
    rotation: alignment.rotation,
  };
}

function handleLoad(message) {
  const currentJob = message.job;
  job = currentJob;
  original = null;
  raw = null;
  analysis = null;
  lastResult = null;
  ai = null;

  const start = performance.now();
  const result = analyze(message.original, message.edited, {
    onStage: (name) => self.postMessage({ type: 'stage', job: currentJob, name }),
  });
  const milliseconds = Math.round(performance.now() - start);

  original = message.original;
  analysis = result;
  if (!result.refusal) {
    raw = stretchTo(message.edited, original.width, original.height);
  }

  self.postMessage({
    type: 'loaded',
    job: currentJob,
    info: {
      width: result.width,
      height: result.height,
      gridWidth: result.diff?.width ?? 0,
      gridHeight: result.diff?.height ?? 0,
      factor: result.factor,
      defaultFeather: defaultFeather(result.width, result.height),
      refusal: result.refusal,
      warnings: result.warnings,
      alignment: plainAlignment(result.alignment),
      colorDrift: result.color?.drift ?? 0,
      milliseconds,
    },
  });
}

function handleRender(message) {
  if (message.job !== job) return;
  if (!analysis || analysis.refusal || !raw) {
    throw new Error(analysis?.refusal?.message ?? 'No analysis is available for this pair.');
  }

  const result = composite(analysis, message.options);
  lastResult = result.image;

  const measured = !ai || message.drift ? measureDrift(original, raw, result.mask) : null;
  if (!ai && measured) {
    ai = {
      exactPercent: measured.exactPercent,
      meanLevels: measured.meanLevels,
      visiblePercent: measured.visiblePercent,
    };
  }

  let views = null;
  const transfer = [];
  if (message.drift && measured) {
    views = driftViews(original, raw, result.image, measured.map, result.mask);
    transfer.push(views.left.buffer, views.right.buffer);
  }

  const image = {
    width: result.image.width,
    height: result.image.height,
    data: new Uint8ClampedArray(result.image.data),
  };
  transfer.push(image.data.buffer);

  self.postMessage(
    {
      type: 'result',
      job: message.job,
      image,
      regions: result.regions,
      stats: result.stats,
      ai,
      driftViews: views,
    },
    transfer,
  );
}

async function handleExport(message) {
  if (message.job !== job) return;
  if (!lastResult) throw new Error('Nothing to export yet.');
  const bytes = await encodePng(lastResult);
  self.postMessage({ type: 'exported', job: message.job, bytes }, [bytes.buffer]);
}

function handle(message) {
  try {
    switch (message.type) {
      case 'load':
        handleLoad(message);
        break;
      case 'render':
        handleRender(message);
        break;
      case 'export':
        return handleExport(message).catch((error) => {
          self.postMessage({ type: 'error', job: message.job, message: error.message });
        });
      default:
        break;
    }
  } catch (error) {
    self.postMessage({ type: 'error', job: message.job, message: error.message });
  }
}

let chain = Promise.resolve();
self.onmessage = (event) => {
  chain = chain.then(() => handle(event.data));
};