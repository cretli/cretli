import { readdir, readFile } from 'node:fs/promises';
import { loadavg, availableParallelism } from 'node:os';
import { hostPressure } from '../host-pressure.js';
import { getAndroidGradleQueue } from '../android/gradle-queue.js';

let pending;
let expires = 0;

// Aggregate RSS by executable name without exposing command lines, paths or PIDs.
async function processGroups() {
  const sums = new Map();
  const ids = (await readdir('/proc').catch(() => [])).filter(id => /^\d+$/.test(id));
  for (let i = 0; i < ids.length; i += 16) {
    await Promise.all(ids.slice(i, i + 16).map(async id => {
      const status = await readFile(`/proc/${id}/status`, 'utf8').catch(() => '');
      if (Number(status.match(/^Uid:\s+(\d+)/m)?.[1]) !== process.getuid?.()) return;
      const name = status.match(/^Name:\s+(.+)/m)?.[1];
      const rss = Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1]);
      if (name && rss) sums.set(name, (sums.get(name) || 0) + rss);
    }));
  }
  return [...sums].sort((a, b) => b[1] - a[1]).slice(0, 5);
}

export async function resourceSnapshot(details = false) {
  const { active, queued, maxConcurrency } = getAndroidGradleQueue().stats();
  if (details && (!pending || Date.now() >= expires)) {
    expires = Date.now() + 30000;
    pending = processGroups();
  }
  return { ...hostPressure(), active, queued, maxConcurrency, load: loadavg()[0], cores: availableParallelism(),
    groups: details ? await pending : undefined };
}
