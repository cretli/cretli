import fs from 'node:fs';
import { resolveDataPath } from '../runtime-paths.js';
import { writeJsonAtomic } from './atomic-write.js';
import { learningSnapshot, validLearningScope } from '../quick-reply-learning.js';

export function exchangeLearning(body, file = resolveDataPath('quick-reply-learning.json')) {
  const { device, projects } = body || {};
  if (typeof device !== 'string' || !/^[a-f0-9]{32}$/.test(device) || !Array.isArray(projects)
    || projects.length > 256 || projects.some(row => !validLearningScope(row?.scope))
    || JSON.stringify(projects).length > 512000) return null;
  let devices = {};
  try { devices = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const next = projects.map(({ scope, stats }) => ({ scope, stats: learningSnapshot(stats) }));
  if (JSON.stringify(devices[device] || []) !== JSON.stringify(next)) {
    delete devices[device];
    if (next.length) devices[device] = next;
    while (Object.keys(devices).length > 32) delete devices[Object.keys(devices)[0]];
    writeJsonAtomic(file, devices, 'utf8', { compact: true });
  }
  delete devices[device];
  return { ok: true, peers: Object.values(devices).flat() };
}
