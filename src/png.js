/**
 * Minimal PNG codec for Node 22.2 or newer, using only `node:zlib`.
 * Supports 8-bit, non-interlaced images.
 */

import { inflateSync, deflateSync, crc32 } from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_PIXELS = 200_000_000;
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
/** They say what the pixel values mean. Without them a wide-gamut photo looks different, though its pixels are the same. */
const COLOR_CHUNKS = new Set(['cICP', 'iCCP', 'sRGB', 'gAMA', 'cHRM']);

/**
 * @param {Buffer | Uint8Array} buffer
 * @returns {{ width: number, height: number, data: Uint8ClampedArray, colorChunks: Array<{ type: string, data: Buffer }> }}
 */
export function decodePng(buffer) {
  const buf = Buffer.isBuffer(buffer)
    ? buffer
    : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('Not a PNG file');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const colorChunks = [];
  const idatChunks = [];
  let first = true;
  let seenIend = false;

  let offset = 8;
  while (offset < buf.length) {
    if (offset + 8 > buf.length) throw new Error('PNG file is truncated');
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (offset + 8 + length + 4 > buf.length) throw new Error('PNG file is truncated');

    const storedCrc = buf.readUInt32BE(offset + 8 + length);
    const actualCrc = crc32(buf.subarray(offset + 4, offset + 8 + length)) >>> 0;
    if (actualCrc !== storedCrc) throw new Error(`PNG chunk ${type} is corrupt`);

    const dataStart = offset + 8;
    if (first && type !== 'IHDR') throw new Error('First PNG chunk must be IHDR');
    first = false;

    if (type === 'IHDR') {
      if (length !== 13) throw new Error('PNG chunk IHDR is corrupt');
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
      if (width === 0 || height === 0) throw new Error('PNG dimensions must be greater than zero');
      if (width * height > MAX_PIXELS) throw new Error('PNG image is too large');
      if (bitDepth !== 8) {
        throw new Error(bitDepth === 16
          ? '16-bit PNG files are not supported; save as 8-bit'
          : `${bitDepth}-bit PNG files are not supported; save as 8-bit`);
      }
      if (!(colorType in CHANNELS)) throw new Error(`Unsupported PNG colour type ${colorType}`);
      if (interlace === 1) throw new Error('Interlaced PNG files are not supported');
      if (interlace !== 0) throw new Error(`Unsupported PNG interlace method ${interlace}`);
      if (buf[dataStart + 10] !== 0) throw new Error('Unsupported PNG compression method');
      if (buf[dataStart + 11] !== 0) throw new Error('Unsupported PNG filter method');
    } else if (type === 'PLTE') {
      palette = buf.subarray(dataStart, dataStart + length);
    } else if (type === 'tRNS') {
      trns = buf.subarray(dataStart, dataStart + length);
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataStart + length));
    } else if (COLOR_CHUNKS.has(type) && idatChunks.length === 0) {
      colorChunks.push({ type, data: Buffer.from(buf.subarray(dataStart, dataStart + length)) });
    } else if (type === 'IEND') {
      seenIend = true;
      break;
    }
    // Unknown chunks are ignored; ancillary ones may be skipped safely.

    offset += 8 + length + 4;
  }

  if (!seenIend) throw new Error('PNG file is truncated');
  if (colorType === 3 && palette === null) throw new Error('PNG file is missing PLTE chunk');
  if (idatChunks.length === 0) throw new Error('PNG file is truncated');

  const channels = CHANNELS[colorType];
  const rowBytes = width * channels;
  const expected = height * (1 + rowBytes);

  let idatLength = 0;
  for (const chunk of idatChunks) idatLength += chunk.length;
  const idat = Buffer.concat(idatChunks, idatLength);

  let raw;
  try {
    raw = inflateSync(idat, { maxOutputLength: expected + 1 });
  } catch {
    throw new Error('PNG image data is corrupt');
  }
  if (raw.length < expected) throw new Error('PNG file is truncated');

  // Unfilter in place, one specialised loop per filter type.
  const stride = 1 + rowBytes;
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    let filter = raw[row];
    if (y === 0) { if (filter === 2) filter = 0; else if (filter === 4) filter = 1; }
    if (filter === 0) {
      continue;
    } else if (filter === 1) {
      for (let i = channels; i < rowBytes; i++) {
        raw[row + 1 + i] = (raw[row + 1 + i] + raw[row + 1 + i - channels]) & 255;
      }
    } else if (filter === 2) {
      for (let i = 0; i < rowBytes; i++) {
        raw[row + 1 + i] = (raw[row + 1 + i] + raw[row - stride + 1 + i]) & 255;
      }
    } else if (filter === 3) {
      if (y === 0) {
        for (let i = 0; i < rowBytes; i++) {
          const left = i >= channels ? raw[row + 1 + i - channels] : 0;
          raw[row + 1 + i] = (raw[row + 1 + i] + ((left) >> 1)) & 255;
        }
      } else {
        for (let i = 0; i < rowBytes; i++) {
          const left = i >= channels ? raw[row + 1 + i - channels] : 0;
          const up = raw[row - stride + 1 + i];
          raw[row + 1 + i] = (raw[row + 1 + i] + ((left + up) >> 1)) & 255;
        }
      }
    } else if (filter === 4) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= channels ? raw[row + 1 + i - channels] : 0;
        const up = raw[row - stride + 1 + i];
        const upLeft = i >= channels ? raw[row - stride + 1 + i - channels] : 0;
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        raw[row + 1 + i] = (raw[row + 1 + i] + pred) & 255;
      }
    } else {
      throw new Error(`Unknown PNG filter type ${filter}`);
    }
  }

  const data = new Uint8ClampedArray(width * height * 4);

  if (colorType === 6) {
    for (let y = 0; y < height; y++) {
      const src = y * stride + 1;
      const dst = y * width * 4;
      for (let x = 0; x < width; x++) {
        const s = src + x * 4;
        const d = dst + x * 4;
        data[d] = raw[s];
        data[d + 1] = raw[s + 1];
        data[d + 2] = raw[s + 2];
        data[d + 3] = raw[s + 3];
      }
    }
  } else if (colorType === 0) {
    const transparent = trns && trns.length >= 2 ? trns[1] : -1;
    for (let y = 0; y < height; y++) {
      const src = y * stride + 1;
      const dst = y * width * 4;
      for (let x = 0; x < width; x++) {
        const v = raw[src + x];
        const d = dst + x * 4;
        data[d] = v;
        data[d + 1] = v;
        data[d + 2] = v;
        data[d + 3] = v === transparent ? 0 : 255;
      }
    }
  } else if (colorType === 2) {
    const tr = trns && trns.length >= 6 ? trns[1] : -1;
    const tg = trns && trns.length >= 6 ? trns[3] : -1;
    const tb = trns && trns.length >= 6 ? trns[5] : -1;
    for (let y = 0; y < height; y++) {
      const src = y * stride + 1;
      const dst = y * width * 4;
      for (let x = 0; x < width; x++) {
        const s = src + x * 3;
        const d = dst + x * 4;
        data[d] = raw[s];
        data[d + 1] = raw[s + 1];
        data[d + 2] = raw[s + 2];
        data[d + 3] = trns && raw[s] === tr && raw[s + 1] === tg && raw[s + 2] === tb ? 0 : 255;
      }
    }
  } else if (colorType === 3) {
    const paletteCount = palette.length / 3;
    for (let y = 0; y < height; y++) {
      const src = y * stride + 1;
      const dst = y * width * 4;
      for (let x = 0; x < width; x++) {
        const index = raw[src + x];
        if (index >= paletteCount) throw new Error('PNG palette index out of range');
        const d = dst + x * 4;
        data[d] = palette[index * 3];
        data[d + 1] = palette[index * 3 + 1];
        data[d + 2] = palette[index * 3 + 2];
        data[d + 3] = trns && index < trns.length ? trns[index] : 255;
      }
    }
  } else if (colorType === 4) {
    for (let y = 0; y < height; y++) {
      const src = y * stride + 1;
      const dst = y * width * 4;
      for (let x = 0; x < width; x++) {
        const s = src + x * 2;
        const d = dst + x * 4;
        const v = raw[s];
        data[d] = v;
        data[d + 1] = v;
        data[d + 2] = v;
        data[d + 3] = raw[s + 1];
      }
    }
  }

  // encodePng writes RGB, where a grey picture's ICC profile would be invalid.
  return { width, height, data, colorChunks: colorType === 0 || colorType === 4 ? [] : colorChunks };
}

/**
 * @param {{ width: number, height: number, data: Uint8Array | Uint8ClampedArray }} image
 * @param {{ grey?: boolean, colorChunks?: Array<{ type: string, data: Buffer | Uint8Array }> }} [options]
 * @returns {Buffer}
 */
export function encodePng(image, options = {}) {
  const { width, height, data } = image;
  const grey = options.grey === true;
  const colorChunks = options.colorChunks ?? [];
  const channels = grey ? 1 : 4;
  if (data.length !== width * height * channels) {
    throw new TypeError(`Expected ${width * height * channels} bytes of image data, got ${data.length}`);
  }

  const rowBytes = width * channels;
  const stride = 1 + rowBytes;
  const raw = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = y === 0 ? 1 : 2; // Sub for the first row, Up for the rest.
    const srcRow = y * rowBytes;
    if (y === 0) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= channels ? data[srcRow + i - channels] : 0;
        raw[row + 1 + i] = (data[srcRow + i] - left) & 255;
      }
    } else {
      const prevRow = srcRow - rowBytes;
      for (let i = 0; i < rowBytes; i++) {
        raw[row + 1 + i] = (data[srcRow + i] - data[prevRow + i]) & 255;
      }
    }
  }

  const compressed = deflateSync(raw, { level: 3 });

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = grey ? 0 : 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    ...colorChunks.map((part) => chunk(part.type, part.data)),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(type, data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([header, data, crc]);
}