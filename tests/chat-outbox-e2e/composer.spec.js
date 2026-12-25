import { test, expect } from '@playwright/test';

/** Scripted server: each POST takes the next reply, by default it is accepted. */
async function open(page, { flag = true } = {}) {
  const server = { posts: [], replies: [] };
  await page.addInitScript((enabled) => {
    localStorage.clear();
    if (enabled) localStorage.setItem('cretli-chat-outbox-send', '1');
  }, flag);
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/chat-operations/scope') {
      return route.fulfill({ json: { scopeId: 's', installationId: 'i', version: 1, messageTransports: ['claude'] } });
    }
    if (url.pathname.startsWith('/api/chat-operations/')) {
      return route.fulfill({ status: 404, json: { code: 'operation_not_found' } });
    }
    if (!url.pathname.endsWith('/messages')) return route.fulfill({ json: { ok: true } });
    const body = route.request().postDataJSON();
    server.posts.push(body);
    const reply = server.replies.shift();
    if (reply === 'hold') await new Promise((resolve) => { server.release = resolve; });
    const state = reply === 'busy' ? 'pending' : reply === 'review' ? 'needs_review' : reply === 'refuse' ? 'rejected' : 'accepted';
    return route.fulfill({
      status: state === 'pending' ? 409 : 200,
      json: {
        ok: state === 'accepted',
        operation: { operationId: body.operationId, state, chatId: 'chat-1', errorCode: state === 'pending' ? 'recipient_busy' : '' },
      },
    });
  });
  await page.goto('/composer.html');
  await page.waitForFunction(() => window.__composer?.ready === true);
  return server;
}

const input = (page) => page.locator('.send-keys-input');
const barRows = (page) => page.locator('cr-chat-outbox-bar li');
const rows = (page) => page.evaluate(() => window.__composer.rows());
async function send(page, text) {
  await input(page).fill(text);
  await page.locator('.send-keys-btn').click();
}

test('flag off: the message goes over the socket as before', async ({ page }) => {
  const server = await open(page, { flag: false });
  await send(page, 'hello');
  await expect(input(page)).toHaveValue('');
  expect(await page.evaluate(() => window.__composer.frames.map((f) => [f.type, f.text]))).toEqual([['send', 'hello']]);
  expect(server.posts).toEqual([]);
  await expect(barRows(page)).toHaveCount(0);
});

test('text leaves the editor only after the transaction, and only the stored part', async ({ page }) => {
  const server = await open(page);
  const during = await page.evaluate(() => window.__composer.sendThenType('stored', ' typed later'));
  expect(during).toBe('stored');
  await expect(input(page)).toHaveValue(' typed later');
  await expect.poll(() => server.posts.map((p) => p.prompt)).toEqual(['stored']);
});

test('a failed local write keeps the text, reports it and sends nothing', async ({ page }) => {
  const server = await open(page);
  await page.evaluate(() => window.__composer.failNextWrite());
  await send(page, 'keep me');
  await expect.poll(() => page.evaluate(() => window.__composer.notices.length)).toBe(1);
  await expect(input(page)).toHaveValue('keep me');
  expect(server.posts).toEqual([]);
});

test('three quick messages are three operations in order, each cleared by its proof', async ({ page }) => {
  const server = await open(page);
  for (const text of ['one', 'two', 'three']) {
    await send(page, text);
    await expect(input(page)).toHaveValue('');
  }
  await expect.poll(() => server.posts.length).toBe(3);
  expect(server.posts.map((p) => p.prompt)).toEqual(['one', 'two', 'three']);
  expect(new Set(server.posts.map((p) => p.operationId)).size).toBe(3);
  for (const post of server.posts) await page.evaluate((id) => window.__composer.proof(id), post.operationId);
  await expect(barRows(page)).toHaveCount(0);
  expect(await rows(page)).toEqual([]);
});

test('a busy agent: the message waits and is resent with the same id once idle', async ({ page }) => {
  const server = await open(page);
  server.replies.push('busy');
  await send(page, 'later');
  await expect(barRows(page)).toContainText('Waiting for the agent to finish');
  expect(await page.evaluate(() => window.__composer.unsent())).toBe(1);
  await page.evaluate(() => window.__composer.setIdle(true));
  await expect.poll(() => server.posts.length, { timeout: 20_000 }).toBe(2);
  expect(server.posts[1].operationId).toBe(server.posts[0].operationId);
  await expect(barRows(page)).toContainText('Accepted by the server');
  expect(await page.evaluate(() => window.__composer.unsent())).toBe(0);
});

test('history proof before the HTTP response: one operation, no leftover row', async ({ page }) => {
  const server = await open(page);
  server.replies.push('hold');
  await send(page, 'fast history');
  await expect.poll(() => server.posts.length).toBe(1);
  await page.evaluate((id) => window.__composer.proof(id), server.posts[0].operationId);
  await expect(barRows(page)).toHaveCount(0);
  server.release();
  await page.waitForTimeout(300);
  expect(await rows(page)).toEqual([]);
  expect(server.posts).toHaveLength(1);
  expect(await page.evaluate(() => window.__composer.frames)).toEqual([]);
});

test('steering, slash commands and the manual queue keep the socket path with the flag on', async ({ page }) => {
  const server = await open(page);
  await send(page, '/compact');
  await page.evaluate(() => window.__composer.chatOnSend('nudge', { steer: true }));
  // The manual queue bar sends with preserveDraft.
  await page.evaluate(() => window.__composer.chatOnSend('queued by hand', { preserveDraft: true }));
  await expect.poll(() => page.evaluate(() => window.__composer.frames.length)).toBe(3);
  expect(server.posts).toEqual([]);
});

test('attachments: uploading ones block the send, uploaded paths are stored with the message', async ({ page }) => {
  const server = await open(page);
  server.replies.push('hold');
  const refused = await page.evaluate(() => window.__composer.chatOnSend('x', { hasUploadingAttachments: true }));
  expect(refused).toBe(false);
  await page.evaluate(() => window.__composer.chatOnSend('see file', { attachmentPaths: ['/uploads/a.png'] }));
  await expect.poll(() => server.posts.length).toBe(1);
  expect((await rows(page))[0].files).toEqual([{ path: '/uploads/a.png' }]);
  server.release();
});

test('typing while the message is stored: the saved draft holds only the new text', async ({ page }) => {
  const server = await open(page);
  await page.evaluate(() => window.__composer.sendThenType('A', '\nB'));
  await expect(input(page)).toHaveValue('B');
  await expect.poll(() => server.posts.length).toBe(1);
  expect(await page.evaluate(() => window.__composer.draft())).toBe('B');
});

test('needs_review offers copy and remove, never edit or resend', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const server = await open(page);
  server.replies.push('review');
  await send(page, 'maybe delivered');
  await expect(barRows(page)).toContainText('May already be with the agent');
  await expect(barRows(page).locator('button')).toHaveText(['Copy', 'Remove']);
  await barRows(page).locator('[data-action="copy"]').click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('maybe delivered');
  await expect(barRows(page)).toHaveCount(1);
  expect(server.posts).toHaveLength(1);
});

test('edit puts back the text the user wrote, not the prompt with agent hints', async ({ page }) => {
  const server = await open(page);
  server.replies.push('refuse');
  const text = 'cretli-ref doc=notes.md';
  await send(page, text);
  await expect(barRows(page)).toContainText('Refused by the server');
  expect(server.posts[0].prompt).not.toBe(text);
  await barRows(page).locator('[data-action="edit"]').click();
  await expect(input(page)).toHaveValue(text);
});

test('turning the feature off drains stored messages through the outbox, never the socket', async ({ page }) => {
  const server = await open(page);
  server.replies.push('busy');
  await send(page, 'stored before');
  await expect.poll(() => server.posts.length).toBe(1);
  await page.evaluate(() => localStorage.removeItem('cretli-chat-outbox-send'));
  await send(page, 'typed after');
  // The new message takes the old path; the stored one stays with the outbox.
  expect(await page.evaluate(() => window.__composer.frames.map((f) => f.text))).toEqual(['typed after']);
  expect((await rows(page)).map((row) => row.payload.prompt)).toEqual(['stored before']);
  await page.evaluate(() => window.__composer.setIdle(true));
  await expect.poll(() => server.posts.map((p) => p.prompt)).toEqual(['stored before', 'stored before']);
  expect(server.posts[1].operationId).toBe(server.posts[0].operationId);
});

test('click to local entry stays under 100 ms (p95) while the API takes 3 s', async ({ page }) => {
  await open(page);
  await page.route('**/api/chats/*/messages', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await route.fulfill({ status: 409, json: { operation: { state: 'pending', errorCode: 'recipient_busy' } } });
  });
  const samples = await page.evaluate(async () => {
    const field = document.querySelector('.send-keys-input');
    const button = document.querySelector('.send-keys-btn');
    const result = [];
    for (let index = 0; index < 40; index += 1) {
      field.value = `message ${index}`;
      const start = performance.now();
      button.click();
      // The editor empties only after the transaction completed.
      while (field.value) await new Promise((resolve) => setTimeout(resolve, 1));
      result.push(performance.now() - start);
    }
    return result.sort((a, b) => a - b);
  });
  const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
  console.log(`click->local entry: p50=${samples[19].toFixed(1)}ms p95=${p95.toFixed(1)}ms n=${samples.length}`);
  expect(p95).toBeLessThan(100);
});

test('a file whose upload failed stays attached and is delivered with the message', async ({ page }) => {
  const server = await open(page);
  let online = false;
  const uploads = [];
  await page.route('**/api/upload-file', async (route) => {
    if (!online) return route.abort();
    const id = route.request().headers()['x-cretli-upload-id'];
    uploads.push(id);
    return route.fulfill({ json: { ok: true, path: `/srv/uploads/${id}.file.txt` } });
  });
  await page.locator('.send-keys-screenshot-input').setInputFiles({
    name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('content'),
  });
  await expect(page.locator('.send-keys-attachment-item.is-unsent')).toHaveCount(1);
  await page.getByRole('button', { name: 'OK' }).click();
  online = true;
  await send(page, 'see file');
  await expect.poll(() => server.posts.length).toBe(1);
  expect(server.posts[0].prompt).toBe(`see file\n[File: /srv/uploads/${uploads[0]}.file.txt]`);
  await expect(page.locator('.send-keys-attachment-item')).toHaveCount(0);
  await expect(input(page)).toHaveValue('');
});
