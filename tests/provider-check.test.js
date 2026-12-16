import test from 'node:test';
import assert from 'node:assert/strict';
import { checkProvider, selectedAccount } from '../app_front/features/settings/models/providerCheck.js';

test('a provider test needs a fresh catalog and rejects stale or fallback rows', async () => {
  for (const id of ['sdk', 'deepseek', 'qwen', 'mimo', 'mistral', 'openrouter', 'codebuddy']) {
    const data = { ok: true, modelsSource: id === 'sdk' ? 'sdk' : 'live', refreshRequested: true, models: [{}] };
    let path;
    assert.equal(await checkProvider(id, null, url => { path = url; return data; }), 'catalogOk');
    assert.match(path, /\?refresh=1$/);
    for (const extra of [{ cached: true }, { stale: true }, { modelsSource: 'fallback' }, { models: [] }, { ok: false }]) {
      assert.equal(await checkProvider(id, null, () => ({ ...data, ...extra })), 'catalogFailed');
    }
  }
  assert.equal(await checkProvider('mimo', null, () => ({ ok: true, models: [{}], modelsSource: 'live' })), 'unconfirmed');
});

test('check the same account as new chat, never the host when the selected profile is unavailable', async () => {
  const profile = { id: 'my-account', harness: 'codex', identityGeneration: 3, isDefault: true, usable: true };
  const listing = { ok: true, enabled: true, adapters: { codex: { managed: true } }, profiles: [profile] };
  assert.equal(selectedAccount(listing, 'codex'), profile);
  const reads = [];
  const read = path => { reads.push(path); return { ok: true, ready: true }; };
  assert.equal(await checkProvider('codex', listing, read), 'localOk');
  profile.usable = false;
  assert.equal(await checkProvider('codex', listing, read), 'accountUnknown');
  assert.equal(await checkProvider('claude', null, read), 'accountUnknown');
  assert.deepEqual(reads, ['/api/codex/status?credentialProfileId=my-account&credentialProfileGeneration=3']);
});

test('service health, local readiness and unverified login are distinct', async () => {
  const read = () => ({ ok: true, ready: true, healthy: true });
  assert.equal(await checkProvider('opencode', null, read), 'serviceOk');
  assert.equal(await checkProvider('zai', null, read), 'localOk');
  assert.equal(await checkProvider('antigravity', null, read), 'unverified');
  assert.equal(await checkProvider('zai', null, () => { throw new Error('offline'); }), 'failed');
});
