import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readSupervisorOutsideView } from '../lib/server-health/server-stall-watchdog.js';

test('the supervisor view is used only for this process and only when taken during the stall', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-outside-view-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'supervisor-stall-latest.json');
  const startedAt = '2026-12-13T09:19:52.959Z';
  const detectedAt = '2026-12-13T09:25:14.119Z';
  const write = (row) => fs.writeFileSync(file, JSON.stringify({ childPid: 42, summary: 'stall-snapshot main=S/futex_wait_queue', ...row }));
  const read = () => readSupervisorOutsideView({ file, pid: 42, startedAt, detectedAt });

  assert.equal(read(), '', 'missing file');
  write({ at: '2026-12-13T09:20:08.000Z' });
  assert.equal(read(), 'stall-snapshot main=S/futex_wait_queue');
  write({ at: '2026-12-13T09:19:10.000Z' });
  assert.equal(read(), 'stall-snapshot main=S/futex_wait_queue', 'within the lead before the stall start');
  write({ at: '2026-12-13T09:10:00.000Z' });
  assert.equal(read(), '', 'an earlier episode');
  write({ at: '2026-12-13T09:26:00.000Z' });
  assert.equal(read(), '', 'after detection');
  write({ at: '2026-12-13T09:20:08.000Z', childPid: 7 });
  assert.equal(read(), '', 'another server process');
  fs.writeFileSync(file, '{not json');
  assert.equal(read(), '');
});
