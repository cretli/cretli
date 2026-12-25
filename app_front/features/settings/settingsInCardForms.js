/**
 * Settings forms that save from a button inside their own card (not from the
 * footer). The unsaved-changes guard needs to know which controls each button
 * writes, so auto-saving neighbours in the same section are left alone.
 */
import { listHarnessSettingsSchemas } from './models/harnessSettingsSchemas.js';

/**
 * @typedef {{
 *   id: string,
 *   save: string,
 *   ids?: string[],
 *   scope?: string,
 *   match?: (control: Element) => boolean,
 *   key?: string,
 *   reset?: string,
 * }} InCardForm
 */

/** @param {string} save button id @param {string[]} ids control ids the button writes */
const fields = (save, ids) => ({ id: save, save: `#${save}`, ids });

/**
 * Controls `readWatcherForm` puts into the policy. An allowlist, because the
 * same root also holds action inputs (claim chat, findings hash) and filters.
 */
const WATCHER_POLICY_IDS = new Set([
  'max-parallel', 'max-parallel-ceiling', 'max-parallel-worktree', 'max-parallel-project', 'max-cycles',
  'proactive-planning', 'proactive-max-day', 'proactive-max-parallel', 'proactive-min-body',
  'max-failures', 'max-findings', 'cooldown', 'backoff-base', 'backoff-cap',
  'require-plan', 'review-gate-mode', 'review-gate-independent', 'review-gate-attempts',
  'phase-plan', 'phase-review', 'phase-implement', 'phase-integrate',
  'quiet-enabled', 'quiet-start', 'quiet-end', 'orch-harness', 'orch-model',
  'auto-integrate', 'auto-integrate-per-hour', 'auto-integrate-failures', 'auto-restart',
  'scout-enabled', 'duplicate-review', 'feedback-triage', 'feedback-limit', 'feedback-cooldown',
  'scout-max-parallel', 'scout-max-per-day', 'scout-interval', 'scout-autocreate',
].map((name) => `watcher-${name}`));

/** The Scout profile editor keeps its own draft. */
function isWatcherPolicyControl(control) {
  if (control.closest('#watcher-scout-editor')) return false;
  return WATCHER_POLICY_IDS.has(control.id)
    || ['watcher-mode', 'watcher-plan-scope'].includes(control.getAttribute('name') || '')
    || ['data-pick-role', 'data-harness', 'data-scout-harness', 'data-scout-category']
      .some((name) => control.hasAttribute(name));
}

/** @param {...string} names */
const withAttribute = (...names) => (control) => names.some((name) => control.hasAttribute(name));

/** @type {InCardForm[]} */
const FORMS = [
  { id: 'watcher-policy', save: '#watcher-save', reset: '#watcher-reset', scope: '#settings-watcher-root', match: isWatcherPolicyControl },
  { id: 'wakeup-kind', save: '[data-wakeup-kind-save]', scope: '[data-wakeup-kind]', key: 'data-wakeup-kind', match: withAttribute('data-wakeup-field') },
  { id: 'mcp-server', save: '#mcp-form-save', reset: '#mcp-form-cancel', scope: '#mcp-form' },
  {
    id: 'model-roles',
    save: '#harness-model-role-config-save',
    reset: '#harness-model-role-config-reset',
    scope: '#harness-model-role-config-section',
    // Not the add-rule inputs or the override fields: those have their own actions.
    match: withAttribute('data-pattern', 'data-priority', 'data-field'),
  },
  { id: 'voice-passphrase', save: '[data-voice-authority-save]', match: withAttribute('data-voice-authority-passphrase') },
  fields('default-new-chat-harness-save-btn', ['default-new-chat-harness-select']),
  fields('cursor-api-key-save-btn', ['cursor-api-key-input']),
  fields('claude-api-key-save-btn', ['claude-api-key-input']),
  fields('claude-cache-save-btn', [
    'claude-autocompact-pct-input', 'claude-prompt-caching-1h-checkbox',
    'claude-disable-auto-compact-checkbox', 'claude-prompt-suggestion-enabled-checkbox',
  ]),
  fields('codex-api-key-save-btn', ['codex-api-key-input']),
  fields('openrouter-api-key-save-btn', ['openrouter-api-key-input']),
  fields('openai-api-key-save-btn', ['openai-api-key-input']),
  fields('gemini-api-key-save-btn', ['gemini-api-key-input']),
  fields('azure-speech-save-btn', ['azure-speech-key-input', 'azure-speech-region-input']),
  fields('sdk-idle-timeout-save-btn', ['sdk-idle-timeout-seconds-input']),
  fields('sdk-custom-system-prompt-save-btn', ['sdk-custom-system-prompt-enabled', 'sdk-custom-system-prompt-text']),
  fields('antigravity-bin-save', ['antigravity-bin']),
  fields('zai-sdk-key-save', ['zai-sdk-provider', 'zai-sdk-api-key']),
  fields('mimo-key-save', ['mimo-api-key']),
  fields('mimo-base-url-save', ['mimo-base-url']),
  fields('approval-advisor-save-btn', [
    'approval-advisor-enabled-checkbox', 'approval-advisor-protocol-select', 'approval-advisor-risk-scope-select',
    'approval-advisor-send-sensitive-command-checkbox', 'approval-advisor-endpoint-input',
    'approval-advisor-model-input', 'approval-advisor-min-probability-input', 'approval-advisor-timeout-input',
    'approval-advisor-quota-input', 'approval-advisor-edit-daily-limit-input',
  ]),
  fields('approval-advisor-api-key-save-btn', ['approval-advisor-api-key-input']),
  fields('browser-policy-self-origin-save', [
    'browser-policy-private-network', 'browser-policy-insecure-tls',
    'browser-policy-self-origin', 'browser-policy-external-browser', 'browser-policy-claude-chrome',
    'browser-policy-cretli-chrome-ext', 'browser-policy-desktop-control', 'browser-policy-desktop-apps',
  ]),
  fields('browser-cdp-save', [
    'browser-default-mode', 'browser-cdp-url', 'browser-cdp-allowlist', 'browser-cdp-native-network',
    'browser-calm-pace-mode', 'browser-cdp-max-sessions',
  ]),
  fields('usage-resume-save', [
    'usage-resume-enabled', 'usage-resume-allow-premium', 'usage-resume-delegations', 'usage-resume-margin',
    'usage-resume-jitter', 'usage-resume-catch-up', 'usage-resume-max-chain', 'usage-resume-max-per-tick',
  ]),
  fields('usage-settings-save', [
    'usage-retention-days', 'usage-claude-retention-days', 'usage-alert-plan-limit', 'usage-alert-plan-threshold',
    'usage-alert-plan-unused', 'usage-alert-unused-threshold', 'usage-offers-feed-url',
    'usage-alert-lockout', 'usage-alert-budget', 'usage-budget-daily', 'usage-budget-monthly',
    'usage-resume-advice-enabled', 'usage-resume-advice-min-tokens',
  ]),
];

/** @type {{ size: number, forms: InCardForm[] }} schemas are only ever added */
const schemaCache = { size: -1, forms: [] };

/** Harness key and text fields are described by their settings schemas. */
function schemaForms() {
  const schemas = listHarnessSettingsSchemas();
  if (schemaCache.size === schemas.length) return schemaCache.forms;
  schemaCache.size = schemas.length;
  schemaCache.forms = schemas.flatMap((schema) => [
    ...(schema.ui?.secrets || []).map((secret) => fields(`${secret.prefix}-save-btn`, [`${secret.prefix}-input`])),
    ...(schema.ui?.texts || []).map((text) => fields(text.saveBtnId, [text.inputId])),
  ]);
  return schemaCache.forms;
}

/** @param {InCardForm} form @param {Element} element */
function qualifiedId(form, element) {
  return form.key ? `${form.id}:${element.closest(form.scope || '')?.getAttribute(form.key) || ''}` : form.id;
}

/** @param {Element} control @returns {string} form id, or '' for a control no in-card button writes */
export function inCardFormOfControl(control) {
  const form = [...FORMS, ...schemaForms()].find((candidate) => {
    if (candidate.match) return (!candidate.scope || !!control.closest(candidate.scope)) && candidate.match(control);
    if (candidate.ids) return candidate.ids.includes(control.id);
    return !!control.closest(candidate.scope || '');
  });
  return form ? qualifiedId(form, control) : '';
}

/**
 * @param {Element} button
 * @returns {{ id: string, reset: boolean } | null} the form a save or reset button belongs to
 */
export function inCardFormOfButton(button) {
  for (const form of [...FORMS, ...schemaForms()]) {
    if (button.matches(form.save)) return { id: qualifiedId(form, button), reset: false };
    if (form.reset && button.matches(form.reset)) return { id: qualifiedId(form, button), reset: true };
  }
  return null;
}
