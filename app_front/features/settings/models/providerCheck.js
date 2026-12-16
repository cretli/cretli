import { accountRequestFields, defaultAccountValue, isManagedHarness, profilesOfHarness } from '../../accounts/accountsModel.js';

const catalogs = new Set(['sdk', 'deepseek', 'mimo', 'qwen', 'mistral', 'openrouter', 'codebuddy']);

export function hasConnectionCheck(id) {
  return catalogs.has(id) || id === 'opencode';
}

export function selectedAccount(listing, id) {
  if (!listing?.enabled || !isManagedHarness(listing, id)) return null;
  const value = defaultAccountValue(listing, id);
  return profilesOfHarness(listing, id).find(profile => profile.id === value && profile.status !== 'archived') || null;
}

/** Never treat a cached catalog or a local sign-in as a successful remote check. */
export async function checkProvider(id, listing, read) {
  try {
    if (catalogs.has(id)) {
      const path = id === 'sdk' ? '/api/agent-sdk' : `/api/${id}/models`;
      const data = await read(path + '?refresh=1');
      if (!data?.ok || data.cached || data.stale || !data.models?.length
        || data.modelsSource !== (id === 'sdk' ? 'sdk' : 'live')) return 'catalogFailed';
      if (!data.refreshRequested && !['openrouter', 'codebuddy'].includes(id)) return 'unconfirmed';
      return 'catalogOk';
    }
    if (id === 'opencode') {
      const data = await read('/api/opencode/status');
      return data?.ok && data.healthy === true ? 'serviceOk' : 'serviceFailed';
    }
    if (!['claude', 'codex', 'zai', 'antigravity'].includes(id)) return 'failed';
    let query = '';
    if (id === 'claude' || id === 'codex') {
      if (!listing?.ok) return 'accountUnknown';
      if (listing.enabled && isManagedHarness(listing, id)) {
        const profile = selectedAccount(listing, id);
        if (!profile?.usable) return 'accountUnknown';
        const fields = accountRequestFields({ listing, harness: id, value: profile.id });
        query = '?' + new URLSearchParams(Object.entries(fields).map(([k, v]) => [k, String(v)]));
      }
    }
    const data = await read(`/api/${id}/status${query}`);
    if (!data?.ok) return 'failed';
    if (!data.ready) return 'incomplete';
    return id === 'antigravity' ? 'unverified' : 'localOk';
  } catch {
    return 'failed';
  }
}
