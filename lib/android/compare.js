import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadSharp } from '../load-sharp.js';
import { samePath } from '../same-path.js';

export const MAX_COMPARE_PIXELS = 8_000_000;
export const MAX_COMPARE_BYTES = 12 * 1024 * 1024;
const fail = (code) => Object.assign(new Error(code), { code, status: 400 });
let comparisonActive = false;
const yieldLoop = () => new Promise(resolve => setImmediate(resolve));
const fields = ['configuration', 'fontScale', 'api', 'model', 'package', 'appLocales'];

/** Compare only bounded PNG artifacts already authorised by test-history. */
async function readImage(file, sharp) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let bytes;
  try {
    if (fs.fstatSync(fd).size > MAX_COMPARE_BYTES) throw fail('compare-image-too-large');
    bytes = fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw fail('compare-invalid-png');
  const image = sharp(bytes, { limitInputPixels: MAX_COMPARE_PIXELS });
  const meta = await image.metadata();
  if (meta.format !== 'png' || meta.pages > 1) throw fail('compare-invalid-png');
  return image.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}

export const compareInputSchema = {
  type: 'object', additionalProperties: false, required: ['beforeId', 'afterId'],
  properties: {
    beforeId: { type: 'string', maxLength: 36 }, afterId: { type: 'string', maxLength: 36 },
    masks: { type: 'array', maxItems: 32, items: { type: 'object', additionalProperties: false, required: ['x', 'y', 'width', 'height'], properties: Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, { type: 'integer', minimum: 0, maximum: 8192 }])) } },
  },
};

/** No device commands or baseline writes: reports require human assessment. */
async function compareRuns(runner, { beforeId, afterId, masks = [], workspace, requestTarget }) {
  if (!workspace) throw fail('workspace-required');
  if (!Array.isArray(masks) || masks.length > 32 || masks.some(m => !m || Object.keys(m).sort().join(',') !== 'height,width,x,y' || ['x', 'y', 'width', 'height'].some(k => !Number.isInteger(m[k]) || m[k] < 0 || m[k] > 8192) || !m.width || !m.height)) throw fail('compare-invalid-mask');
  const before = runner.get(beforeId, workspace), after = runner.get(afterId, workspace);
  if (!before || !after) throw fail('test-run-not-found');
  if (['building', 'running', 'awaiting-consent'].includes(before.status) || ['building', 'running', 'awaiting-consent'].includes(after.status)) throw fail('compare-run-active');
  if (!requestTarget?.workspaceId || !requestTarget?.path) throw fail('comparison-scope-required');
  const target = run => run.comparisonTarget || run.operationTarget;
  const targets = [target(before), target(after)];
  for (const identity of targets) {
    if (identity?.workspaceId && identity.workspaceId !== requestTarget.workspaceId) throw Object.assign(fail('compare-project-forbidden'), { status: 403 });
  }
  const missingTarget = targets.some(identity => !identity?.workspaceId || !identity?.path);
  const incompatibleTarget = !missingTarget && targets.some(identity => !samePath(identity.path, requestTarget.path) || String(identity.moduleId || '') !== String(requestTarget.moduleId || ''));
  if (missingTarget || incompatibleTarget) return { ok: true, beforeId, afterId, status: 'skipped', reason: missingTarget ? 'compare-target-metadata-missing' : 'compare-target-incompatible', rows: [], requiresReview: true, baselineUpdated: false };
  const sharp = await loadSharp();
  if (!sharp) throw fail('compare-decoder-unavailable');
  const rows = [];
  let imagesCompared = 0;
  for (const key of new Set([...(before.devices || []).map(d => d.key), ...(after.devices || []).map(d => d.key)])) {
    const a = before.devices.find(d => d.key === key), b = after.devices.find(d => d.key === key);
    const shots = new Set([...(a?.artifacts?.screenshots || []), ...(b?.artifacts?.screenshots || [])]);
    if (!shots.size) rows.push({ deviceKey: key, status: 'skipped', reason: b?.reason || a?.reason || 'compare-screenshot-missing' });
    for (const name of shots) {
      const row = { deviceKey: key, name, status: 'skipped', reason: null, execution: { beforeStatus: a?.status || 'missing', afterStatus: b?.status || 'missing', crashes: b?.crashes?.length || 0, anrs: b?.anrs?.length || 0 } };
      rows.push(row);
      if (!a?.artifacts?.screenshots?.includes(name) || !b?.artifacts?.screenshots?.includes(name)) { row.reason = 'compare-screenshot-missing'; continue; }
      const am = a.screenshotMetadata?.[name], bm = b.screenshotMetadata?.[name];
      if (!am || !bm || fields.some(k => am[k] === undefined || am[k] === null || am[k] === '' || bm[k] === undefined || bm[k] === null || bm[k] === '')) { row.reason = 'compare-metadata-missing'; continue; }
      if (before.suite !== after.suite || fields.some(k => k === 'fontScale' ? !Number.isFinite(Number(am[k])) || Number(am[k]) <= 0 || Number(am[k]) !== Number(bm[k]) : am[k] !== bm[k])) { row.reason = 'compare-configuration-incompatible'; continue; }
      Object.assign(row, { configuration: am });
      const af = runner.artifactPath(beforeId, key, name, workspace), bf = runner.artifactPath(afterId, key, name, workspace);
      if (!af || !bf) { row.reason = 'compare-artifact-unavailable'; continue; }
      if (imagesCompared++ >= 32) { row.reason = 'compare-image-limit'; continue; }
      try {
        const ai = await readImage(af, sharp), bi = await readImage(bf, sharp);
        const { width, height, channels } = ai.info;
        if (width !== bi.info.width || height !== bi.info.height || channels !== bi.info.channels) { row.reason = 'compare-dimensions-incompatible'; continue; }
        if (masks.some(m => m.x + m.width > width || m.y + m.height > height)) throw fail('compare-mask-out-of-bounds');
        const { diff, changedPixels, maskedPixels } = await comparePixels(ai.data, bi.data, width, height, masks);
        if (maskedPixels === width * height) throw fail('compare-no-visible-pixels');
        const hash = crypto.createHash('sha256').update(JSON.stringify([beforeId, afterId, key, name, masks])).digest('hex').slice(0, 32);
        const diffName = `screenshots/diff-${hash}.png`;
        // Recheck authorisation after async decoding (retention may have evicted a run).
        if (!runner.artifactPath(afterId, key, name, workspace) || !runner.artifactPath(beforeId, key, name, workspace)) { row.reason = 'compare-artifact-unavailable'; continue; }
        const output = await sharp(diff, { raw: { width, height, channels: 4 } }).png().toBuffer();
        const outputFd = fs.openSync(path.join(path.dirname(bf), path.basename(diffName)), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
        try { fs.writeFileSync(outputFd, output); } finally { fs.closeSync(outputFd); }
        Object.assign(row, { status: changedPixels ? 'changed' : 'equal', reason: null, changedPixels, maskedPixels, comparedPixels: width * height - maskedPixels, before: { runId: beforeId, name }, after: { runId: afterId, name }, diff: { runId: afterId, name: diffName } });
      } catch (error) { row.reason = String(error.code || '').startsWith('compare-') ? error.code : 'compare-decode-failed'; }
    }
  }
  // Reapply the same artifact budget; comparisons do not pin runs or baselines.
  const report = { ok: true, beforeId, afterId, masks, status: rows.some(r => r.status === 'changed') ? 'changed' : rows.length && rows.every(r => r.status === 'equal') ? 'equal' : 'skipped', execution: { beforeStatus: before.status, afterStatus: after.status, crashes: (after.devices || []).reduce((n, d) => n + (d.crashes?.length || 0), 0), anrs: (after.devices || []).reduce((n, d) => n + (d.anrs?.length || 0), 0) }, ...(rows.length ? {} : { reason: 'compare-no-screenshots' }), requiresReview: true, baselineUpdated: false, rows, limitations: ['pixel-differences-require-human-review', 'clipping-and-accessibility-not-proven-by-pixels'] };
  if (runner.recordComparison) runner.recordComparison(afterId, workspace, report);
  else runner.retainArtifacts?.();
  return report;
}

/** One bounded comparison at a time; terminal/chat I/O runs between pixel chunks. */
export async function compareAndroidRuns(runner, input) {
  if (comparisonActive) throw Object.assign(fail('compare-busy'), { status: 409 });
  comparisonActive = true;
  try { return await compareRuns(runner, input); }
  finally { comparisonActive = false; }
}

/** Bounded pixel chunks; inputs are validated PNG RGBA buffers at the caller. */
export async function comparePixels(before, after, width, height, masks) {
  const diff = Buffer.alloc(width * height * 4);
  let changedPixels = 0, maskedPixels = 0;
  for (let offset = 0; offset < width * height; offset += 16384) {
    const end = Math.min(width * height, offset + 16384);
    for (let pixel = offset; pixel < end; pixel++) {
      const x = pixel % width, y = Math.floor(pixel / width), i = pixel * 4;
      if (masks.some(m => x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height)) { maskedPixels++; continue; }
      if (before[i] === after[i] && before[i + 1] === after[i + 1] && before[i + 2] === after[i + 2] && before[i + 3] === after[i + 3]) continue;
      changedPixels++; diff[i] = 255; diff[i + 3] = 255;
    }
    await yieldLoop();
  }
  return { diff, changedPixels, maskedPixels };
}
