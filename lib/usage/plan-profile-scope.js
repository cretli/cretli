/** Profile identity for plan readings and their local reservation/cache keys. */
export function planProfileFields(source) {
  const profile = source?.credentialProfile || source || {};
  const id = String(profile.credentialProfileId || profile.id || '').trim();
  if (!id) return {};
  return {
    credentialProfileId: id,
    credentialProfileGeneration: Number(profile.credentialProfileGeneration || profile.identityGeneration) || 1,
    authMethod: String(profile.authMethod || ''),
    accountId: String(profile.accountId || ''),
  };
}

export function planProfileKey(source) {
  const p = planProfileFields(source);
  return p.credentialProfileId ? JSON.stringify([p.credentialProfileId, p.credentialProfileGeneration, p.accountId, p.authMethod]) : '';
}

/** Legacy readings never supply a managed profile's percentage or forecast. */
export function planRowAppliesToProfile(row, source) {
  const query = planProfileFields(source);
  const stored = planProfileFields(row);
  if (!query.credentialProfileId || query.credentialProfileId.startsWith('legacy:')) {
    return !stored.credentialProfileId || stored.credentialProfileId.startsWith('legacy:');
  }
  if (!stored.credentialProfileId || stored.authMethod !== query.authMethod) return false;
  if (stored.credentialProfileId === query.credentialProfileId) return planProfileKey(stored) === planProfileKey(query);
  return Boolean(query.accountId && stored.accountId === query.accountId);
}

export function filterPlanRowsForProfiles(rows, profiles) {
  return (Array.isArray(rows) ? rows : []).filter((row) => planRowAppliesToProfile(row, profiles?.[row.harness]));
}
