import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { PROJECT_PERMISSION_KINDS, projectPermissionPolicy, validProjectChoice } from '../lib/decisions/project-permission-policy.js';
import { requestDecision } from '../lib/decisions/decision-request.js';
import { classifyDecision } from '../lib/decisions/decision-store.js';
import { HUMAN_ONLY_KINDS } from '../lib/decisions/decision-autonomy.js';
import { NEVER_TOKEN_KINDS } from '../lib/decisions/decision-push.js';

for (const kind of PROJECT_PERMISSION_KINDS) {
  test(kind + ' requires its dedicated producer and a human answer', async () => {
    const policy = projectPermissionPolicy(kind);
    assert.ok(Object.isFrozen(policy));
    assert.deepEqual(classifyDecision(kind, { risk: 'low', reversible: true, humanOnly: false }),
      { risk: 'high', reversible: false, humanOnly: true });
    assert.ok(HUMAN_ONLY_KINDS.includes(kind));
    assert.ok(NEVER_TOKEN_KINDS.includes(kind));
    await assert.rejects(requestDecision(dataDir, { kind }), { code: 'OUT_OF_SCOPE' });
    const card = { kind, subject: {}, options: [{ id: policy.actions[0] }, { id: 'cancel' }] };
    assert.ok(validProjectChoice(card, 'cancel', {}));
    assert.ok(validProjectChoice(card, policy.actions[0], {}));
    assert.equal(validProjectChoice(card, '__other__', {}), false);
    assert.equal(validProjectChoice(card, 'restore_send', {}), false);
  });
}

test('unknown or malformed operation names cannot select an adapter', () => {
  for (const kind of ['constructor', '__proto__', 'project_unknown', ['chat_send']]) {
    assert.equal(projectPermissionPolicy(kind), null);
    assert.throws(() => classifyDecision(kind), { code: 'VALIDATION' });
  }
});
