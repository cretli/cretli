import { html, nothing, render } from 'lit';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';

import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-bar-input.js';
import { readBarInputLiveValue } from '../../components/ui/read-bar-input-live-value.js';

/** Keep credentials out of widget props, templates and chat events. */
export function mountApiAccess(root, { tab }) {
  const claude = tab === 'anthropic';
  if (!claude && tab !== 'openai') return () => {};
  const provider = claude ? 'claude-api' : 'openai';
  const model = claude ? 'claude-haiku-5-5' : 'gpt-4o-mini';
  const label = claude ? 'Claude API' : 'OpenAI';
  const prefix = claude ? 'claudeApiKey' : 'openaiApiKey';
  const keys = claude ? 'https://platform.claude.com/settings/keys' : 'https://platform.openai.com/api-keys';
  const balance = claude ? 'https://platform.claude.com/spending/billing' : 'https://platform.openai.com/settings/organization/billing/overview';
  const controller = new AbortController();
  let fromEnv = false;
  let busy = false;
  let message = '';
  let failed = false;

  function paint() {
    render(html`<div class="cr-form">
      <p class="cr-hint">${t(claude ? 'settings.apiCardClaude' : 'settings.apiCardOpenAi')}</p>
      <div><a href=${keys} target="_blank" rel="noopener noreferrer">${t('settings.apiCardKeys')}</a>
        · <a href=${balance} target="_blank" rel="noopener noreferrer">${t(claude ? 'settings.accessClaudeBalance' : 'settings.accessOpenAiBalance')}</a></div>
      ${fromEnv ? html`<p class="cr-hint">${t('settings.apiCardEnv')}</p>` : html`
        <cr-bar-input type="password" autocomplete="new-password" ?disabled=${busy}
          placeholder=${t('settings.apiCardInput', { provider: label })}
          @paste=${event => event.stopPropagation()} @keydown=${event => event.stopPropagation()}></cr-bar-input>
        <cr-bar-button variant="primary" data-save-key ?disabled=${busy} @click=${() => check('save')}>${t('settings.apiCardSave')}</cr-bar-button>
      `}
      <p class="cr-hint">${t('settings.apiCardTestHint', { model })}</p>
      <div class="cr-status ${failed ? 'is-error' : ''}" role="status">${message}</div>
      <div class="cr-row">
        <cr-bar-button ?disabled=${busy} @click=${() => check('refresh')}>${t('settings.apiCardReload')}</cr-bar-button>
        <cr-bar-button data-test-key ?disabled=${busy} @click=${() => check('test')}>${t('settings.apiCardTest')}</cr-bar-button>
        <cr-bar-button @click=${() => navigateSpa({ panel: 'settings', settingsTab: 'chat-quick-replies' }, { explicit: true })}>${t('quickReplies.title')}</cr-bar-button>
      </div>
    </div>`, root);
  }

  async function check(action) {
    if (busy || controller.signal.aborted) return;
    const saving = action === 'save';
    const test = action === 'test';
    const input = root.querySelector('cr-bar-input');
    const value = readBarInputLiveValue(input).trim();
    if (saving || (test && value)) {
      const valid = !/\s/.test(value) && value.length >= 19 && (claude
        ? value.startsWith('sk-ant-api')
        : value.startsWith('sk-') && !/^sk-(ant-|or-v1-)/.test(value));
      if (!saving || !valid || fromEnv) {
        failed = true;
        message = t(saving ? 'settings.apiCardInvalid' : 'settings.apiCardUnsaved');
        paint();
        return;
      }
    }
    busy = true;
    failed = false;
    message = t(saving ? 'common.saving' : test ? 'settings.autoTitleTesting' : 'common.loading');
    paint();
    try {
      const options = { cache: /** @type {const} */ ('no-store'), signal: controller.signal };
      const response = await cretliApiFetch('/api/settings', saving ? {
        ...options, method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [prefix]: value }),
      } : options);
      if (!response.ok) throw new Error();
      const state = await response.json();
      if (!state?.ok) throw new Error();
      fromEnv = !!state[prefix + 'FromEnv'];
      if (saving) {
        input.value = '';
        input.shadowRoot.querySelector('input').value = '';
        if (state.harnessStatus) window.dispatchEvent(new CustomEvent('cretli-harness-status', { detail: state.harnessStatus }));
      }
      if (!state[prefix + 'Effective']) {
        failed = true;
        message = t(state.openaiApiKeyInvalidFormat && !claude ? 'lanSettings.openaiKeyInvalidFormat' : 'settings.apiCardMissing');
        return;
      }
      if (!test) {
        message = fromEnv ? '' : t('settings.apiCardStored');
        return;
      }
      const result = await cretliApiFetch('/api/settings/auto-title/test', {
        ...options, method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, model, httpOnly: true }),
      });
      if (!result.ok) throw new Error();
      const data = await result.json();
      if (data.ok && data.provider === provider) {
        message = t('settings.apiCardOk', { model: data.model || model });
      } else {
        failed = true;
        const code = /\bHTTP (401|403|429)\b/.exec(String(data.error))?.[1];
        const key = code === '401' ? 'quickReplies.aiAuthError'
          : code === '403' ? 'quickReplies.aiForbidden'
          : code === '429' ? 'settings.apiCardLimit' : 'settings.apiCardFailed';
        message = t(key, { provider: `${label} (${code})` });
      }
    } catch {
      failed = true;
      message = t(saving ? 'lanSettings.saveError' : 'settings.apiCardFailed');
    } finally {
      busy = false;
      if (!controller.signal.aborted) paint();
    }
  }
  void check('refresh');
  return () => { controller.abort(); render(nothing, root); };
}
