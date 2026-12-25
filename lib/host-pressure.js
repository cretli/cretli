import { readFileSync } from 'node:fs';
import { readEffectiveHostMemory } from './oom-diagnostics.js';
import { isExecutorLaunchGateEnabled } from './executor-launch-gate.js';

export function pressureLevel({ totalBytes, availableBytes, psi, swapRatio }) {
  // Scale down for smaller machines. Occupied swap alone can remain high for days.
  const unit = Math.min(1024 ** 3, totalBytes / 64);
  const free = unit > 0 && availableBytes != null ? availableBytes / unit : Infinity;
  if (free < 6 || psi >= 20) return 3;
  if (free < 10 || psi >= 5) return 2;
  if (free < 16 || psi >= 1 || (swapRatio > 0.95 && psi >= 0.5)) return 1;
  return 0;
}

function read(path) {
  try { return readFileSync(path, 'utf8'); } catch { return ''; }
}

export function samplePressure() {
  const memory = read('/proc/meminfo');
  const swapTotal = Number(memory.match(/SwapTotal:\s+(\d+)/)?.[1] || 0);
  const swapFree = Number(memory.match(/SwapFree:\s+(\d+)/)?.[1] || 0);
  const psi = Number(read('/proc/pressure/memory').match(/full avg10=([\d.]+)/)?.[1] || 0);
  return { ...readEffectiveHostMemory(), psi, swapRatio: swapTotal ? 1 - swapFree / swapTotal : 0 };
}

export function createPressureMonitor(sample = samplePressure, now = Date.now) {
  let level = 0;
  let holdUntil = 0;
  let next = 0;
  let cached;
  return () => {
    const time = now();
    if (cached && time < next) return cached;
    const values = sample();
    const measured = pressureLevel(values);
    if (measured >= level || time >= holdUntil) {
      level = measured;
      holdUntil = time + 15000;
    }
    next = time + 1000;
    return cached = { ...values, level };
  };
}

export const hostPressure = createPressureMonitor();
export function workloadPressure() {
  return isExecutorLaunchGateEnabled() ? hostPressure().level : 0;
}
