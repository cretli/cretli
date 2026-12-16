/**
 * Pure-JS, zero-dependency ISO/IEC 18004 QR Code SVG encoder (Byte mode,
 * Error Correction Level M, Versions 1-10).
 *
 * Used for Android Wireless Debugging pairing QR codes so that pairing
 * passwords never leave the local host process (no external QR services).
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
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
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// Level M (EC level indicator 0b00) specs for versions 1-10:
// [version, totalDataCodewords, ecPerBlock, [[blockCount, dataPerBlock], ...], alignmentCenters, remainderBits]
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
];

// Version information (18-bit Golay) for versions 7-10.
const VERSION_INFO = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
};

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSION_SPECS_M.length; v++) {
    const spec = VERSION_SPECS_M[v];
    // Byte mode: 4-bit mode + (v <= 9 ? 8 : 16)-bit count + 8 * byteLen bits.
    const countBits = v <= 9 ? 8 : 16;
    const neededBytes = Math.ceil((4 + countBits + byteLen * 8) / 8);
    if (neededBytes <= spec.dataBytes) return spec;
  }
  throw new Error('qr-payload-too-large');
}

function encodeDataCodewords(bytes, spec) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, spec.v <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = spec.dataBytes * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const out = new Uint8Array(spec.dataBytes);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    out[idx++] = byte;
  }
  const pads = [0xec, 0x11];
  for (let p = 0; idx < spec.dataBytes; p++) out[idx++] = pads[p & 1];
  return out;
}

function interleaveCodewords(dataCodewords, spec) {
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [count, len] of spec.groups) {
    for (let i = 0; i < count; i++) {
      const block = dataCodewords.subarray(offset, offset + len);
      offset += len;
      dataBlocks.push(block);
      ecBlocks.push(rsRemainder(block, spec.ecPerBlock));
    }
  }
  const bits = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        for (let b = 7; b >= 0; b--) bits.push((block[i] >>> b) & 1);
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) {
      for (let b = 7; b >= 0; b--) bits.push((block[i] >>> b) & 1);
    }
  }
  for (let i = 0; i < spec.remBits; i++) bits.push(0);
  return bits;
}

function drawFinder(modules, isFn, size, r, c) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const rr = r + dr, cc = c + dc;
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const dark = inOuter && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      modules[rr][cc] = dark ? 1 : 0;
      isFn[rr][cc] = 1;
    }
  }
}

function drawAlignment(modules, isFn, r, c) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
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
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;

  for (let i = 0; i <= 5; i++) { modules[8][i] = (bits >>> (14 - i)) & 1; isFn[8][i] = 1; }
  modules[8][7] = (bits >>> 8) & 1; isFn[8][7] = 1;
  modules[8][8] = (bits >>> 7) & 1; isFn[8][8] = 1;
  modules[7][8] = (bits >>> 6) & 1; isFn[7][8] = 1;
  for (let i = 9; i < 15; i++) { modules[14 - i][8] = (bits >>> (14 - i)) & 1; isFn[14 - i][8] = 1; }

  for (let i = 0; i < 8; i++) { modules[8][size - 1 - i] = (bits >>> i) & 1; isFn[8][size - 1 - i] = 1; }
  for (let i = 8; i < 15; i++) { modules[size - 15 + i][8] = (bits >>> i) & 1; isFn[size - 15 + i][8] = 1; }
  modules[size - 8][8] = 1; isFn[size - 8][8] = 1;
}

function drawVersionInfo(modules, isFn, size, version) {
  const bits = VERSION_INFO[version];
  if (!bits) return;
  for (let i = 0; i < 18; i++) {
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
  // N1: 5+ consecutive same-color modules in row/col
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0], runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) runLen++;
      else { if (runLen >= 5) penalty += 3 + (runLen - 5); runColor = modules[r][c]; runLen = 1; }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c], runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) runLen++;
      else { if (runLen >= 5) penalty += 3 + (runLen - 5); runColor = modules[r][c]; runLen = 1; }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  // N2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) penalty += 3;
    }
  }
  // N3: finder-like patterns in rows/cols
  const checkFinderRun = (line) => {
    for (let i = 0; i <= size - 11; i++) {
      if (line[i] === 1 && line[i + 1] === 0 && line[i + 2] === 1 && line[i + 3] === 1 && line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1
        && line[i + 7] === 0 && line[i + 8] === 0 && line[i + 9] === 0 && line[i + 10] === 0) penalty += 40;
      if (line[i] === 0 && line[i + 1] === 0 && line[i + 2] === 0 && line[i + 3] === 0
        && line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 && line[i + 7] === 1 && line[i + 8] === 1 && line[i + 9] === 0 && line[i + 10] === 1) penalty += 40;
    }
  };
  for (let r = 0; r < size; r++) checkFinderRun(modules[r]);
  const col = new Uint8Array(size);
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) col[r] = modules[r][c];
    checkFinderRun(col);
  }
  // N4: dark ratio
  let dark = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dark += modules[r][c];
  const pct = (dark * 100) / (size * size);
  penalty += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return penalty;
}

/**
 * Encodes a UTF-8 string into a QR matrix (`size x size` of 0/1 Uint8Arrays).
 * @param {string} text
 * @returns {{ size: number, version: number, mask: number, modules: Uint8Array[] }}
 */
export function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text), 'utf8');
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
  for (let i = 8; i < size - 8; i++) {
    if (!isFn[6][i]) { base[6][i] = (i & 1) === 0 ? 1 : 0; isFn[6][i] = 1; }
    if (!isFn[i][6]) { base[i][6] = (i & 1) === 0 ? 1 : 0; isFn[i][6] = 1; }
  }
  drawFormatInfo(base, isFn, size, 0);
  if (spec.v >= 7) drawVersionInfo(base, isFn, size, spec.v);

  // Place data bits in 2-column zigzag from bottom-right.
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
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
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row) => row.slice());
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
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
 * Renders a UTF-8 string as a self-contained offline QR SVG with a 4-module quiet zone.
 * @param {string} text
 * @param {{ quietZone?: number }} [options]
 * @returns {string}
 */
export function renderQrSvg(text, { quietZone = 4 } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const total = size + quietZone * 2;
  const parts = [];
  for (let r = 0; r < size; r++) {
    const row = modules[r];
    let c = 0;
    while (c < size) {
      if (!row[c]) { c++; continue; }
      const start = c;
      while (c < size && row[c]) c++;
      parts.push(`M${start + quietZone},${r + quietZone}h${c - start}v1h-${c - start}z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img"><rect width="${total}" height="${total}" fill="#fff"/><path fill="#000" d="${parts.join('')}"/></svg>`;
}
