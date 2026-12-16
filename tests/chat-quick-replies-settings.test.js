import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';
import {
  QUICK_REPLY_AI_MAX_COUNT,
  getChatQuickRepliesAiSettings,
  getChatQuickRepliesSettings,
  isValidChatQuickRepliesPatch,
  mergeChatQuickRepliesSettings,
  resolveEffectiveAiQuickReplySettings,
} from '../lib/chat-quick-replies.js';

test('AI settings: an old object without the new fields gets the stage-2 defaults', () => {
  const old = getChatQuickRepliesAiSettings({ enabled: true, provider: 'openrouter', model: 'fast', learnFromHistory: true });
  assert.deepEqual(old, {
    enabled: true,
    provider: 'openrouter',
    model: 'fast',
    learnFromHistory: true,
    summaryMode: 'on_title_change',
    layout: 'rows',
    modes: 'auto',
    count: 4,
    form: 'chip',
    tone: 'mine',
    fixTypos: true,
    context: 'tail',
    customInstructions: '',
    actions: {
      enabled: false,
      types: ['run_skill', 'open_skill', 'update_docs', 'update_skill', 'create_todo', 'archive_chat', 'restart_server', 'integrate_todo'],
      includeSkillCatalog: true,
    },
    workspaceAi: {},
  });
  // learnFromHistory: false picks the neutral tone by default; an explicit tone wins.
  assert.equal(getChatQuickRepliesAiSettings({ learnFromHistory: false }).tone, 'neutral');
  assert.equal(getChatQuickRepliesAiSettings({ learnFromHistory: false, tone: 'concise' }).tone, 'concise');
  assert.equal(getChatQuickRepliesSettings({}).aiSuggestions.layout, 'rows');
  assert.equal(QUICK_REPLY_AI_MAX_COUNT, 6);
  // Garbage in stored settings normalizes to defaults instead of breaking the reader.
  const junk = getChatQuickRepliesAiSettings({
    layout: 'grid', modes: ['nope'], count: 9.5, form: 'essay', tone: 'loud', context: 'all', customInstructions: 42,
    workspaceAi: { 'ws-1': { modes: [] }, 'ws-2': 'x', '': { modes: ['idea'] }, 'ws-3': { modes: ['idea', 'idea', 'bad'] } },
  });
  assert.deepEqual(
    [junk.layout, junk.modes, junk.count, junk.form, junk.tone, junk.context, junk.customInstructions],
    ['rows', 'auto', 4, 'chip', 'mine', 'tail', ''],
  );
  assert.deepEqual(junk.workspaceAi, { 'ws-1': { modes: 'auto' }, 'ws-3': { modes: ['idea'] } });
  assert.equal(getChatQuickRepliesAiSettings({ count: 12 }).count, 6);
  assert.equal(getChatQuickRepliesAiSettings({ customInstructions: 'x'.repeat(900) }).customInstructions.length, 500);
});

test('AI settings: patch validation rejects bad values', () => {
  const ok = (aiSuggestions) => isValidChatQuickRepliesPatch({ aiSuggestions });
  assert.equal(ok({ layout: 'single', modes: 'auto', count: 2, form: 'prompt', tone: 'concise', context: 'tailSummary', customInstructions: '' }), true);
  assert.equal(ok({ modes: ['answer', 'question'], count: 6, layout: 'staticOnly', context: 'last', tone: 'neutral', form: 'chip' }), true);
  assert.equal(ok({ count: 1 }), false);
  assert.equal(ok({ count: 7 }), false);
  assert.equal(ok({ count: 3.5 }), false);
  assert.equal(ok({ count: '4' }), false);
  assert.equal(ok({ modes: ['answer', 'shout'] }), false, 'unknown mode');
  assert.equal(ok({ modes: [] }), false, 'empty modes list');
  assert.equal(ok({ modes: ['next', 'next'] }), false);
  assert.equal(ok({ modes: 'manual' }), false);
  assert.equal(ok({ customInstructions: 'x'.repeat(501) }), false, 'instructions over 500 characters');
  assert.equal(ok({ customInstructions: 'x'.repeat(500) }), true);
  assert.equal(ok({ layout: 'grid' }), false);
  assert.equal(ok({ form: 'essay' }), false);
  assert.equal(ok({ tone: 'loud' }), false);
  assert.equal(ok({ context: 'everything' }), false);
  assert.equal(ok({ workspaceAi: { 'ws-1': { modes: ['idea'], customInstructions: 'Hi' }, 'ws-2': null } }), true);
  assert.equal(ok({ workspaceAi: { 'ws-1': { modes: [] } } }), false);
  assert.equal(ok({ workspaceAi: { 'ws-1': { customInstructions: 'x'.repeat(501) } } }), false);
  assert.equal(ok({ workspaceAi: { 'ws-1': { count: 3 } } }), false, 'only modes and instructions can be overridden');
  assert.equal(ok({ workspaceAi: { '': { modes: ['idea'] } } }), false);
  assert.equal(ok({ workspaceAi: [] }), false);
  const tooMany = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`ws-${i}`, { modes: ['idea'] }]));
  assert.equal(ok({ workspaceAi: tooMany }), false);
});

test('AI settings: workspaceAi merges per workspace and overrides only modes and instructions', () => {
  const current = getChatQuickRepliesSettings({
    chatQuickReplies: {
      aiSuggestions: {
        enabled: true, count: 5, customInstructions: 'Global', modes: ['next'],
        workspaceAi: { 'ws-1': { modes: ['idea'] }, 'ws-2': { customInstructions: 'Two' } },
      },
    },
  });
  const merged = mergeChatQuickRepliesSettings(current, {
    aiSuggestions: {
      tone: 'concise',
      workspaceAi: { 'ws-1': { modes: ['verify'], customInstructions: 'One' }, 'ws-2': null, 'ws-3': { modes: 'auto' } },
    },
  });
  assert.equal(merged.aiSuggestions.tone, 'concise');
  assert.equal(merged.aiSuggestions.count, 5, 'fields missing from the patch are kept');
  assert.deepEqual(merged.aiSuggestions.workspaceAi, {
    'ws-1': { modes: ['verify'], customInstructions: 'One' },
    'ws-3': { modes: 'auto' },
  });
  // A patch without workspaceAi keeps the existing overrides.
  const kept = mergeChatQuickRepliesSettings(merged, { aiSuggestions: { count: 3 } });
  assert.deepEqual(kept.aiSuggestions.workspaceAi, merged.aiSuggestions.workspaceAi);
  assert.equal(kept.aiSuggestions.count, 3);

  const ws1 = resolveEffectiveAiQuickReplySettings(merged.aiSuggestions, { workspaceId: 'ws-1' });
  assert.deepEqual([ws1.modes, ws1.customInstructions, ws1.count, ws1.workspaceKey], [['verify'], 'One', 5, 'ws-1']);
  assert.equal(Object.hasOwn(ws1, 'workspaceAi'), false);
  // ws-3 overrides only the modes; instructions stay global.
  const ws3 = resolveEffectiveAiQuickReplySettings(merged.aiSuggestions, { workspaceFolder: 'ws-3' });
  assert.deepEqual([ws3.modes, ws3.customInstructions], ['auto', 'Global']);
  const none = resolveEffectiveAiQuickReplySettings(merged.aiSuggestions, { workspaceId: 'unknown' });
  assert.deepEqual([none.modes, none.customInstructions, none.workspaceKey], [['next'], 'Global', '']);
});

test('AI settings: actions normalize, validate and merge per field', () => {
  const ALL = ['run_skill', 'open_skill', 'update_docs', 'update_skill', 'create_todo', 'archive_chat', 'restart_server', 'integrate_todo'];
  // Off by default; junk types fall back to all types in canonical order.
  assert.deepEqual(getChatQuickRepliesAiSettings({}).actions, { enabled: false, types: ALL, includeSkillCatalog: true });
  assert.deepEqual(
    getChatQuickRepliesAiSettings({ actions: { enabled: true, types: ['create_todo', 'bogus', 'run_skill'], includeSkillCatalog: false } }).actions,
    { enabled: true, types: ['run_skill', 'create_todo'], includeSkillCatalog: false },
  );
  assert.deepEqual(getChatQuickRepliesAiSettings({ actions: { types: [] } }).actions.types, ALL);
  assert.deepEqual(getChatQuickRepliesAiSettings({ actions: 'on' }).actions.enabled, false);

  const ok = (actions) => isValidChatQuickRepliesPatch({ aiSuggestions: { actions } });
  assert.equal(ok({ enabled: true, types: ['run_skill', 'update_docs'], includeSkillCatalog: false }), true);
  assert.equal(ok({ enabled: 'yes' }), false);
  assert.equal(ok({ includeSkillCatalog: 1 }), false);
  assert.equal(ok({ types: [] }), false, 'empty type list');
  assert.equal(ok({ types: ['run_skill', 'run_skill'] }), false, 'duplicate type');
  assert.equal(ok({ types: ['run_command'] }), false, 'unknown type');
  assert.equal(ok({ execute: true }), false, 'unknown key');
  assert.equal(ok([]), false);

  const current = getChatQuickRepliesSettings({ chatQuickReplies: { aiSuggestions: { actions: { enabled: true, types: ['update_docs'] } } } });
  const merged = mergeChatQuickRepliesSettings(current, { aiSuggestions: { actions: { includeSkillCatalog: false } } });
  assert.deepEqual(merged.aiSuggestions.actions, { enabled: true, types: ['update_docs'], includeSkillCatalog: false });
  const untouched = mergeChatQuickRepliesSettings(merged, { aiSuggestions: { count: 3 } });
  assert.deepEqual(untouched.aiSuggestions.actions, merged.aiSuggestions.actions, 'a patch without actions keeps them');
  // The workspace override never touches actions.
  assert.deepEqual(resolveEffectiveAiQuickReplySettings(merged.aiSuggestions, 'ws-x').actions, merged.aiSuggestions.actions);
});

test('quick reply editor saves shadow textarea edits, resets defaults and reports save failures', { timeout: 180_000 }, async () => {
  const shell = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const section = shell.match(/<section[^>]*data-settings-tab="chat-quick-replies"[\s\S]*?<\/section>/)[0];
  const footer = shell.match(/<div class="cr-page-footer"[^>]*data-settings-footer-for="chat-quick-replies"[\s\S]*?<\/div>/)[0].replace(' hidden', '');
  const { pageErrors } = await runRichViewScenario(async ({ viewUrl, args }) => {
    for (const component of ['cr-bar-button', 'cr-bar-textarea', 'cr-bar-select', 'cr-searchable-select', 'cr-checkbox']) {
      await import(new URL(`../components/ui/${component}.js`, viewUrl));
    }
    document.body.innerHTML = args;
    const { initChatQuickRepliesSettings } = await import(new URL('../features/settings/chatQuickRepliesSettings.js', viewUrl));
    initChatQuickRepliesSettings();
    return null;
  }, {
    args: section + footer,
    beforeScenario: async (page) => {
      await page.route('**/core/api/index.js', (route) => route.fulfill({
        contentType: 'text/javascript',
        body: `
          window.quickReplySaves = [];
          export async function getSettings() { return { ok: true, chatQuickReplies: { enabled: true, replies: null } }; }
          export async function patchSettings(patch) {
            window.quickReplySaves.push(patch);
            if (window.failQuickReplySave) throw new Error('save_failed');
            return { ok: true, ...patch };
          }
        `,
      }));
    },
    interact: async (page) => {
      const textarea = page.locator('#chat-quick-replies-input textarea');
      const save = page.locator('#chat-quick-replies-save button');
      const status = page.locator('#chat-quick-replies-status');
      const sendImmediately = page.locator('#chat-quick-replies-send-immediately input');
      assert.equal(await sendImmediately.isChecked(), false);
      assert.match(await textarea.inputValue(), /Continue/);
      await textarea.fill('Custom reply\nAnother reply');
      await sendImmediately.check();
      await save.click();
      await page.waitForFunction(() => document.getElementById('chat-quick-replies-status').dataset.tone === 'success');
      assert.deepEqual(await page.evaluate(() => window.quickReplySaves.at(-1)), {
        chatQuickReplies: {
          enabled: true,
          sendImmediately: true,
          replies: ['Custom reply', 'Another reply'],
          aiSuggestions: {
            enabled: false,
            learnFromHistory: true,
            summaryMode: 'on_title_change',
            provider: 'inherit',
            model: '',
            layout: 'rows',
            count: 4,
            form: 'chip',
            tone: 'mine',
            fixTypos: true,
            context: 'tail',
            modes: 'auto',
            customInstructions: '',
            actions: {
              enabled: false,
              types: ['run_skill', 'open_skill', 'update_docs', 'update_skill', 'create_todo', 'archive_chat', 'restart_server', 'integrate_todo'],
              includeSkillCatalog: true,
            },
          },
        },
      });
      await page.locator('#chat-quick-replies-reset button').click();
      assert.match(await textarea.inputValue(), /Continue/);
      await save.click();
      await page.waitForFunction(() => document.getElementById('chat-quick-replies-status').dataset.tone === 'success');
      assert.equal(await page.evaluate(() => window.quickReplySaves.at(-1).chatQuickReplies.replies), null);
      assert.equal(await sendImmediately.isChecked(), true);
      await sendImmediately.uncheck();
      await save.click();
      await page.waitForFunction(() => document.getElementById('chat-quick-replies-status').dataset.tone === 'success');
      assert.equal(await page.evaluate(() => window.quickReplySaves.at(-1).chatQuickReplies.sendImmediately), false);
      await textarea.fill('Unsaved draft');
      await page.evaluate(() => { window.failQuickReplySave = true; });
      await save.click();
      await page.waitForFunction(() => document.getElementById('chat-quick-replies-status').dataset.tone === 'error');
      assert.match(await status.textContent(), /Could not save/);
      assert.equal(await textarea.inputValue(), 'Unsaved draft');
      assert.equal(await save.isEnabled(), true);
      return null;
    },
  });
  assert.deepEqual(pageErrors, []);
});

test('AI provider selector renders two-line localized descriptions and quick-replies warning copy', { timeout: 180_000 }, async () => {
  const shell = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const section = shell.match(/<section[^>]*data-settings-tab="chat-quick-replies"[\s\S]*?<\/section>/)[0];
  const footer = shell.match(/<div class="cr-page-footer"[^>]*data-settings-footer-for="chat-quick-replies"[\s\S]*?<\/div>/)[0].replace(' hidden', '');
  const { pageErrors } = await runRichViewScenario(async ({ viewUrl, args }) => {
    for (const component of ['cr-bar-button', 'cr-bar-textarea', 'cr-bar-select', 'cr-searchable-select', 'cr-checkbox']) {
      await import(new URL(`../components/ui/${component}.js`, viewUrl));
    }
    document.body.innerHTML = args;
    const { initChatQuickRepliesSettings } = await import(new URL('../features/settings/chatQuickRepliesSettings.js', viewUrl));
    initChatQuickRepliesSettings();
    return null;
  }, {
    args: section + footer,
    beforeScenario: async (page) => {
      await page.route('**/core/api/index.js', (route) => route.fulfill({
        contentType: 'text/javascript',
        body: `
          export async function getSettings() {
            return {
              ok: true,
              chatQuickReplies: {
                enabled: true,
                replies: null,
                aiSuggestions: { enabled: true, learnFromHistory: true, provider: 'auto', model: '' },
              },
            };
          }
          export async function patchSettings(patch) { return { ok: true, ...patch }; }
        `,
      }));
      await page.route('**/api/settings/auto-title/providers?httpOnly=true', (route) => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          providers: [
            { id: 'openrouter', label: 'OpenRouter', available: false, reason: 'harness_disabled', reasonText: 'harness disabled in Settings', defaultModel: '', models: [] },
            { id: 'codex', label: 'Codex (ChatGPT plan)', available: false, reason: 'http_only', reasonText: 'completion assessment requires an HTTP API provider', defaultModel: '', models: [] },
          ],
          effective: { provider: '', model: '', reason: 'none_available', message: 'no provider available' },
        }),
      }));
    },
    interact: async (page) => {
      const warning = page.locator('#chat-quick-replies-ai-warning');
      await warning.waitFor({ state: 'visible' });
      const warningText = await warning.textContent();
      assert.match(warningText, /AI suggestions/);
      assert.doesNotMatch(warningText, /assessment/i);

      await page.locator('#chat-quick-replies-ai-provider button.trigger').click();
      const descriptions = await page.locator('.cr-bar-select-item-desc').allTextContents();
      assert.equal(descriptions.length, 2);
      assert.match(descriptions[0], /harness disabled in Settings/);
      assert.match(descriptions[1], /runs on a subscription; suggestions need an API key/);
      assert.doesNotMatch(descriptions[1], /assessment/i);
      return null;
    },
  });
  assert.deepEqual(pageErrors, []);
});

test('AI suggestion settings card saves layout, kinds, count, form, tone, context, instructions and a workspace override', { timeout: 180_000 }, async () => {
  const shell = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const section = shell.match(/<section[^>]*data-settings-tab="chat-quick-replies"[\s\S]*?<\/section>/)[0];
  const footer = shell.match(/<div class="cr-page-footer"[^>]*data-settings-footer-for="chat-quick-replies"[\s\S]*?<\/div>/)[0].replace(' hidden', '');
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl, args }) => {
    for (const component of ['cr-bar-button', 'cr-bar-textarea', 'cr-bar-select', 'cr-searchable-select', 'cr-checkbox']) {
      await import(new URL(`../components/ui/${component}.js`, viewUrl));
    }
    document.body.innerHTML = args;
    const { initChatQuickRepliesSettings } = await import(new URL('../features/settings/chatQuickRepliesSettings.js', viewUrl));
    initChatQuickRepliesSettings();
    return null;
  }, {
    args: section + footer,
    beforeScenario: async (page) => {
      await page.route('**/core/api/index.js', (route) => route.fulfill({
        contentType: 'text/javascript',
        body: `
          import { getChatQuickRepliesSettings, mergeChatQuickRepliesSettings } from '../../../lib/chat-quick-replies.js';
          window.quickReplySaves = [];
          // Same merge as the server route, so a save answers with the full stored settings.
          let stored = getChatQuickRepliesSettings({ chatQuickReplies: { enabled: true, replies: null, aiSuggestions: {
            enabled: true, learnFromHistory: false, customInstructions: 'Global prefs',
            workspaceAi: { 'ws-b': { modes: ['idea'], customInstructions: 'B prefs' } },
          } } });
          export async function getSettings() { return { ok: true, chatQuickReplies: stored }; }
          export async function patchSettings(patch) {
            window.quickReplySaves.push(patch);
            stored = mergeChatQuickRepliesSettings(stored, patch.chatQuickReplies);
            return { ok: true, chatQuickReplies: stored };
          }
        `,
      }));
      await page.route('**/api/workspaces', (route) => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ workspaces: [{ id: 'ws-a', label: 'Alpha' }, { id: 'ws-b', label: 'Beta' }] }),
      }));
    },
    interact: async (page) => {
      const save = page.locator('#chat-quick-replies-save button');
      const status = page.locator('#chat-quick-replies-status');
      const lastSave = () => page.evaluate(() => window.quickReplySaves.at(-1).chatQuickReplies.aiSuggestions);
      const pick = async (id, value) => page.evaluate(([selId, v]) => {
        const sel = document.getElementById(selId);
        sel.value = v;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }, [id, value]);
      await page.locator('#chat-quick-replies-ai-settings').waitFor();
      await page.waitForFunction(() => !document.getElementById('chat-quick-replies-save').disabled);
      const initial = await page.evaluate(() => ({
        legacyLearnHidden: document.getElementById('chat-quick-replies-ai-learn').closest('.cr-check-group').hidden,
        tone: document.getElementById('chat-quick-replies-ai-tone').value,
        layout: document.getElementById('chat-quick-replies-ai-layout').value,
        count: document.getElementById('chat-quick-replies-ai-count').value,
        auto: document.getElementById('chat-quick-replies-ai-modes-auto').checked,
        ideaDisabled: document.getElementById('chat-quick-replies-ai-mode-idea').disabled,
        wsGroupHidden: document.getElementById('chat-quick-replies-ai-ws-group').hidden,
        actionsEnabled: document.getElementById('chat-quick-replies-ai-actions-enabled').checked,
        actionTypeDisabled: document.getElementById('chat-quick-replies-ai-action-run_skill').disabled,
        actionTypesChecked: [...document.querySelectorAll('[data-ai-action]')].filter((el) => el.checked).length,
        catalog: document.getElementById('chat-quick-replies-ai-actions-catalog').checked,
      }));

      // Global scope: change every field.
      await pick('chat-quick-replies-ai-layout', 'single');
      await pick('chat-quick-replies-ai-count', '6');
      await pick('chat-quick-replies-ai-form', 'prompt');
      await pick('chat-quick-replies-ai-tone', 'mine');
      await pick('chat-quick-replies-ai-context', 'tailSummary');
      await page.locator('#chat-quick-replies-ai-modes-auto input').uncheck();
      // No kind picked: saving is refused with a message.
      await save.click();
      const noKindsMessage = await status.textContent();
      const savesAfterRefusal = await page.evaluate(() => window.quickReplySaves.length);
      await page.locator('#chat-quick-replies-ai-mode-verify input').check();
      await page.locator('#chat-quick-replies-ai-mode-next input').check();
      await page.locator('#chat-quick-replies-ai-instructions textarea').fill('Always offer tests');
      // Actions on with no type ticked: refused; then two types and no skill catalog.
      await page.locator('#chat-quick-replies-ai-actions-enabled input').check();
      const actionTypeEnabledAfter = await page.evaluate(() => !document.getElementById('chat-quick-replies-ai-action-run_skill').disabled);
      for (const type of ['run_skill', 'open_skill', 'update_docs', 'update_skill', 'create_todo', 'archive_chat', 'restart_server', 'integrate_todo']) {
        await page.locator(`#chat-quick-replies-ai-action-${type} input`).uncheck();
      }
      await save.click();
      const noActionTypesMessage = await status.textContent();
      const savesAfterActionRefusal = await page.evaluate(() => window.quickReplySaves.length);
      await page.locator('#chat-quick-replies-ai-action-run_skill input').check();
      await page.locator('#chat-quick-replies-ai-action-update_docs input').check();
      await page.locator('#chat-quick-replies-ai-actions-catalog input').uncheck();
      await save.click();
      await page.waitForFunction(() => document.getElementById('chat-quick-replies-status').dataset.tone === 'success');
      const globalSave = await lastSave();

      // Workspace scope with an existing override (ws-b), then a new override for ws-a.
      await pick('chat-quick-replies-scope', 'ws-b');
      const wsB = await page.evaluate(() => ({
        groupHidden: document.getElementById('chat-quick-replies-ai-ws-group').hidden,
        override: document.getElementById('chat-quick-replies-ai-ws-override').checked,
        idea: document.getElementById('chat-quick-replies-ai-mode-idea').checked,
        instructions: document.getElementById('chat-quick-replies-ai-instructions').value,
      }));
      await page.locator('#chat-quick-replies-ai-ws-override input').uncheck();
      await save.click();
      await page.waitForFunction(() => document.getElementById('chat-quick-replies-status').dataset.tone === 'success');
      const wsBRemoved = await lastSave();
      await pick('chat-quick-replies-scope', 'ws-a');
      const wsALockedBefore = await page.evaluate(() => document.getElementById('chat-quick-replies-ai-instructions').disabled);
      await page.locator('#chat-quick-replies-ai-ws-override input').check();
      await page.locator('#chat-quick-replies-ai-modes-auto input').check();
      await page.locator('#chat-quick-replies-ai-instructions textarea').fill('Alpha prefs');
      await save.click();
      await page.waitForFunction(() => document.getElementById('chat-quick-replies-status').dataset.tone === 'success');
      const wsASave = await lastSave();
      return { initial, actionTypeEnabledAfter, noActionTypesMessage, savesAfterActionRefusal, noKindsMessage, savesAfterRefusal, globalSave, wsB, wsBRemoved, wsALockedBefore, wsASave };
    },
  });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result.initial, {
    legacyLearnHidden: true, tone: 'neutral', layout: 'rows', count: '4', auto: true, ideaDisabled: true, wsGroupHidden: true,
    actionsEnabled: false, actionTypeDisabled: true, actionTypesChecked: 8, catalog: true,
  });
  assert.equal(result.actionTypeEnabledAfter, true, 'turning actions on unlocks the type boxes');
  assert.match(result.noActionTypesMessage, /at least one action type/);
  assert.equal(result.savesAfterActionRefusal, 0);
  assert.match(result.noKindsMessage, /at least one suggestion kind/);
  assert.equal(result.savesAfterRefusal, 0);
  assert.deepEqual(result.globalSave, {
    enabled: true,
    learnFromHistory: true,
    summaryMode: 'on_title_change',
    provider: 'inherit',
    model: '',
    layout: 'single',
    count: 6,
    form: 'prompt',
    tone: 'mine',
    fixTypos: true,
    context: 'tailSummary',
    modes: ['next', 'verify'],
    customInstructions: 'Always offer tests',
    actions: { enabled: true, types: ['run_skill', 'update_docs'], includeSkillCatalog: false },
  });
  assert.deepEqual(result.wsB, { groupHidden: false, override: true, idea: true, instructions: 'B prefs' });
  assert.deepEqual(result.wsBRemoved.workspaceAi, { 'ws-b': null });
  assert.equal(Object.hasOwn(result.wsBRemoved, 'modes'), false, 'a workspace save leaves the global kinds alone');
  assert.equal(result.wsALockedBefore, true);
  assert.deepEqual(result.wsASave.workspaceAi, { 'ws-a': { modes: 'auto', customInstructions: 'Alpha prefs' } });
});
