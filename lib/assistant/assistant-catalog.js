/** Models and Claude accounts the phone assistant (Crejt AI) may choose from. */
import { readClaudeLoginEmail } from '../claude/claude-login-email.js';
import { listClaudeModels } from '../claude/claude-models.ts';
import { listProfileViews } from '../integration-profiles/management.js';

/** Id of the login of this computer in the API; companion-devices.js stores it as an empty string. */
export const HOST_ACCOUNT = 'host';
const FAMILIES = ['sonnet', 'opus', 'fable', 'haiku'];
const VERSIONS_PER_FAMILY = 2;
/** Any Claude model name; an unknown one is refused by Claude. A long-context variant can cost extra, so no brackets. */
const MODEL_ID = /^claude\/([a-z0-9][a-z0-9.-]{0,63})$/;

/** @param {unknown} id @returns {string} the model name for Claude Code, or '' */
export function assistantModelName(id) {
  return MODEL_ID.exec(typeof id === 'string' ? id : '')?.[1] || '';
}

/** The two newest versions of each family. @param {{ id: string }[]} models */
export function pickAssistantModels(models) {
  const rows = models.flatMap(({ id }) => {
    const match = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?$/.exec(id);
    return match ? [{ id, family: match[1], major: Number(match[2]), minor: Number(match[3] || 0) }] : [];
  });
  return FAMILIES.flatMap((family) => rows.filter((row) => row.family === family)
    .sort((a, b) => b.major - a.major || b.minor - a.minor)
    .slice(0, VERSIONS_PER_FAMILY)
    .map((row) => ({
      id: `claude/${row.id}`,
      label: `Claude ${family[0].toUpperCase()}${family.slice(1)} ${row.major}${row.minor ? `.${row.minor}` : ''}`,
    })));
}

export async function listAssistantModels() {
  return pickAssistantModels((await listClaudeModels()).models);
}

/**
 * The accounts of [profileIds] that can be used now, named by their address.
 * @param {string[]} profileIds
 */
export async function listAssistantAccounts(profileIds) {
  const { enabled, profiles } = listProfileViews();
  const accounts = [];
  for (const profileId of profileIds) {
    if (!profileId) {
      accounts.push({ id: HOST_ACCOUNT, label: await readClaudeLoginEmail() || 'Claude' });
      continue;
    }
    const row = enabled && profiles.find((profile) => profile.id === profileId && profile.harness === 'claude' && profile.usable);
    if (row) accounts.push({ id: profileId, label: row.label || 'Claude' });
  }
  return accounts;
}
