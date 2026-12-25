import { randomUUID } from 'node:crypto';
import { AGENT_TRANSPORTS } from '../agent-transport.js';
import { COMMUNICATION_LANGUAGES, UI_LANGUAGES, invalidateCommunicationLanguageCache, resolveCommunicationLanguage } from '../communication-language.js';
import { createDecision } from '../decisions/decision-store.js';
import { msgLang } from '../messages.js';
import { loadSettings, saveSettings } from '../persist/settings.js';
import { assertChatSettingsWriter } from './chat-settings-control.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from './builtin/errors.js';

// Only scalar leaves are exposed. A parent object may contain unrelated secrets.
const bool = { type: 'boolean' };
const fields = new Map();
for (const [key, spec] of Object.entries({
  uiLanguage: { enum: UI_LANGUAGES },
  communicationLanguage: { enum: COMMUNICATION_LANGUAGES },
  defaultNewChatHarness: { enum: [...new Set(['sdk', ...AGENT_TRANSPORTS])], approval: true },
  voiceDictationHint: bool,
  claudeDisableAutoCompact: bool,
  sdkRunIdleTimeoutSeconds: { type: 'integer', minimum: 15, maximum: 86400 },
  restartGraceMs: { type: 'integer', minimum: 20000, maximum: 300000 },
  dictationEngine: { enum: ['browser', 'crejtvoice'], approval: true },
})) fields.set(key, spec);
for (const key of ['debugHttpTiming', 'debugStartup', 'debugApi', 'debugTasks', 'debugOverlay', 'debugUiFreeze',
    'debugRemote', 'sessionSyncEnabled', 'agentTitlePrint', 'sdkRunAutoRecovery', 'claudePromptCaching1h',
    'externalMcpEnabled', 'externalMcpAllowLan', 'serverAudit.enabled', 'uploads.videoEnabled',
    'uploads.retentionEnabled', 'chatAutoArchive.enabled', 'chatAutoArchive.skipFavorites', 'chatAutoArchive.skipUnread']) {
  fields.set(key, { ...bool, approval: true });
}
for (const key of ['uploads.retentionDays', 'uploads.videoMaxMb']) {
  fields.set(key, { type: 'integer', approval: true });
}

function invalid(message) {
  throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, message);
}

function valid(spec, value) {
  if (spec.enum) return spec.enum.includes(value);
  return spec.type === 'integer' ? Number.isSafeInteger(value) : typeof value === spec.type;
}

function read(settings, key) {
  const value = key.split('.').reduce((obj, part) => obj?.[part], settings);
  return valid(fields.get(key), value) ? value : null;
}

async function prepare(key, value) {
  const spec = fields.get(key);
  if (!spec || !valid(spec, value)) invalid('Unknown setting or invalid value. See settings_get.');
  const [root, leaf] = key.split('.');
  if (key === 'communicationLanguage') return value === 'auto' ? undefined : value;
  if (key === 'uiLanguage' || key === 'voiceDictationHint') return value;
  const draft = {};
  // Loading the routes at module startup would import agent providers back into the room kernel.
  const { applySettingsPatch } = await import('../routes/settings-routes.js');
  const result = await applySettingsPatch({ body: { [root]: leaf ? { [leaf]: value } : value } }, draft);
  if (result.error || !result.changed) invalid(result.error?.message || 'Unsupported setting');
  return leaf ? draft[root][leaf] : draft[root];
}

// No await between the comparison and persistence. Preserve unrelated edits, including sibling leaves.
function commit(key, before, normalized) {
  const settings = loadSettings();
  if (read(settings, key) !== before) return { ok: false, reason: 'settings_changed' };
  const [root, leaf] = key.split('.');
  if (leaf) settings[root] = { ...settings[root], [leaf]: normalized };
  else if (normalized === undefined) delete settings[root];
  else settings[root] = normalized;
  saveSettings(settings);
  if (['uiLanguage', 'communicationLanguage'].includes(key)) invalidateCommunicationLanguageCache();
  return { ok: true, key, value: read(settings, key) };
}

export async function runSettingsControl(context, change, deps) {
  await assertChatSettingsWriter(context, deps);
  const settings = loadSettings();
  if (!change) return { settings: Object.fromEntries([...fields].map(([key, spec]) =>
    [key, { approval: false, ...spec, value: read(settings, key) }])) };
  const { key, value } = change;
  const normalized = await prepare(key, value);
  const before = read(settings, key);
  if (before === (normalized ?? null)) return { ok: true, changed: false, key, value: before };
  if (!fields.get(key).approval) return commit(key, before, normalized);
  const lang = resolveCommunicationLanguage();
  const label = msgLang(lang, 'decisions.settingsChange.labels.' + key.replaceAll('.', '_'));
  const t = name => msgLang(lang, 'decisions.settingsChange.' + name, { key: label });
  const show = v => typeof v === 'boolean' ? t(v ? 'on' : 'off') : (v ?? t('unset'));
  const summary = key + '  ' + show(before) + ' → ' + show(value);
  const card = await createDecision(deps.dataDir, {
    kind: 'settings_change', producer: 'settings_set', workspaceFolder: context.workspaceFolder,
    subject: { chatId: context.chatId, updatedAt: new Date().toISOString() },
    dedupeKey: 'settings:' + randomUUID(), proposal: { key, before, value },
    title: t('title'), summary, allowOther: false, onTimeout: 'nothing',
    options: [{ id: 'apply', label: t('apply'), effect: summary },
      { id: 'reject', label: t('reject'), effect: t('keep') }],
  });
  return { pending: true, decision_id: card.id };
}

export async function resolveSettingsChange(card, option) {
  if (option === 'reject') return { ok: true, applied: false };
  const { key, before, value } = card.proposal || {};
  if (option !== 'apply' || card.producer !== 'settings_set' || !fields.get(key)?.approval) {
    return { ok: false, reason: 'invalid_proposal' };
  }
  return commit(key, before, await prepare(key, value));
}
