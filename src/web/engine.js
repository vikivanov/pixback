/**
 * Client side of the worker: sends load/render/export jobs to the worker,
 * serialises renders, and reports stages, results and render errors.
 * `load` resolves with the analysis info (or rejects on a load error),
 * `render` is fire-and-forget and reports via `onResult`, and `exportPng`
 * resolves with the PNG bytes (or rejects on an export error).
 */
export function createEngine(worker, { onStage, onResult, onError } = {}) {
  let job = 0;
  let loadWaiter = null;
  let renderRunning = false;
  let pendingRender = null;
  let exportWaiter = null;
  let exportInFlight = null;
  let exportPromise = null;

  function errorMessage(event) {
    if (typeof event === 'string') return event;
    if (event instanceof Error) return event.message;
    if (event && typeof event.message === 'string') return event.message;
    if (event && typeof event.data === 'string') return event.data;
    return String(event);
  }

  function rejectExportWaiters(message) {
    if (exportWaiter) {
      const waiter = exportWaiter;
      exportWaiter = null;
      waiter.reject(new Error(message));
    }
    if (exportInFlight) {
      const waiter = exportInFlight;
      exportInFlight = null;
      waiter.reject(new Error(message));
    }
  }

  function sendRender(request) {
    renderRunning = true;
    worker.postMessage({
      type: 'render',
      job,
      options: request.options,
      drift: request.drift,
    });
  }

  function flushPendingRender() {
    if (renderRunning || !pendingRender) return;
    const request = pendingRender;
    pendingRender = null;
    sendRender(request);
  }

  function maybeSendExport() {
    if (renderRunning || pendingRender || !exportWaiter) return;
    const waiter = exportWaiter;
    exportWaiter = null;
    exportInFlight = { resolve: waiter.resolve, reject: waiter.reject, job };
    worker.postMessage({ type: 'export', job });
  }

  function afterRenderSettled() {
    renderRunning = false;
    if (pendingRender) {
      flushPendingRender();
    } else {
      maybeSendExport();
    }
  }

  function load(original, edited) {
    if (loadWaiter) {
      const waiter = loadWaiter;
      loadWaiter = null;
      waiter.resolve(null);
    }
    rejectExportWaiters('Load started.');
    pendingRender = null;
    renderRunning = false;

    job += 1;
    const currentJob = job;
    const promise = new Promise((resolve, reject) => {
      loadWaiter = { resolve, reject, job: currentJob };
    });
    worker.postMessage(
      { type: 'load', job: currentJob, original, edited },
      [original.data.buffer, edited.data.buffer],
    );
    return promise;
  }

  function render(options, drift) {
    const request = { options, drift };
    if (renderRunning) {
      pendingRender = request;
      return;
    }
    sendRender(request);
  }

  function exportPng() {
    if (exportPromise) return exportPromise;
    exportPromise = new Promise((resolve, reject) => {
      exportWaiter = {
        resolve: (bytes) => { exportPromise = null; resolve(bytes); },
        reject: (error) => { exportPromise = null; reject(error); },
      };
    });
    maybeSendExport();
    return exportPromise;
  }

  function handleMessage(event) {
    const message = event && 'data' in event ? event.data : event;
    if (!message || typeof message.type !== 'string') return;
    if (message.job !== job) return;

    switch (message.type) {
      case 'stage':
        onStage?.(message.name);
        break;
      case 'loaded':
        if (loadWaiter && loadWaiter.job === message.job) {
          const waiter = loadWaiter;
          loadWaiter = null;
          waiter.resolve(message.info);
        }
        break;
      case 'result': {
        const wasRunning = renderRunning;
        renderRunning = false;
        onResult?.(message);
        if (wasRunning) {
          if (pendingRender && !renderRunning) {
            flushPendingRender();
          } else if (renderRunning) {
            pendingRender = null;
          } else {
            maybeSendExport();
          }
        }
        break;
      }
      case 'exported':
        if (exportInFlight && exportInFlight.job === message.job) {
          const waiter = exportInFlight;
          exportInFlight = null;
          waiter.resolve(message.bytes);
        }
        break;
      case 'error': {
        const text = message.message ?? 'Worker error.';
        if (loadWaiter && loadWaiter.job === message.job) {
          const waiter = loadWaiter;
          loadWaiter = null;
          waiter.reject(new Error(text));
          break;
        }
        if (exportInFlight && exportInFlight.job === message.job) {
          const waiter = exportInFlight;
          exportInFlight = null;
          waiter.reject(new Error(text));
          break;
        }
        onError?.(text);
        if (renderRunning) afterRenderSettled();
        break;
      }
      default:
        break;
    }
  }

  function handleWorkerError(event) {
    const text = errorMessage(event);
    if (loadWaiter) {
      const waiter = loadWaiter;
      loadWaiter = null;
      waiter.reject(new Error(text));
    }
    rejectExportWaiters(text);
    renderRunning = false;
    pendingRender = null;
    onError?.(text);
  }

  worker.onmessage = handleMessage;
  worker.onerror = handleWorkerError;
  worker.onmessageerror = handleWorkerError;

  return {
    load,
    render,
    exportPng,
    get busy() {
      return renderRunning || pendingRender !== null;
    },
  };
}