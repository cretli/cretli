import './helpers/isolated-data-dir.js';
import './helpers/stub-style-imports.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

test('a shortened decision marker follows socket updates for its canonical ID in the same chat', async (t) => {
  const prior = { window: globalThis.window, HTMLElement: globalThis.HTMLElement, fetch: globalThis.fetch };
  t.after(() => Object.assign(globalThis, prior));
  globalThis.HTMLElement = /** @type {any} */ (class {});
  globalThis.window = /** @type {any} */ (Object.assign(new EventTarget(), {
    location: { href: 'http://localhost/', origin: 'http://localhost' },
  }));
  const { CrChatWidget } = await import('../app_front/features/chat/widgets/cr-chat-widget.js');
  const id = 'aaaaaaaa-0000-4000-8000-0123456789ab';
  const chatId = 'local-chat';
  const host = new CrChatWidget();
  host.chatId = chatId;
  host.widgetId = id.slice(0, 25) + id.slice(29);
  let state = 'live';
  let reads = 0;
  globalThis.fetch = async () => {
    reads++;
    return Response.json({ item: { id, chatId, type: 'decision', state, props: { decision_id: 'sample' } } });
  };
  const loaded = () => new Promise((resolve) => {
    window.addEventListener('cr-chat-widget-loaded', (event) => resolve(event.detail.widgetId), { once: true });
  });
  const changed = (chat, widgetId) => window.dispatchEvent(new CustomEvent('cr-chat-widget-changed', {
    detail: { chatId: chat, widgetId },
  }));
  const first = loaded();
  host._startLoading();
  assert.equal(await first, id);
  assert.equal(host.item.state, 'live');
  state = 'done';
  changed('other-chat', id);
  changed(chatId, 'other-card');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  const next = loaded();
  changed(chatId, id);
  assert.equal(await next, id);
  assert.equal(host.item.state, 'done');
  assert.equal(reads, 2);
});
