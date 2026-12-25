import { test, expect } from '@playwright/test';

/**
 * Scripted server with one deduplicating create: a repeated operationId returns
 * the same chat. `hold` keeps POST /api/chats open until `release()`.
 */
test.use({ actionTimeout: 5000 });

async function open(page, { flag = true, create = true } = {}) {
  const server = {
    scope: { status: 200, id: 's' }, holdScope: false, creates: [], messages: [], chats: new Map(), hold: false, refuseFirstRun: false, releases: [] };
  server.release = () => { server.hold = false; server.holdScope = false; server.releases.splice(0).forEach((resolve) => resolve()); };
  await page.addInitScript((enabled) => {
    if (enabled.flag) localStorage.setItem('cretli-chat-outbox-send', '1');
    if (!enabled.create) localStorage.setItem('cretli-chat-outbox-create', '0');
  }, { flag, create });
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (url.pathname === '/api/chat-operations/scope') {
      if (server.holdScope) await new Promise((resolve) => server.releases.push(resolve));
      if (server.scope.status !== 200) return route.fulfill({ status: server.scope.status, json: {} }).catch(() => {});
      return route.fulfill({ json: { scopeId: server.scope.id, installationId: 'i', version: 1, messageTransports: ['claude'] } }).catch(() => {});
    }
    if (url.pathname.startsWith('/api/chat-operations/')) {
      return route.fulfill({ status: 404, json: { code: 'operation_not_found' } });
    }
    if (url.pathname === '/api/chats' && method === 'GET') {
      return route.fulfill({ json: { ok: true, chats: [...server.chats.values()] } });
    }
    if (url.pathname === '/api/chats') {
      const body = route.request().postDataJSON();
      server.creates.push(body);
      if (server.hold) await new Promise((resolve) => server.releases.push(resolve));
      if (!body.operationId) return route.fulfill({ json: { ok: true, chat: { id: 'direct', title: 'Direct' } } });
      const chat = server.chats.get(body.operationId)
        || { id: `chat-${server.chats.size + 1}`, title: 'Server chat', agentTransport: 'claude' };
      server.chats.set(body.operationId, chat);
      const refused = server.refuseFirstRun && Boolean(body.initialMessage);
      return route.fulfill({
        json: {
          ok: true,
          chat,
          operation: {
            operationId: body.operationId,
            state: refused ? 'rejected' : 'accepted',
            errorCode: refused ? 'initial_message_not_sent' : '',
            chatId: chat.id,
          },
        },
      }).catch(() => {});
    }
    if (url.pathname.endsWith('/messages')) {
      const body = route.request().postDataJSON();
      server.messages.push({ chatId: url.pathname.split('/')[3], ...body });
      return route.fulfill({
        json: { ok: true, operation: { operationId: body.operationId, state: 'accepted', chatId: url.pathname.split('/')[3] } },
      });
    }
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/create.html');
  await ready(page);
  return server;
}

const ready = (page) => page.waitForFunction(() => window.__create?.ready === true);
const state = (page) => page.evaluate(() => ({
  chats: window.__create.chats(), active: window.__create.active(), sockets: window.__create.sockets,
}));
const create = (page, options) => page.evaluate((o) => window.__create.create(o), options);
const localPane = (page) => page.locator('.chat-local-pane');
const composer = (page) => localPane(page).locator('.send-keys-input');
const barRows = (page) => page.locator('.chat-tab-pane.active cr-chat-outbox-bar li');

test('opted out: creation posts directly and shows no local chat', async ({ page }) => {
  const server = await open(page, { flag: false, create: false });
  server.hold = true;
  await create(page, { message: 'hello' });
  await expect.poll(() => server.creates.length).toBe(1);
  expect(server.creates[0].operationId).toBeUndefined();
  expect((await state(page)).chats).toEqual([]);
  server.release();
  await expect.poll(async () => (await state(page)).active).toBe('direct');
});

test('create with a message: local view without socket, then one server chat', async ({ page }) => {
  const server = await open(page);
  server.hold = true;
  await create(page, { message: 'first message' });
  await expect(barRows(page)).toContainText('first message');
  const before = await state(page);
  expect(before.chats).toHaveLength(1);
  expect(before.chats[0].id).toMatch(/^local:/);
  expect(before.active).toBe(before.chats[0].id);
  expect(before.sockets).toEqual([]);
  expect(await page.evaluate(() => window.__create.modalText())).toBe('');
  await composer(page).fill('unsent draft');
  await composer(page).focus();
  server.release();
  await expect.poll(async () => (await state(page)).chats.map((c) => c.id)).toEqual(['chat-1']);
  await expect.poll(async () => (await state(page)).active).toBe('chat-1');
  await expect(localPane(page)).toHaveCount(0);
  await expect(page.locator('.chat-tab-pane.active textarea')).toHaveValue('unsent draft');
  await expect(page.locator('.chat-tab-pane.active textarea')).toBeFocused();
  expect(server.creates).toHaveLength(1);
  expect(server.creates[0].initialMessage).toBe('first message');
  expect(server.messages).toEqual([]);
});

test('the local chat shows the whole message as a transcript card with its state', async ({ page }) => {
  const server = await open(page);
  server.hold = true;
  const message = `🎙 ${'A long dictated message that must not be cut. '.repeat(8)}\nSecond line`;
  await page.setViewportSize({ width: 390, height: 800 });
  await create(page, { message });
  const card = barRows(page);
  await expect(card.locator('.body')).toContainText('Second line');
  await expect(card.locator('.body')).not.toContainText('🎙');
  await expect(card.locator('.dictated')).toBeVisible();
  await expect(card.locator('.status')).toHaveText('Creating the chat…');
  await expect(card.locator('.spinner')).toBeVisible();
  expect(await card.locator('.body').evaluate((el) => el.scrollWidth <= el.clientWidth && el.clientHeight > 60)).toBe(true);
  server.release();
});

test('create without a message: one chat and no leftover entry', async ({ page }) => {
  const server = await open(page);
  server.hold = true;
  await create(page);
  await expect(localPane(page)).toBeVisible();
  server.release();
  await expect.poll(async () => (await state(page)).chats.map((c) => c.id)).toEqual(['chat-1']);
  await expect.poll(async () => (await page.evaluate(() => window.__create.rows())).length).toBe(0);
  expect(server.creates).toHaveLength(1);
});

test('background create: confirmation does not move the user', async ({ page }) => {
  const server = await open(page);
  await page.evaluate(() => window.__create.addOtherChat());
  server.hold = true;
  await create(page, { message: 'in background', open: false });
  await expect.poll(async () => (await state(page)).chats.length).toBe(2);
  expect((await state(page)).active).toBe('other');
  server.release();
  await expect.poll(async () => (await state(page)).chats.map((c) => c.id)).toEqual(['other', 'chat-1']);
  expect((await state(page)).active).toBe('other');
  expect((await state(page)).sockets).toEqual(['other']);
});

test('leaving the local chat before confirmation keeps the user where they went', async ({ page }) => {
  const server = await open(page);
  server.hold = true;
  await create(page, { message: 'go on' });
  await expect(localPane(page)).toBeVisible();
  await composer(page).fill('kept for later');
  await page.evaluate(() => window.__create.addOtherChat());
  server.release();
  await expect.poll(async () => (await state(page)).chats.map((c) => c.id)).toEqual(['other', 'chat-1']);
  expect((await state(page)).active).toBe('other');
  expect(await page.evaluate(() => window.__create.draft('chat-1'))).toBe('kept for later');
});

test('refresh before confirmation: same intent, one chat, view and draft come back', async ({ page }) => {
  const server = await open(page);
  server.hold = true;
  await create(page, { message: 'survives refresh' });
  await expect.poll(() => server.creates.length).toBe(1);
  await composer(page).fill('typed before refresh');
  const localId = (await state(page)).active;
  await page.reload();
  server.release();
  await ready(page);
  // The closed page still holds the send lease; it has to expire first.
  await page.clock.install();
  await page.clock.fastForward(60_000);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(async () => (await state(page)).chats.map((c) => c.id), { timeout: 50_000 }).toEqual(['chat-1']);
  await expect.poll(async () => (await state(page)).active).toBe('chat-1');
  await expect(page.locator('.chat-tab-pane.active textarea')).toHaveValue('typed before refresh');
  expect(new Set(server.creates.map((c) => c.operationId)).size).toBe(1);
  expect(server.chats.size).toBe(1);
  expect(localId).toMatch(/^local:/);
});

test('a second message before the chat exists waits and follows it', async ({ page }) => {
  const server = await open(page);
  server.hold = true;
  await create(page, { message: 'one' });
  await composer(page).fill('two');
  await localPane(page).locator('.send-keys-btn').click();
  await expect(barRows(page)).toHaveCount(2);
  await expect(composer(page)).toHaveValue('');
  expect(server.messages).toEqual([]);
  server.release();
  await expect.poll(() => server.messages.map((m) => [m.chatId, m.prompt])).toEqual([['chat-1', 'two']]);
  expect((await state(page)).chats.map((c) => c.id)).toEqual(['chat-1']);
});

test('refused first run: the chat stays and the message is resent with a new id', async ({ page }) => {
  const server = await open(page);
  server.refuseFirstRun = true;
  await create(page, { message: 'fix the send' });
  await expect.poll(async () => (await state(page)).chats.map((c) => c.id)).toEqual(['chat-1']);
  await expect(barRows(page)).toContainText('fix the send');
  await barRows(page).locator('[data-action="resend"]').click();
  await expect.poll(() => server.messages.map((m) => [m.chatId, m.prompt])).toEqual([['chat-1', 'fix the send']]);
  expect(server.messages[0].operationId).not.toBe(server.creates[0].operationId);
  expect(server.creates).toHaveLength(1);
  expect((await state(page)).chats).toHaveLength(1);
});

test('failed local write keeps the dialog text and creates nothing', async ({ page }) => {
  const server = await open(page);
  await page.evaluate(() => window.__create.failNextWrite());
  await create(page, { message: 'do not lose me' });
  await expect(page.locator('#chat-new-create-error')).toBeVisible();
  expect(await page.evaluate(() => window.__create.modalText())).toBe('do not lose me');
  expect((await state(page)).chats).toEqual([]);
  expect(server.creates).toEqual([]);
});

/**
 * Leaves the state another tab would leave behind: the chat ID is stored on the
 * conversation before this tab reads it, and optionally the operation is gone.
 */
async function reloadWithStoredChatId(page, server, { removeOperation = false } = {}) {
  const localId = (await state(page)).active;
  await composer(page).fill('draft from before');
  // The harness deletes nothing on reload; only the stored rows are rewritten.
  await page.evaluate(async ({ id, remove }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('cretli-chat-outbox');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction(['operations', 'conversations'], 'readwrite');
    const done = new Promise((resolve) => { tx.oncomplete = resolve; });
    tx.objectStore('conversations').get(id).onsuccess = (event) => {
      tx.objectStore('conversations').put({ ...event.target.result, chatId: 'chat-9' });
    };
    tx.objectStore('operations').getAll().onsuccess = (event) => {
      for (const row of event.target.result) {
        if (remove) tx.objectStore('operations').delete(row.operationId);
        else tx.objectStore('operations').put({ ...row, state: 'accepted', chatId: 'chat-9', leaseOwner: '', leaseUntil: 0 });
      }
    };
    await done;
    db.close();
  }, { id: localId, remove: removeOperation });
  server.chats.set('other-tab', { id: 'chat-9', title: 'Server chat', agentTransport: 'claude' });
  await page.reload();
  await ready(page);
  return localId;
}

const expectAdopted = async (page, localId) => {
  await expect.poll(async () => (await state(page)).active).toBe('chat-9');
  await expect(page.locator('.chat-tab-pane.active textarea')).toHaveValue('draft from before');
  expect((await state(page)).chats.map((c) => c.id)).toEqual(['chat-9']);
  expect(await page.evaluate((id) => window.__create.draft(id), localId)).toBe('');
};

for (const [name, options] of [['the operation still stored', {}], ['the operation already removed', { removeOperation: true }]]) {
  test(`startup with the chat ID stored and ${name}: draft and view move to the server chat`, async ({ page }) => {
    const server = await open(page);
    server.hold = true;
    await create(page);
    await expect.poll(() => server.creates.length).toBe(1);
    const localId = await reloadWithStoredChatId(page, server, options);
    await expectAdopted(page, localId);
    await expect.poll(async () => (await page.evaluate(() => window.__create.rows())).length).toBe(0);
  });
}

test('startup with a refused create that has a chat: draft moves and the message can be resent', async ({ page }) => {
  const server = await open(page);
  server.refuseFirstRun = true;
  await create(page, { message: 'refused before reload' });
  await expect(barRows(page)).toContainText('refused before reload');
  // The local pane shows the same text: adoption must have finished, or it clears the key set below.
  await expect.poll(async () => (await state(page)).chats.map((c) => c.id)).toEqual(['chat-1']);
  await expect.poll(async () => (await state(page)).active).toBe('chat-1');
  // Put the pre-adoption traces back, as a tab that never saw the response has them.
  const localId = await page.evaluate(async () => (await window.__create.rows())[0].conversationKey);
  await page.evaluate((id) => {
    localStorage.setItem(`cretli-chat-draft-${id}`, 'draft from before');
    sessionStorage.setItem('cretli-chat-outbox-open-local', id);
  }, localId);
  await page.reload();
  await ready(page);
  await expect.poll(async () => (await state(page)).active).toBe('chat-1');
  await expect(page.locator('.chat-tab-pane.active textarea')).toHaveValue('draft from before');
  await barRows(page).locator('[data-action="resend"]').click();
  await expect.poll(() => server.messages.map((m) => [m.chatId, m.prompt])).toEqual([['chat-1', 'refused before reload']]);
});

test('a failed store leaves no file marker behind once the upload later succeeds', async ({ page }) => {
  const server = await open(page);
  let online = false;
  let attempts = 0;
  await page.route('**/api/upload-file', (route) => {
    attempts += 1;
    return online ? route.fulfill({ json: { ok: true, path: '/srv/uploads/notes.txt' } }) : route.abort();
  });
  await page.evaluate(async () => {
    await window.__create.saveDraftWithFile('see file');
    window.__create.openDialog();
  });
  await expect.poll(() => attempts).toBe(1);
  await page.evaluate(() => { window.__create.failNextWrite(); window.__create.submit(); });
  await expect(page.locator('#chat-new-create-error')).toBeVisible();
  expect(server.creates).toEqual([]);

  online = true;
  await page.evaluate(() => window.__create.openDialog());
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cretli.newChat.draft'))).toContain('/srv/uploads/notes.txt');
  await page.evaluate(() => window.__create.submit());
  await expect.poll(() => server.creates.length).toBe(1);
  expect(server.creates[0].initialMessage).toBe('see file\n[File: /srv/uploads/notes.txt]');
});

/** A page load whose session check hangs, after an earlier load verified the session. */
async function reloadWithSlowServer(page, server) {
  server.holdScope = true;
  await page.reload();
  await page.waitForFunction(() => Boolean(window.__create));
}

test('messages flag off: a new chat still goes through the outbox and takes a second message', async ({ page }) => {
  const server = await open(page, { flag: false });
  server.hold = true;
  await create(page, { message: 'first' });
  await expect(barRows(page)).toContainText('first');
  await composer(page).fill('second');
  await composer(page).press('Enter');
  await expect(barRows(page)).toHaveCount(2);
  server.release();
  await expect.poll(() => server.messages.map((m) => m.prompt)).toEqual(['second']);
  expect(server.creates).toHaveLength(1);
});

test('hanging session check after a reload: the chat appears at once and is sent once later', async ({ page }) => {
  const server = await open(page, { flag: false });
  await reloadWithSlowServer(page, server);
  const startedAt = Date.now();
  await create(page, { message: 'do not wait' });
  await expect(barRows(page)).toContainText('do not wait', { timeout: 2000 });
  expect(Date.now() - startedAt).toBeLessThan(2000);
  expect(await page.evaluate(() => window.__create.modalText())).toBe('');
  expect(server.creates).toEqual([]);
  server.release();
  await expect.poll(async () => (await state(page)).chats.map((c) => c.id)).toEqual(['chat-1']);
  expect(server.creates).toHaveLength(1);
  expect(server.creates[0].operationScopeId).toBe('s');
});

test('the session turns out to be another one: nothing is sent and the text returns', async ({ page }) => {
  const server = await open(page, { flag: false });
  await reloadWithSlowServer(page, server);
  await create(page, { message: 'keep my text', open: false });
  await expect.poll(async () => (await state(page)).chats.length).toBe(1);
  server.scope.id = 'other-session';
  server.release();
  await expect.poll(async () => (await state(page)).chats).toEqual([]);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cretli.newChat.draft') || '{}').text))
    .toBe('keep my text');
  expect(server.creates).toEqual([]);
});

test('the session turns out to have expired: nothing is sent and the text returns', async ({ page }) => {
  const server = await open(page, { flag: false });
  await reloadWithSlowServer(page, server);
  await create(page, { message: 'keep this too', open: false });
  await expect.poll(async () => (await state(page)).chats.length).toBe(1);
  server.scope.status = 401;
  server.release();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cretli.newChat.draft') || '{}').text))
    .toBe('keep this too');
  expect(server.creates).toEqual([]);
});

test('a refused session check never uses the stored session', async ({ page }) => {
  const server = await open(page, { flag: false });
  server.scope.status = 403;
  await page.reload();
  await page.waitForFunction(() => Boolean(window.__create));
  await create(page, { message: 'direct please' });
  await expect.poll(() => server.creates.length).toBe(1);
  expect(server.creates[0].operationId).toBeUndefined();
});
