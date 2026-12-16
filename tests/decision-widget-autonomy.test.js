import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withDecisionAutonomy } from '../lib/decisions/decision-widget-autonomy.js';
import { DecisionCardHostMixin } from '../app_front/features/decisions/decisionCardHost.js';
import { en } from '../app_front/i18n/en.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-widget-autonomy-'));
try {
  const found = { ok: true, state: 'found', decision: { id: 'dec-1', workspaceFolder: '/ws' } };
  const result = await withDecisionAutonomy(dataDir, found);
  assert.equal(typeof result.autonomy.nextIsControl, 'boolean');
  assert.equal(typeof result.autonomy.gesturesLeft, 'number');
  const missing = { ok: true, state: 'not_found' };
  assert.equal(await withDecisionAutonomy(dataDir, missing), missing);
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}

// A control card opens its details and says why on the first click; the second click queues the answer.
const Host = DecisionCardHostMixin(class { requestUpdate() {} });
const host = new Host();
host.autonomy = { gesturesLeft: 5, nextIsControl: true };
const card = { id: 'dec-1', kind: 'question', revision: 1, options: [{ id: 'a' }] };
host.select(card, 'a');
assert.equal(host.pending.size, 0, 'no countdown before the details are opened');
assert.equal(host.detailId, 'dec-1');
assert.equal(host.notice, en.decisions.controlCard);
host.select(card, 'a');
assert.equal(host.pending.size, 1);
assert.equal(host.notice, '', 'the stale warning is gone while the answer is being sent');
host.queue.undo('dec-1');
