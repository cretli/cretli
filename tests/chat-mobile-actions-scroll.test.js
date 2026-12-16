import test from 'node:test';
import assert from 'node:assert/strict';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

test('a touch drag 30–60px above the bottom scrolls content before revealing actions (390×844 Chromium)', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    const { createSdkRichView } = await import(viewUrl);
    const { mountChatMobileOverscrollActions } = await import(new URL('../features/chat/views/chatMobileActions.js', viewUrl));
    const mount = document.getElementById('mount');
    const pane = document.createElement('div');
    pane.className = 'active';
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:relative;height:242px;overflow:hidden';
    mount.before(pane); pane.append(wrap); wrap.append(mount);
    const style = document.createElement('style');
    style.textContent = '.chat-mobile-overscroll-actions { position:absolute;bottom:0;height:60px;width:100% }';
    document.head.append(style);
    const chat = { id: 'touch-pull-up' };
    const rich = createSdkRichView(chat, mount, { appendPlain() {} });
    chat._sdkRichView = rich;
    mountChatMobileOverscrollActions({ chat, pane, container: mount, viewportWrap: wrap });
    const events = [];
    wrap.addEventListener('touchmove', (event) => events.push(event.defaultPrevented));
    await rich.replayHistoryRecords(Array.from({ length: 40 }, (_, i) => ({ kind: 'meta', variant: 'notice', historySeq: i + 1, payload: `notice ${i}` })), { instant: true });
    window.touchFixture = { mount, rich, wrap, events };
    return [];
  }, {
    viewport: { width: 390, height: 844 }, hasTouch: true,
    // Archive dialogs pull in the whole app. Keep this unrelated action boundary inert;
    // the gesture module, rich view, controller and browser scrolling are production code.
    beforeScenario: async (page) => {
      await page.route('**/features/chat/services/chatDeleteArchive.js', (route) => route.fulfill({
        contentType: 'text/javascript',
        body: `const unused = () => { throw new Error('Archive action outside touch test'); };
          export { unused as requestArchiveChatConfirmed, unused as requestDeleteChat, unused as requestRestoreChat };`,
      }));
    },
    interact: async (page) => {
      const session = await page.context().newCDPSession(page);
      const settle = () => page.evaluate(async () => { for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame); });
      await settle();
      const samples = [];
      for (const distance of [30, 60]) {
        const before = await page.evaluate((distance) => {
          const { mount, rich, events } = window.touchFixture;
          mount.scrollTop = mount.scrollHeight - mount.clientHeight - distance;
          events.length = 0;
          return { top: mount.scrollTop, near: rich.isViewportNearBottom(), atBottom: rich.isViewportAtBottom() };
        }, distance);
        await settle();
        await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 150, y: 180 }] });
        for (const y of [174, 168, 162, 156, 150]) {
          await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 150, y }] });
          await page.evaluate(() => new Promise(requestAnimationFrame));
        }
        await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await settle();
        const after = await page.evaluate(() => {
          const { mount, wrap, events } = window.touchFixture;
          return { top: mount.scrollTop, transform: mount.style.transform, opened: wrap.classList.contains('chat-mobile-actions-open'), prevented: [...events] };
        });
        samples.push({ distance, before, after });
      }
      await session.detach();
      const opening = await page.evaluate(async () => {
        const { mount, rich, wrap } = window.touchFixture;
        const max = mount.scrollHeight - mount.clientHeight;
        rich.restoreViewportSnapshot({ following: false, scrollTop: max - 1, readingAnchor: null });
        const followingBefore = rich.getViewportSnapshot().following;
        const touch = (type, y) => {
          const point = new Touch({ identifier: 1, target: mount, clientX: 150, clientY: y });
          mount.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, changedTouches: [point] }));
        };
        touch('touchstart', 180); touch('touchmove', 20); touch('touchend', 20);
        await new Promise((resolve) => setTimeout(resolve, 250));
        return { followingBefore, followingAfter: rich.getViewportSnapshot().following,
          distance: mount.scrollHeight - mount.clientHeight - mount.scrollTop,
          opened: wrap.classList.contains('chat-mobile-actions-open') };
      });
      assert.equal(opening.followingBefore, false);
      assert.equal(opening.followingAfter, true);
      assert.equal(opening.opened, true);
      assert.ok(opening.distance <= 2, JSON.stringify(opening));
      const closing = await page.evaluate(async () => {
        const { mount, rich, wrap } = window.touchFixture;
        mount.scrollTop = mount.scrollHeight - mount.clientHeight - 3;
        await new Promise((resolve) => setTimeout(resolve, 250));
        return { opened: wrap.classList.contains('chat-mobile-actions-open'),
          atBottom: rich.isViewportAtBottom(), transform: mount.style.transform };
      });
      assert.equal(closing.opened, false);
      assert.equal(closing.atBottom, false);
      assert.equal(closing.transform, '');
      // A streaming re-render can remove the touched node mid-drag; its later touch events
      // no longer bubble, yet the drawer must still settle instead of staying half open.
      const detached = await page.evaluate(async () => {
        const { mount, rich, wrap } = window.touchFixture;
        const bar = wrap.querySelector('.chat-mobile-overscroll-actions');
        rich.scrollToBottom({ force: true });
        const results = [];
        for (const endType of ['touchend', 'touchcancel']) {
          const node = document.createElement('div');
          mount.append(node);
          mount.scrollTop = mount.scrollHeight;
          const touch = (type, y) => {
            const point = new Touch({ identifier: 2, target: node, clientX: 150, clientY: y });
            node.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, changedTouches: [point] }));
          };
          touch('touchstart', 180); touch('touchmove', 150);
          const midDrag = bar.style.transform;
          node.remove();
          touch(endType, 150);
          await new Promise((resolve) => setTimeout(resolve, 400));
          results.push({ endType, midDrag, settled: bar.style.transform,
            opened: wrap.classList.contains('chat-mobile-actions-open') });
        }
        return results;
      });
      for (const run of detached) {
        assert.notEqual(run.midDrag, 'translateY(100%)', JSON.stringify(run));
        assert.equal(run.settled, run.opened ? 'translateY(0px)' : 'translateY(100%)', JSON.stringify(run));
      }
      await page.evaluate(() => window.touchFixture.rich.destroy());
      return samples;
    },
  });
  assert.deepEqual(pageErrors, []);
  for (const sample of result) {
    assert.equal(sample.before.near, true, JSON.stringify(sample));
    assert.equal(sample.before.atBottom, false, JSON.stringify(sample));
    assert.ok(sample.after.top > sample.before.top, JSON.stringify(sample));
    assert.equal(sample.after.transform, '', JSON.stringify(sample));
    assert.equal(sample.after.opened, false, JSON.stringify(sample));
    assert.ok(sample.after.prevented.length > 0 && sample.after.prevented.every((prevented) => !prevented), JSON.stringify(sample));
  }
});

test('desktop: wheeling past the bottom opens the drawer, wheeling up closes it, mid-chat wheel scrolls', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    const { createSdkRichView } = await import(viewUrl);
    const { mountChatMobileOverscrollActions } = await import(new URL('../features/chat/views/chatMobileActions.js', viewUrl));
    const mount = document.getElementById('mount');
    const pane = document.createElement('div');
    pane.className = 'active';
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:relative;height:300px;overflow:hidden';
    mount.before(pane); pane.append(wrap); wrap.append(mount);
    const style = document.createElement('style');
    style.textContent = '.chat-mobile-overscroll-actions { position:absolute;bottom:0;height:60px;width:100% }';
    document.head.append(style);
    const chat = { id: 'wheel-pull-up' };
    const rich = createSdkRichView(chat, mount, { appendPlain() {} });
    chat._sdkRichView = rich;
    mountChatMobileOverscrollActions({ chat, pane, container: mount, viewportWrap: wrap });
    await rich.replayHistoryRecords(Array.from({ length: 40 }, (_, i) => ({ kind: 'meta', variant: 'notice', historySeq: i + 1, payload: `notice ${i}` })), { instant: true });
    window.wheelFixture = { mount, rich, wrap };
    return [];
  }, {
    viewport: { width: 1280, height: 800 },
    beforeScenario: async (page) => {
      await page.route('**/features/chat/services/chatDeleteArchive.js', (route) => route.fulfill({
        contentType: 'text/javascript',
        body: `const unused = () => { throw new Error('Archive action outside wheel test'); };
          export { unused as requestArchiveChatConfirmed, unused as requestDeleteChat, unused as requestRestoreChat };`,
      }));
    },
    interact: async (page) => {
      const wait = (ms) => page.waitForTimeout(ms);
      const state = () => page.evaluate(() => {
        const { mount, wrap } = window.wheelFixture;
        return { opened: wrap.classList.contains('chat-mobile-actions-open'), top: mount.scrollTop,
          max: mount.scrollHeight - mount.clientHeight, transform: mount.style.transform };
      });
      const box = await page.evaluate(() => {
        const rect = window.wheelFixture.wrap.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + 80 };
      });
      await page.mouse.move(box.x, box.y);
      // Mid-chat: the wheel scrolls the chat, the drawer stays shut.
      await page.evaluate(() => { const { mount } = window.wheelFixture; mount.scrollTop = 0; });
      await page.mouse.wheel(0, 100);
      await wait(300);
      const midChat = await state();
      // At the bottom: two notches past the end commit the drawer.
      await page.evaluate(() => window.wheelFixture.rich.scrollToBottom({ force: true }));
      await wait(300);
      await page.mouse.wheel(0, 100);
      await page.mouse.wheel(0, 100);
      // Wheel events right after the commit (touchpad momentum) belong to the same gesture.
      await page.mouse.wheel(0, -100);
      await wait(400);
      const opened = await state();
      await page.mouse.wheel(0, -100);
      await wait(400);
      const closed = await state();
      // A short wheel past the bottom springs back without opening.
      await page.mouse.wheel(0, 40);
      await wait(500);
      const springBack = await state();
      await page.evaluate(() => window.wheelFixture.rich.destroy());
      return { midChat, opened, closed, springBack };
    },
  });
  assert.deepEqual(pageErrors, []);
  const { midChat, opened, closed, springBack } = result;
  assert.equal(midChat.opened, false, JSON.stringify(midChat));
  assert.ok(midChat.top > 0, JSON.stringify(midChat));
  assert.equal(opened.opened, true, JSON.stringify(opened));
  assert.notEqual(opened.transform, '', JSON.stringify(opened));
  assert.equal(closed.opened, false, JSON.stringify(closed));
  assert.equal(springBack.opened, false, JSON.stringify(springBack));
  assert.equal(springBack.transform, '', JSON.stringify(springBack));
});

test('quick replies insert literal text into the draft and follow the saved configuration', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    const { mountChatMobileOverscrollActions } = await import(new URL('../features/chat/views/chatMobileActions.js', viewUrl));
    const { setChatQuickRepliesSettings } = await import(new URL('../features/chat/chatQuickReplies.js', viewUrl));
    const pane = document.createElement('div');
    const wrap = document.createElement('div');
    const container = document.createElement('div');
    const input = document.createElement('textarea');
    document.body.append(pane);
    pane.append(wrap, input);
    wrap.append(container);
    let inputs = 0;
    let submits = 0;
    input.addEventListener('input', () => { inputs++; });
    pane._sendBar = { input, focusInput: () => input.focus(), submit: () => { submits++; } };
    setChatQuickRepliesSettings({ enabled: true, replies: ['<b>Literal reply</b>', 'Continue'] });
    mountChatMobileOverscrollActions({ chat: { id: 'quick-reply-chat' }, pane, container, viewportWrap: wrap });
    const row = wrap.querySelector('.chat-mobile-quick-replies');
    const labels = [...row.children].map((button) => button.textContent);
    const noMarkup = row.querySelector('b') === null;
    input.value = 'Existing draft';
    row.firstElementChild.click();
    const inserted = { value: input.value, inputs, submits, focused: document.activeElement === input };
    input.readOnly = true;
    row.lastElementChild.click();
    const readOnlyValue = input.value;
    const refresh = () => wrap.dispatchEvent(new TouchEvent('touchstart', { changedTouches: [] }));
    setChatQuickRepliesSettings({ enabled: false, replies: ['Continue'] });
    refresh();
    const disabledHidden = row.hidden && row.children.length === 0;
    setChatQuickRepliesSettings({ enabled: true, replies: [] });
    refresh();
    const emptyHidden = row.hidden;
    setChatQuickRepliesSettings({ enabled: true, replies: ['New saved reply'] });
    refresh();
    const refreshed = row.textContent;
    input.readOnly = false;
    input.value = 'Draft';
    input.blur();
    setChatQuickRepliesSettings({ enabled: true, sendImmediately: true, replies: ['New saved reply'] });
    row.firstElementChild.click();
    const immediate = { value: input.value, submits, focused: document.activeElement === input };
    input.readOnly = true;
    row.firstElementChild.click();
    return { labels, noMarkup, inserted, readOnlyValue, disabledHidden, emptyHidden, refreshed, immediate, readOnlySubmits: submits };
  }, {
    viewport: { width: 390, height: 844 }, hasTouch: true,
    beforeScenario: async (page) => {
      await page.route('**/features/chat/services/chatDeleteArchive.js', (route) => route.fulfill({
        contentType: 'text/javascript',
        body: 'export const requestArchiveChatConfirmed = () => {}; export const requestDeleteChat = () => {}; export const requestRestoreChat = () => {};',
      }));
    },
  });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result.labels, ['<b>Literal reply</b>', 'Continue']);
  assert.equal(result.noMarkup, true);
  assert.deepEqual(result.inserted, { value: 'Existing draft <b>Literal reply</b>', inputs: 1, submits: 0, focused: true });
  assert.equal(result.readOnlyValue, result.inserted.value);
  assert.equal(result.disabledHidden, true);
  assert.equal(result.emptyHidden, true);
  assert.equal(result.refreshed, 'New saved reply');
  assert.deepEqual(result.immediate, { value: 'Draft New saved reply', submits: 1, focused: false });
  assert.equal(result.readOnlySubmits, 1);
});
