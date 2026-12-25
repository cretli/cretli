import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test, { beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { en } from '../../app_front/i18n/en.js';
import { pl } from '../../app_front/i18n/pl.js';
import {
  buildQrPathData,
  createQrSvgElement,
  encodeQrMatrix,
  renderQrSvg,
} from '../../app_front/features/settings/devicePairQr.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const hook = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/app_front/components/ui/index.js') || url.endsWith('.scss')) {
      return { format: 'module', source: 'export {};', shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const {
  __resetDevicePairDialogForTest,
  closeDevicePairDialog,
  devicePairDialogState,
  formatDevicePairRemaining,
  mapDevicePairErrorKey,
  openDevicePairDialog,
  regenerateDevicePairCode,
} = await import('../../app_front/features/settings/devicePairDialog.js');
hook.deregister();

beforeEach(() => {
  __resetDevicePairDialogForTest();
});

// ---- ISO/IEC 18004 Level M decoder for versions 1-15 ------------------------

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
function gfPolyEval(coeffs, x) {
  let y = coeffs[0];
  for (let i = 1; i < coeffs.length; i += 1) y = gfMul(y, x) ^ coeffs[i];
  return y;
}

const DECODER_SPECS_M = {
  1: { groups: [[1, 16]], ec: 10, align: [] },
  2: { groups: [[1, 28]], ec: 16, align: [6, 18] },
  3: { groups: [[1, 44]], ec: 26, align: [6, 22] },
  4: { groups: [[2, 32]], ec: 18, align: [6, 26] },
  5: { groups: [[2, 43]], ec: 24, align: [6, 30] },
  6: { groups: [[4, 27]], ec: 16, align: [6, 34] },
  7: { groups: [[4, 31]], ec: 18, align: [6, 22, 38] },
  8: { groups: [[2, 38], [2, 39]], ec: 22, align: [6, 24, 42] },
  9: { groups: [[3, 36], [2, 37]], ec: 22, align: [6, 26, 46] },
  10: { groups: [[4, 43], [1, 44]], ec: 26, align: [6, 28, 50] },
  11: { groups: [[1, 50], [4, 51]], ec: 30, align: [6, 30, 54] },
  12: { groups: [[6, 36], [2, 37]], ec: 22, align: [6, 32, 58] },
  13: { groups: [[8, 37], [1, 38]], ec: 22, align: [6, 34, 62] },
  14: { groups: [[4, 40], [5, 41]], ec: 24, align: [6, 26, 46, 66] },
  15: { groups: [[5, 41], [5, 42]], ec: 24, align: [6, 26, 48, 70] },
};

function decodeQrSvg(svg) {
  const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  assert.ok(vb, 'SVG must have viewBox');
  const total = Number(vb[1]);
  const quiet = 4;
  const size = total - quiet * 2;
  const matrix = Array.from({ length: size }, () => new Uint8Array(size));
  const pathMatch = /<path[^>]*d="([^"]+)"/.exec(svg);
  assert.ok(pathMatch, 'SVG must have path');
  const re = /M(\d+),(\d+)h(\d+)v1h-\d+z/g;
  let match;
  while ((match = re.exec(pathMatch[1])) !== null) {
    const x = Number(match[1]) - quiet;
    const y = Number(match[2]) - quiet;
    const len = Number(match[3]);
    for (let dx = 0; dx < len; dx += 1) matrix[y][x + dx] = 1;
  }

  // Format info + BCH(15, 5)
  let fmt = 0;
  for (let i = 0; i <= 5; i += 1) fmt = (fmt << 1) | matrix[8][i];
  fmt = (fmt << 1) | matrix[8][7];
  fmt = (fmt << 1) | matrix[8][8];
  fmt = (fmt << 1) | matrix[7][8];
  for (let i = 9; i < 15; i += 1) fmt = (fmt << 1) | matrix[14 - i][8];
  let fmt2 = 0;
  for (let i = 14; i >= 8; i -= 1) fmt2 = (fmt2 << 1) | matrix[size - 15 + i][8];
  for (let i = 7; i >= 0; i -= 1) fmt2 = (fmt2 << 1) | matrix[8][size - 1 - i];
  assert.equal(fmt2, fmt, 'secondary format info must match primary');
  const unmaskedFmt = fmt ^ 0x5412;
  let bchRem = unmaskedFmt;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if ((bchRem >>> bit) & 1) bchRem ^= 0x537 << (bit - 10);
  }
  assert.equal(bchRem, 0, 'format info BCH syndrome must be 0');
  assert.equal((unmaskedFmt >>> 13) & 3, 0, 'expected EC level M');
  const mask = (unmaskedFmt >>> 10) & 7;

  const version = (size - 17) / 4;
  const spec = DECODER_SPECS_M[version];
  assert.ok(spec, `unsupported version ${version}`);

  // Version info + Golay(18, 6) check for versions >= 7.
  if (version >= 7) {
    let v1 = 0;
    let v2 = 0;
    for (let i = 17; i >= 0; i -= 1) {
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      v1 = (v1 << 1) | matrix[r][c];
      v2 = (v2 << 1) | matrix[c][r];
    }
    assert.equal(v1, v2, `version info copies must match for v${version}`);
    let golayRem = v1;
    for (let bit = 17; bit >= 12; bit -= 1) {
      if ((golayRem >>> bit) & 1) golayRem ^= 0x1f25 << (bit - 12);
    }
    assert.equal(golayRem, 0, `Golay(18, 6) syndrome must be 0 for v${version}`);
    assert.equal(v1 >>> 12, version, 'encoded version must match matrix size');
  }

  const isFn = Array.from({ length: size }, () => new Uint8Array(size));
  const mark = (r0, c0, r1, c1) => {
    for (let r = Math.max(0, r0); r <= Math.min(size - 1, r1); r += 1) {
      for (let c = Math.max(0, c0); c <= Math.min(size - 1, c1); c += 1) isFn[r][c] = 1;
    }
  };
  mark(0, 0, 8, 8);
  mark(0, size - 8, 8, size - 1);
  mark(size - 8, 0, size - 1, 8);
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (!isFn[r][c]) mark(r - 2, c - 2, r + 2, c + 2);
    }
  }
  for (let i = 8; i < size - 8; i += 1) { isFn[6][i] = 1; isFn[i][6] = 1; }
  if (version >= 7) {
    mark(0, size - 11, 5, size - 9);
    mark(size - 11, 0, size - 9, 5);
  }

  const maskFn = (r, c) => {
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
  };

  const bits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        if (isFn[r][c]) continue;
        bits.push(matrix[r][c] ^ (maskFn(r, c) ? 1 : 0));
      }
    }
    upward = !upward;
  }

  const totalBytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i + j];
    totalBytes.push(b);
  }

  const blockLens = [];
  for (const [count, len] of spec.groups) {
    for (let i = 0; i < count; i += 1) blockLens.push(len);
  }
  const dataBlocks = blockLens.map(() => []);
  const ecBlocks = blockLens.map(() => []);
  const maxLen = Math.max(...blockLens);
  let cursor = 0;
  for (let i = 0; i < maxLen; i += 1) {
    for (let b = 0; b < blockLens.length; b += 1) {
      if (i < blockLens[b]) dataBlocks[b].push(totalBytes[cursor++]);
    }
  }
  for (let i = 0; i < spec.ec; i += 1) {
    for (let b = 0; b < blockLens.length; b += 1) {
      ecBlocks[b].push(totalBytes[cursor++]);
    }
  }

  // Verify Reed-Solomon syndromes for every block.
  for (let b = 0; b < blockLens.length; b += 1) {
    const codeword = [...dataBlocks[b], ...ecBlocks[b]];
    for (let i = 0; i < spec.ec; i += 1) {
      assert.equal(gfPolyEval(codeword, GF_EXP[i]), 0, `RS syndrome != 0 for v${version} block ${b} root ${i}`);
    }
  }

  const dataBytes = dataBlocks.flat();
  const dataBits = [];
  for (const byte of dataBytes) {
    for (let i = 7; i >= 0; i -= 1) dataBits.push((byte >>> i) & 1);
  }
  const readBits = (start, count) => {
    let val = 0;
    for (let i = 0; i < count; i += 1) val = (val << 1) | dataBits[start + i];
    return val;
  };
  assert.equal(readBits(0, 4), 0b0100, 'expected Byte mode');
  const countBits = version <= 9 ? 8 : 16;
  const len = readBits(4, countBits);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) out[i] = readBits(4 + countBits + i * 8, 8);
  return new TextDecoder().decode(out);
}

// Independent ISO/IEC 18004 Annex C/D lookup tables (EC level M, versions 7-15).
const ISO_FORMAT_INFO_M = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0];
const ISO_VERSION_INFO = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
  11: 0x0bbf6,
  12: 0x0c762,
  13: 0x0d847,
  14: 0x0e60d,
  15: 0x0f928,
};

function assertQrStructure(svg, expectedInfo) {
  const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  assert.ok(vb, 'SVG must have viewBox');
  const total = Number(vb[1]);
  const quiet = 4;
  const size = total - quiet * 2;
  const version = (size - 17) / 4;
  assert.equal(size, expectedInfo.size, 'matrix size must match encoder info');
  assert.equal(version, expectedInfo.version, 'QR version must match matrix size');
  const matrix = Array.from({ length: size }, () => new Uint8Array(size));
  const pathMatch = /<path[^>]*d="([^"]+)"/.exec(svg);
  assert.ok(pathMatch, 'SVG must have path');
  const re = /M(\d+),(\d+)h(\d+)v1h-\d+z/g;
  let match;
  while ((match = re.exec(pathMatch[1])) !== null) {
    const x = Number(match[1]) - quiet;
    const y = Number(match[2]) - quiet;
    const len = Number(match[3]);
    for (let dx = 0; dx < len; dx += 1) matrix[y][x + dx] = 1;
  }

  // 1. All three 7x7 finder patterns and their 1-module white separators.
  for (const [fr, fc] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const rr = fr + dr;
        const cc = fc + dc;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const expected = inOuter && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)) ? 1 : 0;
        assert.equal(matrix[rr][cc], expected, `finder/separator mismatch at (${rr},${cc}) for v${version}`);
      }
    }
  }

  // 2. Horizontal and vertical timing patterns.
  for (let i = 8; i < size - 8; i += 1) {
    const expected = (i & 1) === 0 ? 1 : 0;
    assert.equal(matrix[6][i], expected, `horizontal timing mismatch at (6,${i}) for v${version}`);
    assert.equal(matrix[i][6], expected, `vertical timing mismatch at (${i},6) for v${version}`);
  }

  // 3. Fixed dark module.
  assert.equal(matrix[size - 8][8], 1, `fixed dark module missing for v${version}`);

  // 4. All 5x5 alignment patterns outside the three finder corners.
  const spec = DECODER_SPECS_M[version];
  assert.ok(spec, `unsupported version ${version}`);
  for (const r of spec.align) {
    for (const c of spec.align) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8)) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const expected = Math.max(Math.abs(dr), Math.abs(dc)) !== 1 ? 1 : 0;
          assert.equal(matrix[r + dr][c + dc], expected, `alignment mismatch at (${r + dr},${c + dc}) for v${version}`);
        }
      }
    }
  }

  // 5. Primary and secondary 15-bit format info against Annex C table.
  const expectedFmt = ISO_FORMAT_INFO_M[expectedInfo.mask];
  assert.notEqual(expectedFmt, undefined, `unexpected mask ${expectedInfo.mask}`);
  let fmt1 = 0;
  for (let i = 0; i <= 5; i += 1) fmt1 = (fmt1 << 1) | matrix[8][i];
  fmt1 = (fmt1 << 1) | matrix[8][7];
  fmt1 = (fmt1 << 1) | matrix[8][8];
  fmt1 = (fmt1 << 1) | matrix[7][8];
  for (let i = 9; i < 15; i += 1) fmt1 = (fmt1 << 1) | matrix[14 - i][8];
  let fmt2 = 0;
  for (let i = 14; i >= 8; i -= 1) fmt2 = (fmt2 << 1) | matrix[size - 15 + i][8];
  for (let i = 7; i >= 0; i -= 1) fmt2 = (fmt2 << 1) | matrix[8][size - 1 - i];
  assert.equal(fmt1, expectedFmt, `primary format info mismatch for v${version} mask ${expectedInfo.mask}`);
  assert.equal(fmt2, expectedFmt, `secondary format info mismatch for v${version} mask ${expectedInfo.mask}`);

  // 6. Both 18-bit version info blocks against Annex D table for versions >= 7.
  if (version >= 7) {
    const expectedVer = ISO_VERSION_INFO[version];
    assert.notEqual(expectedVer, undefined, `missing Annex D version info for v${version}`);
    let v1 = 0;
    let v2 = 0;
    for (let i = 17; i >= 0; i -= 1) {
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      v1 = (v1 << 1) | matrix[r][c];
      v2 = (v2 << 1) | matrix[c][r];
    }
    assert.equal(v1, expectedVer, `top-right version info mismatch for v${version}`);
    assert.equal(v2, expectedVer, `bottom-left version info mismatch for v${version}`);
  }
}

test('devicePairQr encodes CRETLI:PAIR:1: payloads with valid ISO/IEC 18004 structure through version 12+', () => {
  const fp = 'a1'.repeat(32);
  const code = 'B'.repeat(43);
  const payloads = [
    `CRETLI:PAIR:1:https://192.0.2.10:3011|${fp}|${code}`,
    `CRETLI:PAIR:1:https://${'sub.'.repeat(18)}example.test:3011|${fp}|${code}`,
    `CRETLI:PAIR:1:https://${'host-'.repeat(34)}edge.example.test:8443|${fp}|${code}`,
  ];
  const versions = [];
  for (const payload of payloads) {
    const svg = renderQrSvg(payload, { ariaLabel: 'Pairing QR' });
    assert.match(svg, /role="img"/);
    assert.match(svg, /aria-label="Pairing QR"/);
    assert.doesNotMatch(svg, /#[0-9a-fA-F]{3,8}\b/, 'no hardcoded hex colors in SVG');
    const info = encodeQrMatrix(payload);
    versions.push(info.version);
    assertQrStructure(svg, info);
    assert.equal(decodeQrSvg(svg), payload);
    assert.equal(buildQrPathData(payload).version, info.version);
  }
  assert.ok(versions.some((v) => v >= 9), `expected high QR version to be tested, got ${versions.join(',')}`);
  assert.throws(() => encodeQrMatrix('x'.repeat(500)), /qr-payload-too-large/);
});

test('createQrSvgElement builds a safe DOM tree without innerHTML or hardcoded hex colors', () => {
  function makeMockNode(ns, tag) {
    const attrs = new Map();
    const children = [];
    return {
      namespaceURI: ns,
      tagName: tag,
      attributes: attrs,
      children,
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.get(name) ?? null; },
      appendChild(child) { children.push(child); return child; },
    };
  }
  const mockDoc = { createElementNS: (ns, tag) => makeMockNode(ns, tag) };
  const svg = createQrSvgElement('CRETLI:PAIR:1:https://example.test|0|c', {
    ariaLabel: 'Pair phone',
    doc: /** @type {any} */ (mockDoc),
  });
  assert.equal(svg.tagName, 'svg');
  assert.equal(svg.getAttribute('role'), 'img');
  assert.equal(svg.getAttribute('aria-label'), 'Pair phone');
  assert.equal(svg.children.length, 2);
  assert.equal(svg.children[0].tagName, 'rect');
  assert.equal(svg.children[1].tagName, 'path');
  assert.doesNotMatch(svg.children[0].getAttribute('fill') || '', /#[0-9a-fA-F]{3,8}/);
  assert.doesNotMatch(svg.children[1].getAttribute('fill') || '', /#[0-9a-fA-F]{3,8}/);
});

test('devicePairDialog manages mint, countdown, expiry wipe, regenerate, close, and error mapping', async () => {
  let fakeNow = 1_700_000_000_000;
  let intervalCb = null;
  let clearedCount = 0;
  let changes = 0;
  let seq = 0;

  devicePairDialogState.nowImpl = () => fakeNow;
  devicePairDialogState.setIntervalImpl = (fn) => { intervalCb = fn; return 42; };
  devicePairDialogState.clearIntervalImpl = () => { clearedCount += 1; intervalCb = null; };
  devicePairDialogState.onChange = () => { changes += 1; };

  const fp = 'ab'.repeat(32);
  devicePairDialogState.fetchImpl = async (url, init) => {
    assert.equal(url, '/api/auth/device-pair');
    assert.equal(init?.method, 'POST');
    seq += 1;
    return /** @type {any} */ ({
      ok: true,
      json: async () => ({
        ok: true,
        origin: 'https://192.0.2.10:3011',
        expiresAt: new Date(fakeNow + 300_000).toISOString(),
        qrPayload: `CRETLI:PAIR:1:https://192.0.2.10:3011|${fp}|${String(seq).padStart(43, 'A')}`,
      }),
    });
  };

  assert.equal(formatDevicePairRemaining(fakeNow + 65_000, fakeNow)?.label, '1:05');
  assert.equal(formatDevicePairRemaining(fakeNow, fakeNow), null);

  await openDevicePairDialog();
  assert.equal(devicePairDialogState.open, true);
  assert.equal(devicePairDialogState.busy, false);
  assert.equal(devicePairDialogState.expired, false);
  assert.ok(devicePairDialogState.qrPayload.endsWith('1'));
  assert.ok(intervalCb);
  assert.ok(changes > 0);

  // Expiry clears secret payload and stops the timer.
  fakeNow += 300_000;
  intervalCb();
  assert.equal(devicePairDialogState.expired, true);
  assert.equal(devicePairDialogState.qrPayload, '');
  assert.equal(devicePairDialogState.qrSvgNode, null);
  assert.equal(intervalCb, null);

  // Regenerate mints a fresh code and restarts countdown.
  await regenerateDevicePairCode();
  assert.equal(devicePairDialogState.expired, false);
  assert.ok(devicePairDialogState.qrPayload.endsWith('2'));
  assert.ok(intervalCb);

  // Close wipes payload and stops timer.
  const prevCleared = clearedCount;
  closeDevicePairDialog();
  assert.equal(devicePairDialogState.open, false);
  assert.equal(devicePairDialogState.qrPayload, '');
  assert.ok(clearedCount > prevCleared);

  // Error code mapping covers every server error code.
  assert.equal(mapDevicePairErrorKey('httpsDisabled'), 'settings.devicePairHttpsDisabled');
  assert.equal(mapDevicePairErrorKey('noCaInChain'), 'settings.devicePairNoCaInChain');
  assert.equal(mapDevicePairErrorKey('hostNotInCertificate'), 'settings.devicePairHostNotInCertificate');
  assert.equal(mapDevicePairErrorKey('owner-session-required'), 'settings.companionOwnerRequired');
  assert.equal(mapDevicePairErrorKey('tooManyCodes'), 'settings.devicePairRateLimited');
  assert.equal(mapDevicePairErrorKey('rateLimited'), 'settings.devicePairRateLimited');
  assert.equal(mapDevicePairErrorKey('unknown'), 'settings.devicePairError');
});

test('UI hygiene: i18n keys exist in en/pl, no Polish literals, no hex colors, no innerHTML, no external QR URL', () => {
  const flatten = (obj, prefix = '') => {
    const out = new Set();
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object') for (const nested of flatten(v, key)) out.add(nested);
      else out.add(key);
    }
    return out;
  };
  const enKeys = flatten(en);
  const plKeys = flatten(pl);

  const files = [
    'app_front/features/settings/devicePairQr.js',
    'app_front/features/settings/devicePairDialog.js',
    'app_front/features/settings/companionSettings.js',
  ];
  for (const rel of files) {
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(source, /\??\.innerHTML\b/, `${rel} must not use innerHTML`);
    assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b/, `${rel} must not hardcode hex colors`);
    assert.doesNotMatch(source, /qrserver|chart\.googleapis|api\.qr/i, `${rel} must not call external QR services`);
    assert.doesNotMatch(source, /[ąęćńóśźżł]/i, `${rel} must not contain Polish literals`);
    for (const match of source.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) {
      assert.ok(enKeys.has(match[1]), `${rel}: missing en key ${match[1]}`);
      assert.ok(plKeys.has(match[1]), `${rel}: missing pl key ${match[1]}`);
    }
  }
  const dialogSrc = fs.readFileSync(path.join(ROOT, 'app_front/features/settings/devicePairDialog.js'), 'utf8');
  assert.match(dialogSrc, /<cr-dialog\b/);
  assert.match(dialogSrc, /<cr-alert\b/);
  assert.match(dialogSrc, /devicePairWarning/);
  assert.match(dialogSrc, /devicePairRegenerate/);
  assert.match(dialogSrc, /devicePairExpiresIn/);
  // Also verify every mapped error key exists in en and pl.
  for (const code of ['httpsDisabled', 'noCaInChain', 'hostNotInCertificate', 'owner-session-required', 'tooManyCodes', 'rateLimited', 'other']) {
    const key = mapDevicePairErrorKey(code);
    assert.ok(enKeys.has(key), `missing en key ${key}`);
    assert.ok(plKeys.has(key), `missing pl key ${key}`);
  }
});
