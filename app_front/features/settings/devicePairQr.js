/**
 * Pure-JS, deliberately dependency-free ISO/IEC 18004 QR Code encoder for browser
 * and Node (Byte mode, Error Correction Level M, Versions 1-15, up to 415 UTF-8 bytes).
 *
 * This repository has no external QR library dependency (e.g. `qrcode-generator` is
 * not in `package.json`), so QR encoding lives in-repo and renders strictly locally
 * in the browser—one-time pairing codes never leave the device.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const QR_BG_FILL = 'var(--cr-color-fff, white)';
const QR_FG_FILL = 'var(--cr-color-000, black)';

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// Level M (EC level indicator 0b00) specs for versions 1-15.
const VERSION_SPECS_M = [
  null,
  { v: 1, dataBytes: 16, ecPerBlock: 10, groups: [[1, 16]], align: [], remBits: 0 },
  { v: 2, dataBytes: 28, ecPerBlock: 16, groups: [[1, 28]], align: [6, 18], remBits: 7 },
  { v: 3, dataBytes: 44, ecPerBlock: 26, groups: [[1, 44]], align: [6, 22], remBits: 7 },
  { v: 4, dataBytes: 64, ecPerBlock: 18, groups: [[2, 32]], align: [6, 26], remBits: 7 },
  { v: 5, dataBytes: 86, ecPerBlock: 24, groups: [[2, 43]], align: [6, 30], remBits: 7 },
  { v: 6, dataBytes: 108, ecPerBlock: 16, groups: [[4, 27]], align: [6, 34], remBits: 7 },
  { v: 7, dataBytes: 124, ecPerBlock: 18, groups: [[4, 31]], align: [6, 22, 38], remBits: 0 },
  { v: 8, dataBytes: 154, ecPerBlock: 22, groups: [[2, 38], [2, 39]], align: [6, 24, 42], remBits: 0 },
  { v: 9, dataBytes: 182, ecPerBlock: 22, groups: [[3, 36], [2, 37]], align: [6, 26, 46], remBits: 0 },
  { v: 10, dataBytes: 216, ecPerBlock: 26, groups: [[4, 43], [1, 44]], align: [6, 28, 50], remBits: 0 },
  { v: 11, dataBytes: 254, ecPerBlock: 30, groups: [[1, 50], [4, 51]], align: [6, 30, 54], remBits: 0 },
  { v: 12, dataBytes: 290, ecPerBlock: 22, groups: [[6, 36], [2, 37]], align: [6, 32, 58], remBits: 0 },
  { v: 13, dataBytes: 334, ecPerBlock: 22, groups: [[8, 37], [1, 38]], align: [6, 34, 62], remBits: 0 },
  { v: 14, dataBytes: 365, ecPerBlock: 24, groups: [[4, 40], [5, 41]], align: [6, 26, 46, 66], remBits: 3 },
  { v: 15, dataBytes: 415, ecPerBlock: 24, groups: [[5, 41], [5, 42]], align: [6, 26, 48, 70], remBits: 3 },
];

/**
 * Compute 18-bit Golay(18, 6) version info for QR versions 7 and above.
 * @param {number} version
 * @returns {number}
 */
function versionInfoBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  }
  return (version << 12) | rem;
}

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSION_SPECS_M.length; v += 1) {
    const spec = VERSION_SPECS_M[v];
    if (!spec) continue;
    const countBits = v <= 9 ? 8 : 16;
    const neededBytes = Math.ceil((4 + countBits + byteLen * 8) / 8);
    if (neededBytes <= spec.dataBytes) return spec;
  }
  throw new Error('qr-payload-too-large');
}

function encodeDataCodewords(bytes, spec) {
  /** @type {number[]} */
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, spec.v <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = spec.dataBytes * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const out = new Uint8Array(spec.dataBytes);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
    out[idx++] = byte;
  }
  const pads = [0xec, 0x11];
  for (let p = 0; idx < spec.dataBytes; p += 1) out[idx++] = pads[p & 1];
  return out;
}

function interleaveCodewords(dataCodewords, spec) {
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [count, len] of spec.groups) {
    for (let i = 0; i < count; i += 1) {
      const block = dataCodewords.subarray(offset, offset + len);
      offset += len;
      dataBlocks.push(block);
      ecBlocks.push(rsRemainder(block, spec.ecPerBlock));
    }
  }
  /** @type {number[]} */
  const bits = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        for (let b = 7; b >= 0; b -= 1) bits.push((block[i] >>> b) & 1);
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const block of ecBlocks) {
      for (let b = 7; b >= 0; b -= 1) bits.push((block[i] >>> b) & 1);
    }
  }
  for (let i = 0; i < spec.remBits; i += 1) bits.push(0);
  return bits;
}

function drawFinder(modules, isFn, size, r, c) {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const rr = r + dr;
      const cc = c + dc;
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const dark = inOuter && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      modules[rr][cc] = dark ? 1 : 0;
      isFn[rr][cc] = 1;
    }
  }
}

function drawAlignment(modules, isFn, r, c) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
      modules[r + dr][c + dc] = dark ? 1 : 0;
      isFn[r + dr][c + dc] = 1;
    }
  }
}

function drawFormatInfo(modules, isFn, size, mask) {
  // Level M = 0b00
  const data = (0b00 << 3) | (mask & 7);
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;

  for (let i = 0; i <= 5; i += 1) { modules[8][i] = (bits >>> (14 - i)) & 1; isFn[8][i] = 1; }
  modules[8][7] = (bits >>> 8) & 1; isFn[8][7] = 1;
  modules[8][8] = (bits >>> 7) & 1; isFn[8][8] = 1;
  modules[7][8] = (bits >>> 6) & 1; isFn[7][8] = 1;
  for (let i = 9; i < 15; i += 1) { modules[14 - i][8] = (bits >>> (14 - i)) & 1; isFn[14 - i][8] = 1; }

  for (let i = 0; i < 8; i += 1) { modules[8][size - 1 - i] = (bits >>> i) & 1; isFn[8][size - 1 - i] = 1; }
  for (let i = 8; i < 15; i += 1) { modules[size - 15 + i][8] = (bits >>> i) & 1; isFn[size - 15 + i][8] = 1; }
  modules[size - 8][8] = 1; isFn[size - 8][8] = 1;
}

function drawVersionInfo(modules, isFn, size, version) {
  const bits = versionInfoBits(version);
  for (let i = 0; i < 18; i += 1) {
    const bit = (bits >>> i) & 1;
    const r = Math.floor(i / 3);
    const c = size - 11 + (i % 3);
    modules[r][c] = bit; isFn[r][c] = 1;
    modules[c][r] = bit; isFn[c][r] = 1;
  }
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return ((r + c) & 1) === 0;
    case 1: return (r & 1) === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (((r >> 1) + Math.floor(c / 3)) & 1) === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0;
    case 7: return ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0;
    default: return false;
  }
}

function penaltyScore(modules, size) {
  let penalty = 0;
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === runColor) runLen += 1;
      else { if (runLen >= 5) penalty += 3 + (runLen - 5); runColor = modules[r][c]; runLen = 1; }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r][c] === runColor) runLen += 1;
      else { if (runLen >= 5) penalty += 3 + (runLen - 5); runColor = modules[r][c]; runLen = 1; }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) penalty += 3;
    }
  }
  const checkFinderRun = (line) => {
    for (let i = 0; i <= size - 11; i += 1) {
      if (line[i] === 1 && line[i + 1] === 0 && line[i + 2] === 1 && line[i + 3] === 1 && line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1
        && line[i + 7] === 0 && line[i + 8] === 0 && line[i + 9] === 0 && line[i + 10] === 0) penalty += 40;
      if (line[i] === 0 && line[i + 1] === 0 && line[i + 2] === 0 && line[i + 3] === 0
        && line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 && line[i + 7] === 1 && line[i + 8] === 1 && line[i + 9] === 0 && line[i + 10] === 1) penalty += 40;
    }
  };
  for (let r = 0; r < size; r += 1) checkFinderRun(modules[r]);
  const col = new Uint8Array(size);
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r < size; r += 1) col[r] = modules[r][c];
    checkFinderRun(col);
  }
  let dark = 0;
  for (let r = 0; r < size; r += 1) for (let c = 0; c < size; c += 1) dark += modules[r][c];
  const pct = (dark * 100) / (size * size);
  penalty += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return penalty;
}

/**
 * Encode a UTF-8 string into a QR matrix (`size x size` of 0/1 Uint8Arrays).
 * @param {string} text
 * @returns {{ size: number, version: number, mask: number, modules: Uint8Array[] }}
 */
export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text));
  const spec = chooseVersion(bytes.length);
  const dataCodewords = encodeDataCodewords(bytes, spec);
  const allBits = interleaveCodewords(dataCodewords, spec);
  const size = 17 + 4 * spec.v;
  const base = Array.from({ length: size }, () => new Uint8Array(size));
  const isFn = Array.from({ length: size }, () => new Uint8Array(size));

  drawFinder(base, isFn, size, 0, 0);
  drawFinder(base, isFn, size, 0, size - 7);
  drawFinder(base, isFn, size, size - 7, 0);

  for (const r of spec.align) {
    for (const c of spec.align) {
      if (isFn[r][c]) continue;
      drawAlignment(base, isFn, r, c);
    }
  }
  for (let i = 8; i < size - 8; i += 1) {
    if (!isFn[6][i]) { base[6][i] = (i & 1) === 0 ? 1 : 0; isFn[6][i] = 1; }
    if (!isFn[i][6]) { base[i][6] = (i & 1) === 0 ? 1 : 0; isFn[i][6] = 1; }
  }
  drawFormatInfo(base, isFn, size, 0);
  if (spec.v >= 7) drawVersionInfo(base, isFn, size, spec.v);

  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        if (isFn[r][c]) continue;
        base[r][c] = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
      }
    }
    upward = !upward;
  }

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = base;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = base.map((row) => row.slice());
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!isFn[r][c] && maskBit(mask, r, c)) candidate[r][c] ^= 1;
      }
    }
    drawFormatInfo(candidate, isFn, size, mask);
    const score = penaltyScore(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return { size, version: spec.v, mask: bestMask, modules: bestModules };
}

/**
 * Build SVG path geometry representing all dark modules with a quiet zone.
 * @param {string} text
 * @param {{ quietZone?: number }} [options]
 * @returns {{ total: number, pathData: string, version: number, size: number }}
 */
export function buildQrPathData(text, { quietZone = 4 } = {}) {
  const { size, version, modules } = encodeQrMatrix(text);
  const total = size + quietZone * 2;
  /** @type {string[]} */
  const parts = [];
  for (let r = 0; r < size; r += 1) {
    const row = modules[r];
    let c = 0;
    while (c < size) {
      if (!row[c]) { c += 1; continue; }
      const start = c;
      while (c < size && row[c]) c += 1;
      parts.push(`M${start + quietZone},${r + quietZone}h${c - start}v1h-${c - start}z`);
    }
  }
  return { total, pathData: parts.join(''), version, size };
}

/**
 * Render a UTF-8 string as a self-contained offline QR SVG string.
 * @param {string} text
 * @param {{ quietZone?: number, ariaLabel?: string }} [options]
 * @returns {string}
 */
export function renderQrSvg(text, { quietZone = 4, ariaLabel = '' } = {}) {
  const { total, pathData } = buildQrPathData(text, { quietZone });
  const escapedLabel = String(ariaLabel || '')
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  const labelAttr = escapedLabel ? ` aria-label="${escapedLabel}"` : '';
  return `<svg xmlns="${SVG_NS}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img"${labelAttr}><rect width="${total}" height="${total}" fill="${QR_BG_FILL}"/><path fill="${QR_FG_FILL}" d="${pathData}"/></svg>`;
}

/**
 * Build a safe QR `<svg>` DOM element without HTML string parsing.
 * @param {string} text
 * @param {{ quietZone?: number, ariaLabel?: string, doc?: Document }} [options]
 * @returns {SVGElement}
 */
export function createQrSvgElement(text, {
  quietZone = 4,
  ariaLabel = '',
  doc = typeof document !== 'undefined' ? document : undefined,
} = {}) {
  if (!doc) throw new Error('DOM document is required to build a QR SVG element');
  const { total, pathData } = buildQrPathData(text, { quietZone });
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('viewBox', `0 0 ${total} ${total}`);
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('role', 'img');
  if (ariaLabel) svg.setAttribute('aria-label', ariaLabel);

  const bg = doc.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', String(total));
  bg.setAttribute('height', String(total));
  bg.setAttribute('fill', QR_BG_FILL);
  svg.appendChild(bg);

  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('fill', QR_FG_FILL);
  path.setAttribute('d', pathData);
  svg.appendChild(path);

  return svg;
}
