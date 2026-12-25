import { test, expect } from '@playwright/test';

async function open(page, query = '') {
  await page.goto(`/index.html${query}`);
  await page.waitForFunction(() => window.__outbox?.ready === true);
}

const run = (page, fn, arg) => page.evaluate(fn, arg);
const calls = (page, type) => run(page, (kind) => window.__outbox.calls.filter((call) => call.type === kind), type);
const count = (page, store) => run(page, async (name) => (await window.__outbox.rawRows(name)).length, store);

test('files are stored with the operation, uploaded, then removed once accepted', async ({ page }) => {
  await open(page);
  const stored = await run(page, () => window.__outbox.sendFiles('chat-1', [5 * 1024 * 1024, 10]));
  expect(stored.ok).toBe(true);
  expect(await count(page, 'attachments')).toBe(2);
  await run(page, () => window.__outbox.outbox.pump());
  const [post] = await calls(page, 'sendMessage');
  expect(post.body.prompt).toBe(['see', ...stored.ids.map((id) => `[File: /srv/uploads/${id}.file.bin]`)].join('\n'));
  expect(await count(page, 'attachments')).toBe(0);
});

test('a cut upload keeps every file, sends nothing and resumes with the same upload IDs', async ({ page }) => {
  await open(page);
  await run(page, () => window.__outbox.script('uploadFile', null, 'network'));
  const stored = await run(page, () => window.__outbox.sendFiles('chat-1', [20, 30]));
  await run(page, () => window.__outbox.outbox.pump());
  expect(await calls(page, 'sendMessage')).toEqual([]);
  expect(await count(page, 'attachments')).toBe(2);
  const [row] = await run(page, () => window.__outbox.outbox.list());
  expect([row.state, row.errorCode]).toEqual(['pending', 'upload_failed']);

  // A reload keeps the files; only the missing one is uploaded again.
  await open(page, '?keep=1');
  await run(page, () => { window.__outbox.advance(120_000); return window.__outbox.outbox.pump(); });
  expect((await calls(page, 'uploadFile')).map((call) => call.id)).toEqual([stored.ids[1]]);
  expect(await calls(page, 'sendMessage')).toHaveLength(1);
});

test('a refused upload rejects the whole message; discarding it removes its files', async ({ page }) => {
  await open(page);
  await run(page, () => window.__outbox.script('uploadFile', { status: 413, body: {} }));
  await run(page, () => window.__outbox.sendFiles('chat-1', [20, 30]));
  await run(page, () => window.__outbox.outbox.pump());
  const [row] = await run(page, () => window.__outbox.outbox.list());
  expect([row.state, row.errorCode]).toEqual(['rejected', 'attachment_rejected']);
  expect(await calls(page, 'sendMessage')).toEqual([]);
  await run(page, (id) => window.__outbox.outbox.discard(id), row.operationId);
  expect(await count(page, 'attachments')).toBe(0);
});

test('over the limits or an incomplete set, nothing is stored', async ({ page }) => {
  await open(page);
  const codes = await run(page, async () => [
    (await window.__outbox.sendFiles('chat-1', [16 * 1024 * 1024 + 1])).code,
    (await window.__outbox.sendFiles('chat-1', [12e6, 12e6, 12e6])).code,
    (await window.__outbox.sendFiles('chat-1', Array(11).fill(1))).code,
    (await window.__outbox.sendFiles('chat-1', [1, 1], { omit: 1 })).code,
  ]);
  expect(codes).toEqual(['attachment_too_large', 'attachment_too_large', 'too_many_attachments', 'attachment_missing']);
  expect(await count(page, 'operations')).toBe(0);
  expect(await count(page, 'attachments')).toBe(0);
});

test('an upload conflict is not retried, keeps the file and a resend uses a new upload ID', async ({ page }) => {
  await open(page);
  await run(page, () => window.__outbox.script('uploadFile', { status: 409, body: {} }));
  const stored = await run(page, () => window.__outbox.sendFiles('chat-1', [20]));
  await run(page, () => window.__outbox.outbox.pump());
  await run(page, () => { window.__outbox.advance(600_000); return window.__outbox.outbox.pump(); });
  expect(await calls(page, 'uploadFile')).toHaveLength(1);
  const [row] = await run(page, () => window.__outbox.outbox.list());
  expect([row.state, row.errorCode]).toEqual(['rejected', 'attachment_rejected']);
  expect(await count(page, 'attachments')).toBe(1);

  await run(page, async (id) => {
    await window.__outbox.outbox.resendAsNew(id);
    await window.__outbox.outbox.pump();
  }, row.operationId);
  const uploads = await calls(page, 'uploadFile');
  expect(uploads[1].id).not.toBe(stored.ids[0]);
  const [post] = await calls(page, 'sendMessage');
  expect(post.body.prompt).toBe(`see\n[File: /srv/uploads/${uploads[1].id}.file.bin]`);
  expect(await count(page, 'attachments')).toBe(0);
});
