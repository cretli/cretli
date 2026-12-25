import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { pairCompanionPhone, rememberCompanionForgotten } from '../app_front/core/mobileCompanion.js';

function setup(status) {
  const calls = [], values = new Map();
  return {
    calls,
    storage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) },
    bridge: { companionStatus: async () => status(), pairCompanion: async (code) => { calls.push(code); } },
    fetchImpl: async (url, init) => { calls.push(`${init.method} ${url}`); return { ok: true, json: async () => ({ ok: true, code: 'code-1' }) }; },
  };
}

test('an unpaired signed-in phone pairs itself once', async () => {
  let paired = false;
  const env = setup(() => ({ paired }));
  assert.equal(await pairCompanionPhone(env.bridge, env), true);
  assert.deepEqual(env.calls, ['POST /api/companion/pairing-codes', 'code-1']);
  paired = true;
  assert.equal(await pairCompanionPhone(env.bridge, env), false);
  assert.equal(env.calls.length, 2);
});

test('a phone the user forgot, or whose access was revoked, does not pair itself', async () => {
  const env = setup(() => ({ paired: false }));
  rememberCompanionForgotten(true, env.storage);
  assert.equal(await pairCompanionPhone(env.bridge, env), false);
  rememberCompanionForgotten(false, env.storage);
  assert.equal(await pairCompanionPhone(env.bridge, env), true);

  const revoked = setup(() => { throw new Error('companion-token-invalid'); });
  await assert.rejects(pairCompanionPhone(revoked.bridge, revoked));
  assert.deepEqual(revoked.calls, []);
});
