export const MAX_PIXELS = 50_000_000;

const SUPPORTED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

function isSupportedFile(file) {
  if (file.type) return SUPPORTED_TYPES.has(file.type.toLowerCase());
  return /\.(png|jpe?g|webp)$/i.test(file.name ?? '');
}

function megapixels(width, height) {
  return Math.round((width * height) / 1_000_000);
}

function makeCanvas(width, height, name) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error(`"${name}" is too large for this browser's memory.`);
  return { canvas, ctx };
}

function checkPixels(width, height, name) {
  if (width * height > MAX_PIXELS) {
    throw new Error(`"${name}" has ${megapixels(width, height)} megapixels. The limit is 50.`);
  }
}

function drawAndVerify(ctx, source, width, height, name) {
  ctx.drawImage(source, 0, 0);
  try {
    ctx.getImageData(0, 0, 1, 1);
  } catch {
    throw new Error(`"${name}" is too large for this browser's memory.`);
  }
}

export async function openFile(file) {
  const name = file.name ?? '';
  if (!isSupportedFile(file)) {
    throw new Error(`"${name}" is not a PNG, JPEG or WebP picture.`);
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`"${name}" could not be opened. The file may be damaged.`);
  }
  try {
    const { width, height } = bitmap;
    checkPixels(width, height, name);
    const { canvas, ctx } = makeCanvas(width, height, name);
    drawAndVerify(ctx, bitmap, width, height, name);
    return { name, width, height, canvas };
  } finally {
    bitmap.close?.();
  }
}

export async function openImage(img, name) {
  try {
    await img.decode();
  } catch {
    throw new Error(`"${name}" could not be opened. The file may be damaged.`);
  }
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  if (!width || !height) {
    throw new Error(`"${name}" could not be opened. The file may be damaged.`);
  }
  checkPixels(width, height, name);
  const { canvas, ctx } = makeCanvas(width, height, name);
  drawAndVerify(ctx, img, width, height, name);
  return { name, width, height, canvas };
}

export function readPixels(picture) {
  const ctx = picture.canvas.getContext('2d', { willReadFrequently: true });
  const imageData = ctx.getImageData(0, 0, picture.width, picture.height);
  return { width: picture.width, height: picture.height, data: imageData.data };
}

export function canvasIsExact() {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    const imageData = new ImageData(16, 16);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const i = (y * 16 + x) * 4;
        imageData.data[i] = (x * 17 + y * 31) & 255;
        imageData.data[i + 1] = (x * 43 + y * 13 + 7) & 255;
        imageData.data[i + 2] = (x * 29 + y * 53 + 3) & 255;
        imageData.data[i + 3] = 255;
      }
    }
    ctx.putImageData(imageData, 0, 0);
    const readBack = ctx.getImageData(0, 0, 16, 16).data;
    for (let i = 0; i < imageData.data.length; i++) {
      if (readBack[i] !== imageData.data[i]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function receiveFiles({ slots, onFiles, onDrag }) {
  let dragDepth = 0;
  let dragState = null;

  function setDrag(active, slot) {
    const next = { active, slot };
    if (dragState && dragState.active === next.active && dragState.slot === next.slot) return;
    dragState = next;
    onDrag?.(next);
  }

  function hasFiles(event) {
    return event.dataTransfer?.types?.includes('Files') ?? false;
  }

  function slotAt(event) {
    let target = null;
    if (typeof document.elementFromPoint === 'function' && Number.isFinite(event.clientX)) {
      target = document.elementFromPoint(event.clientX, event.clientY);
    }
    if (!target) target = event.target;
    if (!target) return null;
    for (let i = 0; i < slots.length; i++) {
      if (slots[i].element?.contains?.(target)) return i;
    }
    return null;
  }

  function endDrag() {
    dragDepth = 0;
    setDrag(false, null);
  }

  slots.forEach((slot, index) => {
    slot.input?.addEventListener('change', () => {
      const files = Array.from(slot.input.files ?? []).slice(0, 2);
      slot.input.value = '';
      if (files.length) onFiles(files, index);
    });
  });

  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth++;
    setDrag(true, slotAt(event));
  });

  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    setDrag(true, slotAt(event));
  });

  window.addEventListener('dragleave', (event) => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDrag(false, null);
  });

  window.addEventListener('dragend', () => {
    endDrag();
  });

  window.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    const slot = slotAt(event);
    const files = Array.from(event.dataTransfer.files ?? []).slice(0, 2);
    endDrag();
    if (files.length) onFiles(files, slot);
  });

  window.addEventListener('paste', (event) => {
    const files = Array.from(event.clipboardData?.files ?? [])
      .filter((file) => file.type.startsWith('image/'))
      .slice(0, 2);
    if (!files.length) return;
    event.preventDefault();
    onFiles(files, null);
  });
}