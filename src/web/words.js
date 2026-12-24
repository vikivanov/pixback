/**
 * Numbers and analysis into plain sentences for the web app.
 *
 * @typedef {{width: number, height: number}} Size
 * @typedef {{transform: {a: number, b: number, c: number, d: number, e: number, f: number}}} Alignment
 * @typedef {{x: number, y: number, width: number, height: number}} BBox
 */

export function percent(value) {
  if (value === 100) return '100%';
  if (value === 0) return '0%';
  const text = value.toFixed(2);
  if (text === '100.00') return '99.99%';
  if (text === '0.00') return 'under 0.01%';
  return `${text}%`;
}

export function areaPercent(value) {
  if (value === 0) return '0%';
  if (value > 0 && value < 0.1) return 'under 0.1%';
  return `${value.toFixed(1)}%`;
}

export function alignmentSentence(alignment, original, edited) {
  const { a, b, c, d, e, f } = alignment.transform;
  const rx = edited.width / original.width;
  const ry = edited.height / original.height;
  const na = a / rx;
  const nb = b / rx;
  const nc = (c + 0.5) / rx - 0.5;
  const nd = d / ry;
  const ne = e / ry;
  const nf = (f + 0.5) / ry - 0.5;
  const map = (x, y) => ({ x: na * x + nb * y + nc, y: nd * x + ne * y + nf });
  const corners = [
    { x: 0, y: 0 },
    { x: original.width - 1, y: 0 },
    { x: 0, y: original.height - 1 },
    { x: original.width - 1, y: original.height - 1 },
  ];
  const linedUp = corners.every((corner) => {
    const mapped = map(corner.x, corner.y);
    return Math.hypot(mapped.x - corner.x, mapped.y - corner.y) < 0.75;
  });
  const prefix = original.width !== edited.width || original.height !== edited.height
    ? `Edit resized from ${edited.width} × ${edited.height} to ${original.width} × ${original.height}. `
    : '';
  if (linedUp) return `${prefix}Already lined up.`;
  const centre = { x: (original.width - 1) / 2, y: (original.height - 1) / 2 };
  const mappedCentre = map(centre.x, centre.y);
  const dx = mappedCentre.x - centre.x;
  const dy = mappedCentre.y - centre.y;
  const s = (na + ne) / 2;
  const hasScale = Math.abs(s - 1) >= 0.001;
  const scalePercent = (Math.abs(s - 1) * 100).toFixed(1);
  const parts = [];
  const roundDx = Math.round(dx);
  if (roundDx !== 0) parts.push(`${Math.abs(roundDx)} px ${roundDx > 0 ? 'right' : 'left'}`);
  const roundDy = Math.round(dy);
  if (roundDy !== 0) parts.push(`${Math.abs(roundDy)} px ${roundDy > 0 ? 'down' : 'up'}`);
  if (parts.length === 0 && hasScale) {
    return `${prefix}The AI ${s > 1 ? 'enlarged' : 'shrank'} the picture by ${scalePercent}%. Resized back.`;
  }
  if (parts.length === 0) return `${prefix}The AI turned the picture slightly. Turned back.`;
  const scalePhrase = hasScale ? ` and ${s > 1 ? 'enlarged' : 'shrank'} it by ${scalePercent}%` : '';
  return `${prefix}The AI moved the picture ${parts.join(' and ')}${scalePhrase}. Moved back.`;
}

export function colourSentence(drift) {
  if (drift < 0.5) return 'Colours already match.';
  return `Colour drift of ${drift.toFixed(1)} levels (of 255) removed.`;
}

export function regionName(bbox, width, height) {
  if (bbox.width > 0.6 * width && bbox.height > 0.6 * height) return 'Most of the picture';
  const cx = bbox.x + bbox.width / 2;
  const cy = bbox.y + bbox.height / 2;
  const col = Math.min(2, Math.max(0, Math.floor(cx / (width / 3))));
  const row = Math.min(2, Math.max(0, Math.floor(cy / (height / 3))));
  const names = [
    ['Top left', 'Top centre', 'Top right'],
    ['Middle left', 'Centre', 'Middle right'],
    ['Lower left', 'Lower centre', 'Lower right'],
  ];
  return names[row][col];
}

/** Place names; regions that share a place are told apart by size: "Top centre, small". */
export function regionNames(regions, width, height) {
  const names = regions.map((region) => regionName(region.bbox, width, height));
  return names.map((name, i) => {
    const bySize = regions.map((_, k) => k)
      .filter((k) => names[k] === name)
      .sort((a, b) => regions[b].areaPercent - regions[a].areaPercent);
    if (bySize.length === 1) return name;
    const sizes = bySize.length === 2 ? ['large', 'small'] : ['large', 'medium', 'small'];
    const rank = bySize.indexOf(i);
    return `${name}, ${sizes[rank] ?? `small ${rank - 1}`}`;
  });
}

export function summaryTitle(noteCount) {
  if (noteCount === 0) return 'Alignment and colour';
  return `Alignment, colour and ${noteCount} note${noteCount === 1 ? '' : 's'}`;
}

export function stageWords(name) {
  switch (name) {
    case null:
    case undefined:
      return 'Lining up the pictures';
    case 'align':
    case 'warp':
    case 'downsample':
      return 'Matching colours';
    case 'color':
    case 'diff':
    case 'drift':
      return 'Finding the edit';
    case 'regions':
      return 'Putting your pixels back';
    default:
      return 'Lining up the pictures';
  }
}

export function refusalAdvice(code) {
  switch (code) {
    case 'cannot-align':
      return [
        'If the AI cropped or redrew the scene, ask it again for a smaller change.',
      ];
    case 'global-edit':
      return [
        'Pixback needs a part of the photo that was meant to stay the same.',
        'For a new style or new light, use the AI version as it is.',
      ];
    default:
      return [];
  }
}

const AI_MARKERS = ['gemini', 'dall-e', 'dalle', 'gpt', 'qwen', 'kontext', 'flux', 'firefly', 'generated', 'edit'];

function looksAiMade(name) {
  const lower = name.toLowerCase();
  if (/(^|[^a-z])ai([^a-z]|$)/.test(lower)) return true;
  return AI_MARKERS.some((marker) => lower.includes(marker));
}

function looksOriginal(name) {
  return /original|before/i.test(name);
}

export function guessOrder(files) {
  if (!Array.isArray(files) || files.length !== 2) return files;
  const [first, second] = files;
  const originalFlags = [first, second].map((file) => looksOriginal(file?.name ?? ''));
  if (originalFlags[0] !== originalFlags[1]) return originalFlags[0] ? [first, second] : [second, first];
  const aiFlags = [first, second].map((file) => looksAiMade(file?.name ?? ''));
  if (aiFlags[0] !== aiFlags[1]) return aiFlags[0] ? [second, first] : [first, second];
  return [first, second];
}

export function downloadName(originalName) {
  if (!originalName) return 'pixback.png';
  const dot = originalName.lastIndexOf('.');
  const base = (dot > 0 ? originalName.slice(0, dot) : originalName).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').trim();
  if (!base) return 'pixback.png';
  return `${base}-pixback.png`;
}
