import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import * as sass from 'sass';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

test('scrollIntoView on a chat card never drags the closed action drawer into view', { timeout: 180_000 }, async () => {
  const css = ['layout/_terminal-panel.scss', 'features/chat/_send-bar-extra.scss', 'features/chat/_sdk-rich-chat.scss']
    .map((file) => sass.compile(fileURLToPath(new URL(`../app_front/css/${file}`, import.meta.url))).css).join('\n');
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl, args }) => {
    const { mountChatMobileOverscrollActions } = await import(new URL('../features/chat/views/chatMobileActions.js', viewUrl));
    const style = document.createElement('style');
    style.textContent = args.css;
    document.head.append(style);
    document.body.innerHTML = `<div id="chat-panel"><div class="chat-tab-pane active">
      <div class="terminal-viewport-wrap" style="height:400px"><div class="sdk-rich-chat-mount" style="height:400px;box-sizing:border-box">
        <div style="height:900px"></div><div id="card" style="height:100px">card</div>
      </div></div></div></div>`;
    const pane = document.querySelector('.chat-tab-pane');
    const wrap = document.querySelector('.terminal-viewport-wrap');
    const container = document.querySelector('.sdk-rich-chat-mount');
    mountChatMobileOverscrollActions({ chat: { id: 'hidden-scroll' }, pane, container, viewportWrap: wrap });
    const drawer = wrap.querySelector('.chat-mobile-overscroll-actions');
    // The chat follows its live end, so it has no room left to centre the last card.
    container.scrollTop = container.scrollHeight;
    await new Promise((resolve) => setTimeout(resolve, 100));
    document.getElementById('card').scrollIntoView({ block: 'center' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    return {
      drawerHeight: drawer.offsetHeight,
      chatScrolled: container.scrollTop > 0,
      wrapScrollTop: wrap.scrollTop,
      visiblePx: wrap.getBoundingClientRect().bottom - drawer.getBoundingClientRect().top,
      open: wrap.classList.contains('chat-mobile-actions-open'),
    };
  }, {
    args: { css }, viewport: { width: 390, height: 844 }, hasTouch: true,
    beforeScenario: async (page) => {
      await page.route('**/features/chat/services/chatDeleteArchive.js', (route) => route.fulfill({
        contentType: 'text/javascript',
        body: 'export const requestArchiveChatConfirmed = () => {}; export const requestDeleteChat = () => {}; export const requestRestoreChat = () => {};',
      }));
    },
  });
  assert.deepEqual(pageErrors, []);
  assert.ok(result.drawerHeight > 0 && result.chatScrolled, JSON.stringify(result));
  assert.equal(result.open, false, JSON.stringify(result));
  assert.equal(result.wrapScrollTop, 0, JSON.stringify(result));
  assert.ok(result.visiblePx <= 0.5, JSON.stringify(result));
});
