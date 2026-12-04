import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as sass from 'sass';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

test('all status updates reach the composer and hide the duplicate mode-bar status', () => {
  const source = readFileSync(new URL('../app_front/features/chat/services/chatSidebarState.js', import.meta.url), 'utf8');
  const start = source.indexOf('export function renderChatTerminalState(');
  const end = source.indexOf('\nexport function renderChatList(', start);
  const updates = [];
  const chat = {
    id: 'active', model: 'auto', sdkModeBarEl: {},
    pane: { _composerStatus: { update: (meta) => updates.push(meta) } },
  };
  const context = vm.createContext({
    chatRuntime: { activeChatId: 'active' },
    scheduleChatListStateRefresh() {},
    isPendingHarnessSwitch: () => false,
    normalizeModelValue: (value) => value,
    getShowSendFieldEnabled: () => true,
  });
  vm.runInContext(source.slice(start, end).replace('export ', ''), context);
  for (const meta of [
    { tone: 'thinking', label: 'Thinking' },
    { tone: 'active', label: 'Agent working · queue: 2' },
    { tone: 'generating', label: 'Generating' },
    { tone: 'running', label: 'Running' },
    { tone: 'grepping', label: 'Searching' },
    { tone: 'reading', label: 'Reading' },
    { tone: 'editing', label: 'Editing' },
    { tone: 'awaiting', label: 'Needs action' },
    { tone: 'waiting', label: 'Waiting for agents' },
    { tone: 'attention', label: 'Run failed' },
    { tone: 'approval', label: 'Approval required' },
    { tone: 'question', label: 'Question' },
    { tone: 'choice', label: 'Choose an option' },
    { tone: 'textarea', label: 'Waiting for command' },
    { tone: 'connecting', label: 'Connecting' },
    { tone: 'syncing', label: 'Syncing messages' },
    { tone: 'idle', label: 'Ready' },
    { tone: 'finished', label: 'Finished' },
    { tone: 'seen', label: 'Finished and read' },
    { tone: 'disconnected', label: 'Disconnected' },
  ]) {
    context.renderChatTerminalState(chat, meta);
    assert.equal(updates.at(-1), meta);
    assert.equal(chat.sdkModeBarEl.statusTone, meta.tone);
    assert.equal(chat.sdkModeBarEl.statusLabel, meta.label);
    assert.equal(chat.sdkModeBarEl.showStatus, false);
  }
  context.getShowSendFieldEnabled = () => false;
  context.renderChatTerminalState(chat, { tone: 'idle', label: 'Ready' });
  assert.equal(chat.sdkModeBarEl.showStatus, true);
  context.getShowSendFieldEnabled = () => true;
  delete chat.pane._composerStatus;
  context.renderChatTerminalState(chat, { tone: 'idle', label: 'Ready' });
  assert.equal(chat.sdkModeBarEl.showStatus, true);
});

test('the composer status opens the drawer before commands and skills, on mobile and desktop', { timeout: 180_000 }, async () => {
  const css = sass.compileString("@use './tokens'; @use './features/chat/sdk-rich-chat';", {
    loadPaths: [new URL('../app_front/css/', import.meta.url).pathname],
  }).css;
  const { pageErrors } = await runRichViewScenario(async ({ viewUrl, args }) => {
    await import(new URL('../components/ui/cr-bar-button.js', viewUrl));
    await import(new URL('../components/chat/cr-sdk-mode-bar.js', viewUrl));
    const { mountChatMobileOverscrollActions } = await import(new URL('../features/chat/views/chatMobileActions.js', viewUrl));
    const { createChatComposerStatus } = await import(new URL('../features/chat/chatComposerStatus.js', viewUrl));
    const { createSendBar } = await import(new URL('../features/sendBar/views/sendBar.js', viewUrl));
    const { initExtraBarContextPicker } = await import(new URL('../features/sendBar/sendBarContextPicker.js', viewUrl));
    const style = document.createElement('style');
    style.textContent = args + ':root { --cr-control-height: 28px; --cr-toolbar-control-height: 28px; } #chat-panel { height: 480px; } .terminal-viewport-wrap { height: 340px; }';
    document.head.append(style);
    const panel = document.createElement('div');
    panel.id = 'chat-panel';
    panel.className = 'active';
    const pane = document.createElement('div');
    pane.className = 'chat-tab-pane active';
    const wrap = document.createElement('div');
    wrap.className = 'terminal-viewport-wrap';
    const container = document.createElement('div');
    container.className = 'sdk-rich-chat-mount';
    wrap.append(container);
    pane.append(wrap);
    panel.append(pane);
    const modeBar = document.createElement('cr-sdk-mode-bar');
    modeBar.showStatus = false;
    panel.prepend(modeBar);
    document.body.append(panel);
    const extra = document.createElement('div');
    extra.id = 'chat-extra-bar-wrap';
    extra.innerHTML = '<cr-icon-button id="chat-extra-bar-close" aria-label="Close commands and skills"></cr-icon-button><div id="extra-bar-context-picker"></div>';
    document.body.append(extra);
    const chat = { id: 'status-chat', _sdkRichView: { scrollToBottom() {}, isViewportAtBottom: () => true } };
    const drawer = mountChatMobileOverscrollActions({ chat, pane, container, viewportWrap: wrap });
    const sent = [];
    const sendBar = createSendBar({ onSend(text) { sent.push(text); }, showToggleExtra: false, getExtraBarWrap: () => extra });
    pane._sendBar = sendBar;
    initExtraBarContextPicker({ getInputElement: () => sendBar.input });
    const status = createChatComposerStatus(() => drawer.toggle());
    sendBar.root.querySelector('.send-keys-wrap').prepend(status.root);
    pane.append(sendBar.root);
    status.update({ tone: 'thinking', label: 'Thinking' });
    drawer.setStatus({ tone: 'thinking', label: 'Thinking' });
    window.composerFixture = { status, drawer, extra, modeBar, sent, sendBar, viewUrl };
    return null;
  }, {
    args: css,
    viewport: { width: 390, height: 844 }, hasTouch: true,
    beforeScenario: async (page) => {
      await page.route('**/features/chat/services/chatDeleteArchive.js', (route) => route.fulfill({
        contentType: 'text/javascript',
        body: 'export const requestArchiveChatConfirmed = () => {}; export const requestDeleteChat = () => {}; export const requestRestoreChat = () => {};',
      }));
    },
    interact: async (page) => {
      const parity = await page.evaluate(async () => {
        const { modeBar, status } = window.composerFixture;
        const results = [];
        for (const tone of ['active', 'generating', 'running', 'grepping', 'reading', 'thinking', 'editing',
          'awaiting', 'waiting', 'attention', 'approval', 'question', 'choice', 'textarea',
          'connecting', 'syncing', 'disconnected', 'idle', 'finished', 'seen']) {
          const label = `Status: ${tone}`;
          modeBar.statusTone = tone;
          modeBar.statusLabel = label;
          modeBar.showStatus = true;
          status.update({ tone, label });
          await modeBar.updateComplete;
          await status.root.updateComplete;
          results.push({ tone,
            topColor: getComputedStyle(modeBar.shadowRoot.querySelector('.status')).color,
            bottomColor: getComputedStyle(status.root.shadowRoot.querySelector('button')).color,
            label: status.root.querySelector('[role="status"]').textContent,
            hintCount: status.root.querySelectorAll('.chat-composer-status-hint').length,
          });
        }
        modeBar.showStatus = false;
        await modeBar.updateComplete;
        status.update({ tone: 'thinking', label: 'Thinking' });
        return { results, duplicateCount: modeBar.shadowRoot.querySelectorAll('.status, .status-pill').length };
      });
      assert.equal(parity.duplicateCount, 0);
      for (const row of parity.results) {
        assert.equal(row.bottomColor, row.topColor, row.tone);
        assert.equal(row.label, `Status: ${row.tone}`);
        assert.equal(row.hintCount, 0, row.tone);
      }
      assert.equal(await page.locator('.send-keys-toggle-extra-btn').count(), 0);
      assert.equal(await page.locator('.chat-composer-status').getAttribute('data-status-kind'), 'busy');
      const status = page.locator('.chat-composer-status button');
      assert.match(await status.getAttribute('aria-label'), /Thinking/);
      assert.equal(await page.locator('#chat-extra-bar-wrap').evaluate((el) => el.classList.contains('is-visible')), false);
      await status.click();
      const commands = page.locator('[data-chat-action="commands"]');
      await commands.click();
      assert.equal(await page.locator('#chat-extra-bar-wrap').getAttribute('aria-hidden'), 'false');
      assert.equal(await page.locator('.chat-mobile-overscroll-actions').evaluate((el) => el.inert), true);
      await page.locator('#chat-extra-bar-close button').click();
      assert.equal(await page.locator('#chat-extra-bar-wrap').getAttribute('aria-hidden'), 'true');
      await page.evaluate(() => {
        window.composerFixture.status.update({ tone: 'awaiting', label: 'Needs action' });
      });
      assert.equal(await page.locator('.chat-composer-status').getAttribute('data-status-kind'), 'attention');
      await page.setViewportSize({ width: 1280, height: 800 });
      await status.click();
      assert.equal(await commands.isVisible(), true);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.chat-mobile-overscroll-actions').evaluate((el) => el.inert), true);
      await page.evaluate(async () => {
        const { viewUrl, drawer } = window.composerFixture;
        const { setChatQuickRepliesSettings } = await import(new URL('../features/chat/chatQuickReplies.js', viewUrl));
        setChatQuickRepliesSettings({ enabled: true, sendImmediately: true, replies: ['Continue'] });
        drawer.toggle();
      });
      await page.locator('[data-quick-reply="Continue"] button').click();
      assert.deepEqual(await page.evaluate(() => window.composerFixture.sent), ['Continue']);
      assert.equal(await page.evaluate(() => window.composerFixture.sendBar.input.value), '');
      return null;
    },
  });
  assert.deepEqual(pageErrors, []);
});
