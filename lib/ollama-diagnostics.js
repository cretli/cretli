import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const samples = new Map();
let successful = 0;
let averageMs = 0;
let replyModel;
const replyTimes = [];

export function ollamaResponseStats() {
  const stats = { successful, averageMs: successful ? Math.round(averageMs) : null };
  if (replyTimes.length === 20) {
    const mean = values => values.reduce((sum, n) => sum + n, 0) / values.length;
    const before = mean(replyTimes.slice(0, 10));
    const after = mean(replyTimes.slice(10));
    if (after >= before * 1.5 && after - before >= 1000) {
      return { ...stats, slowdown: { before: Math.round(before), after: Math.round(after) } };
    }
  }
  return stats;
}

// Keep only bounded numeric aggregates. Prompts, answers and exception text stay out.
export function recordOllamaCall(model, ms, errorCode = '', feature = '') {
  if (!errorCode && Number.isFinite(ms) && ms >= 0) {
    if (feature === 'quick-replies') {
      if (model !== replyModel) replyTimes.length = 0;
      replyModel = model;
      replyTimes.push(ms);
      if (replyTimes.length > 20) replyTimes.shift();
    }
    successful++;
    averageMs += (ms - averageMs) / successful;
  }
  const prior = samples.get(model);
  const next = {
    calls: (prior?.calls || 0) + 1,
    failures: (prior?.failures || 0) + Number(Boolean(errorCode)),
    lastError: errorCode || prior?.lastError || '',
    lastMs: Math.round(ms),
    lastAt: Date.now(),
    failed: Boolean(errorCode),
  };
  samples.delete(model);
  samples.set(model, next);
  if (samples.size > 32) samples.delete(samples.keys().next().value);
}

export function parseGpuUsage(output) {
  return output.trim().split(/\r?\n/).flatMap((line) => {
    if (!/^\s*\d+,\s*\d+,\s*\d+\s*$/.test(line)) return [];
    const [percent, usedMiB, totalMiB] = line.split(',').map(Number);
    return percent <= 100 && usedMiB <= totalMiB && totalMiB > 0 ? [{ percent, usedMiB, totalMiB }] : [];
  });
}

let gpuRead;
function readGpuUsage() {
  // Coalesce simultaneous requests from multiple settings panels.
  if (!gpuRead) {
    gpuRead = run('nvidia-smi', ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 2000, maxBuffer: 16384, windowsHide: true })
      .then(({ stdout }) => parseGpuUsage(stdout))
      .catch(() => [])
      .finally(() => { gpuRead = null; });
  }
  return gpuRead;
}

export async function ollamaDiagnostics(model) {
  const [runtime, gpus] = await Promise.all([
    fetch('http://127.0.0.1:11434/api/ps', { redirect: 'error', signal: AbortSignal.timeout(1800) })
      .then((response) => response.ok ? response.json() : null).catch(() => null),
    readGpuUsage(),
  ]);
  return {
    model,
    online: Array.isArray(runtime?.models),
    loaded: Array.isArray(runtime?.models) && runtime.models.some((row) => row?.name === model),
    stats: samples.get(model) || null,
    gpus,
  };
}
