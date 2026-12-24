/**
 * PNG encoding from RGBA bytes, without the canvas: canvas reads can be premultiplied or noised,
 * which would break "exactly the original". Runs in the worker and in Node 22+.
 *
 * @typedef {{width: number, height: number, data: Uint8ClampedArray}} RgbaImage
 */

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Chunk buffer size fed to CompressionStream; large enough to keep overhead low, small enough to bound memory. */
const CHUNK_SIZE = 1 << 20;

/** CRC-32 table (reflected polynomial 0xEDB88320), built once. */
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

/** Build one PNG chunk: length, type, data, CRC-32 over type + data. */
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) crc = CRC_TABLE[(crc ^ out[i]) & 0xff] ^ (crc >>> 8);
  view.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0);
  return out;
}

/**
 * Encode an RGBA image as a PNG.
 * @param {RgbaImage} image
 * @returns {Promise<Uint8Array>} the PNG bytes
 */
export async function encodePng({ width, height, data }) {
  let opaque = true;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      opaque = false;
      break;
    }
  }
  const bpp = opaque ? 3 : 4;
  const rowBytes = width * bpp;

  const stream = new CompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const parts = [];
  // Read concurrently with writing so back pressure cannot deadlock.
  const reading = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
  })();

  const pending = new Uint8Array(CHUNK_SIZE);
  let fill = 0;
  async function flushPending() {
    if (fill === 0) return;
    await writer.write(pending.slice(0, fill));
    fill = 0;
  }

  const curRow = new Uint8Array(rowBytes);
  const prevRow = new Uint8Array(rowBytes);
  const subBuf = new Uint8Array(rowBytes);
  const upBuf = new Uint8Array(rowBytes);
  const paethBuf = new Uint8Array(rowBytes);

  try {
    for (let y = 0; y < height; y++) {
      if (bpp === 4) {
        curRow.set(data.subarray(y * width * 4, (y + 1) * width * 4));
      } else {
        const offset = y * width * 4;
        for (let x = 0, p = offset, q = 0; x < width; x++, p += 4, q += 3) {
          curRow[q] = data[p];
          curRow[q + 1] = data[p + 1];
          curRow[q + 2] = data[p + 2];
        }
      }

      // Score each filter by the sum of absolute signed residuals, filtering into its buffer as we go.
      let subScore = 0;
      for (let i = 0; i < rowBytes; i++) {
        const v = i < bpp ? curRow[i] : (curRow[i] - curRow[i - bpp]) & 0xff;
        subBuf[i] = v;
        subScore += v < 128 ? v : 256 - v;
      }
      let upScore = 0;
      for (let i = 0; i < rowBytes; i++) {
        const v = (curRow[i] - prevRow[i]) & 0xff;
        upBuf[i] = v;
        upScore += v < 128 ? v : 256 - v;
      }
      let paethScore = 0;
      for (let i = 0; i < rowBytes; i++) {
        const left = i < bpp ? 0 : curRow[i - bpp];
        const up = prevRow[i];
        const upLeft = i < bpp ? 0 : prevRow[i - bpp];
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        const v = (curRow[i] - predictor) & 0xff;
        paethBuf[i] = v;
        paethScore += v < 128 ? v : 256 - v;
      }

      let filter;
      let best;
      if (subScore <= upScore && subScore <= paethScore) {
        filter = 1;
        best = subBuf;
      } else if (upScore <= paethScore) {
        filter = 2;
        best = upBuf;
      } else {
        filter = 4;
        best = paethBuf;
      }

      if (fill + 1 + rowBytes > pending.length) await flushPending();
      if (1 + rowBytes > pending.length) {
        const direct = new Uint8Array(1 + rowBytes);
        direct[0] = filter;
        direct.set(best, 1);
        await writer.write(direct);
      } else {
        pending[fill++] = filter;
        pending.set(best, fill);
        fill += rowBytes;
      }
      prevRow.set(curRow);
    }
    await flushPending();
    await writer.close();
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  await reading;

  let compressedLength = 0;
  for (const part of parts) compressedLength += part.length;
  const compressed = new Uint8Array(compressedLength);
  let offset = 0;
  for (const part of parts) {
    compressed.set(part, offset);
    offset += part.length;
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = opaque ? 2 : 6; // colour type: RGB or RGBA
  // compression, filter and interlace methods stay 0.

  const chunks = [
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('sRGB', new Uint8Array([0])),
    chunk('IDAT', compressed),
    chunk('IEND', new Uint8Array(0)),
  ];
  let total = 0;
  for (const part of chunks) total += part.length;
  const png = new Uint8Array(total);
  offset = 0;
  for (const part of chunks) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}