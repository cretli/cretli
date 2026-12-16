// Test-only adapter boundary loaded by the isolated accounts Playwright server.
import { MANAGED_PROFILE_ADAPTERS } from '../../lib/integration-profiles/management.js';
import { ensureLegacyProfile, loadProfileRegistry, saveProfileRegistry } from '../../lib/integration-profiles/registry.js';
import { setClaudeSdkForTests } from '../../lib/claude/claude-sdk.ts';
import os from 'node:os';
import path from 'node:path';

if (!path.resolve(process.env.CRETLI_DATA_DIR || '').startsWith(path.resolve(os.tmpdir()) + path.sep)) {
  throw new Error('Account fixture requires an isolated temporary runtime');
}
process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '1';
MANAGED_PROFILE_ADAPTERS.claude = {
  methods: ['claude-cli-config-dir'],
  capabilities: () => ({ login: true, logout: true, status: true, run: true, models: true }),
  signedIn: profile => ['profile:a', 'profile:b'].includes(profile.id),
};
setClaudeSdkForTests({ query() { throw new Error('Provider runs are forbidden in the account UI fixture'); } });
ensureLegacyProfile('claude');
const registry = loadProfileRegistry();
for (const [id, label] of [['profile:a', 'Work'], ['profile:b', 'Home']]) {
  if (!registry.profiles.some(row => row.id === id)) registry.profiles.push({ id, label, harness: 'claude', authMethod: 'claude-cli-config-dir', status: 'active', isolation: 'profile', identityGeneration: 1 });
}
registry.defaults.claude = 'profile:b';
saveProfileRegistry(registry);
