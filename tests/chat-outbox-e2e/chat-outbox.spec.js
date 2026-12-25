import { test, expect } from '@playwright/test';

async function open(page, query = '') {
  await page.goto(`/${query}`);
  await page.waitForFunction(() => window.__outbox?.ready === true);
  return page;
}

const posts = (page) => page.evaluate(() => window.__outbox.calls.filter((c) => /sendMessage|createChat/.test(c.type)));
const rows = (page) => page.evaluate(() => window.__outbox.outbox.list());
const accepted = (operationId, patch = {}) => ({
  status: 200,
  body: { ok: true, operation: { operationId, state: 'accepted', chatId: 'chat-1', runId: 'run-1', errorCode: '', ...patch } },
});

test('sends one conversation in order under distinct ids', async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    await window.__outbox.send('chat-1', 'same');
    await window.__outbox.send('chat-1', 'same');
    await window.__outbox.outbox.pump();
  });
  const sent = await posts(page);
  expect(sent).toHaveLength(2);
  expect(sent[0].body.operationId).not.toBe(sent[1].body.operationId);
  expect(sent[0].body.operationScopeId).toBe('scope-a');
  expect((await rows(page)).map((r) => [r.seq, r.state])).toEqual([[1, 'accepted'], [2, 'accepted']]);
});

test('an aborted transaction stores nothing and does not consume a number', async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    window.__outbox.failNextWrite('operations', 'abort');
    return window.__outbox.send('chat-1', 'kept in editor');
  });
  expect(result).toEqual({ ok: false, code: 'aborted' });
  expect(await page.evaluate(() => window.__outbox.rawRows('operations'))).toEqual([]);
  expect(await page.evaluate(() => window.__outbox.rawRows('conversations'))).toEqual([]);
  const next = await page.evaluate(() => window.__outbox.send('chat-1', 'again'));
  expect(next.record.seq).toBe(1);
});

test('a full disk rejects the enqueue and sends nothing', async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    window.__outbox.failNextWrite('operations', 'quota');
    const out = await window.__outbox.send('chat-1', 'too big');
    await window.__outbox.outbox.pump();
    return out;
  });
  expect(result).toEqual({ ok: false, code: 'quota' });
  expect(await posts(page)).toEqual([]);
  expect(await page.evaluate(() => window.__outbox.rawRows('conversations'))).toEqual([]);
});

test('two tabs share the queue and send an operation once', async ({ context }) => {
  const a = await open(await context.newPage());
  const b = await open(await context.newPage(), '?keep=1');
  await a.evaluate(() => window.__outbox.send('chat-1', 'one'));
  await Promise.all([
    a.evaluate(() => window.__outbox.outbox.pump()),
    b.evaluate(() => window.__outbox.outbox.pump()),
  ]);
  expect([...(await posts(a)), ...(await posts(b))]).toHaveLength(1);
});

test('an expired lease is reconciled with the server before any resend; the late response is dropped', async ({ context }) => {
  const a = await open(await context.newPage());
  const b = await open(await context.newPage(), '?keep=1');
  const id = await a.evaluate(async () => {
    window.__outbox.script('sendMessage', 'hold');
    const { record } = await window.__outbox.send('chat-1', 'slow');
    window.__outbox.pumpInBackground();
    return record.operationId;
  });
  await a.waitForFunction(() => window.__outbox.heldCount() === 1);
  await b.evaluate(() => window.__outbox.outbox.pump());
  expect(await posts(b)).toEqual([]);
  await b.evaluate(async (response) => {
    window.__outbox.advance(60_000);
    window.__outbox.script('getOperation', response);
    await window.__outbox.outbox.pump();
  }, accepted(id, { runId: 'run-from-b' }));
  expect(await posts(b)).toEqual([]);
  expect(await b.evaluate(() => window.__outbox.calls.map((c) => c.type))).toContain('getOperation');
  await a.evaluate((response) => window.__outbox.release(response), accepted(id, {
    state: 'rejected', errorCode: 'late', runId: '',
  }));
  await a.waitForTimeout(200);
  const [row] = await rows(b);
  expect([row.state, row.runId, row.errorCode]).toEqual(['accepted', 'run-from-b', '']);
});

test('after device sleep an unknown operation is checked, then resent with the same id', async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    window.__outbox.script('sendMessage', 'network');
    await window.__outbox.send('chat-1', 'lost');
    await window.__outbox.outbox.pump();
  });
  expect((await rows(page))[0].state).toBe('unknown');
  await page.evaluate(async () => {
    window.__outbox.advance(3_600_000);
    await window.__outbox.outbox.pump();
  });
  const types = await page.evaluate(() => window.__outbox.calls.map((c) => c.type));
  expect(types).toEqual(['getScope', 'sendMessage', 'getOperation', 'sendMessage']);
  const sent = await posts(page);
  expect(sent[1].body).toEqual(sent[0].body);
  expect((await rows(page))[0].state).toBe('accepted');
});

test('a lease that expired during sleep between claim and send is not revived', async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    window.__outbox.script('sendMessage', 'network');
    await window.__outbox.send('chat-1', 'x');
    await window.__outbox.outbox.pump();
    window.__outbox.advance(10_000);
    window.__outbox.script('getOperation', 'hold');
    window.__outbox.pumpInBackground();
  });
  await page.waitForFunction(() => window.__outbox.heldCount() === 1);
  await page.evaluate(() => {
    window.__outbox.advance(60_000);
    window.__outbox.release({ status: 404, body: { code: 'operation_not_found' } });
  });
  await expect.poll(async () => (await rows(page))[0].state).toBe('accepted');
  // The expired lease sends nothing itself: the next claim asks the server again first.
  const types = await page.evaluate(() => window.__outbox.calls.map((c) => c.type));
  expect(types).toEqual(['getScope', 'sendMessage', 'getOperation', 'getOperation', 'sendMessage']);
});

test('retries honour Retry-After, and older than 24h needs a user decision', async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    window.__outbox.script('sendMessage', {
      status: 409,
      retryAfterMs: 30_000,
      body: { ok: false, code: 'recipient_busy', operation: { state: 'pending', errorCode: 'recipient_busy' } },
    });
    await window.__outbox.send('chat-1', 'busy');
    await window.__outbox.outbox.pump();
    window.__outbox.advance(10_000);
    await window.__outbox.outbox.pump();
  });
  expect(await posts(page)).toHaveLength(1);
  await page.evaluate(async () => {
    window.__outbox.advance(25 * 3_600_000);
    await window.__outbox.outbox.pump();
  });
  const [row] = await rows(page);
  expect([row.state, row.errorCode]).toEqual(['blocked', 'retry_window_expired']);
  expect(await posts(page)).toHaveLength(1);
});

test('a rejected head stops its conversation until resent under a new id', async ({ page }) => {
  await open(page);
  const first = await page.evaluate(async () => {
    window.__outbox.script('sendMessage', {
      status: 409, body: { ok: false, code: 'chat_archived', operation: { state: 'rejected', errorCode: 'chat_archived' } },
    });
    const { record } = await window.__outbox.send('chat-1', 'first');
    await window.__outbox.send('chat-1', 'second');
    await window.__outbox.outbox.pump();
    return record.operationId;
  });
  expect(await posts(page)).toHaveLength(1);
  await page.evaluate(async (id) => {
    await window.__outbox.outbox.resendAsNew(id);
    await window.__outbox.outbox.pump();
  }, first);
  const sent = await posts(page);
  expect(sent.map((c) => c.body.prompt)).toEqual(['first', 'first', 'second']);
  expect(sent[1].body.operationId).not.toBe(first);
});

test('messages queued for a new chat wait for its id', async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    const created = await window.__outbox.outbox.enqueue({ kind: 'createChat', payload: { title: 'New' } });
    await window.__outbox.outbox.enqueue({
      kind: 'sendMessage', conversationKey: created.conversationKey, payload: { prompt: 'after create' },
    });
    await window.__outbox.outbox.pump();
  });
  const sent = await posts(page);
  expect(sent.map((c) => [c.type, c.id])).toEqual([['createChat', ''], ['sendMessage', 'chat-new']]);
});

for (const reason of ['logout', '401', '4401']) {
  test(`${reason} during a send: nothing more is sent or readable, in either tab`, async ({ context }) => {
    const a = await open(await context.newPage());
    const b = await open(await context.newPage(), '?keep=1');
    await a.evaluate(async () => {
      await window.__outbox.outbox.start();
      window.__outbox.script('sendMessage', 'hold');
      await window.__outbox.send('chat-1', 'secret one');
      await window.__outbox.send('chat-1', 'secret two');
    });
    await a.waitForFunction(() => window.__outbox.heldCount() === 1);
    await b.evaluate((why) => window.__outbox.boundary(why), reason);
    await a.evaluate((response) => window.__outbox.release(response), accepted('late'));
    await a.waitForFunction(() => window.__outbox.outbox.isLocked());
    await a.waitForTimeout(200);
    expect(await posts(a)).toHaveLength(1);
    expect(await rows(a)).toEqual([]);
    expect(await a.evaluate(() => window.__outbox.rawRows('operations'))).toEqual([]);
    expect(await a.evaluate(() => window.__outbox.rawRows('conversations'))).toEqual([]);
  });
}

test('a 401 answer to a send wipes the outbox and reports it', async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    window.__outbox.script('sendMessage', { status: 401, body: { ok: false } });
    await window.__outbox.send('chat-1', 'a');
    await window.__outbox.send('chat-2', 'b');
    await window.__outbox.outbox.pump();
  });
  expect(await page.evaluate(() => window.__outbox.unauthorized())).toBe(1);
  expect(await page.evaluate(() => window.__outbox.rawRows('operations'))).toEqual([]);
});

test('another login session cannot read or send stored messages, also offline after reload', async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.__outbox.send('chat-1', 'private'));
  await page.goto('/?keep=1');
  await page.waitForFunction(() => window.__outbox?.ready === true);
  await page.evaluate(() => {
    window.__outbox.outbox.lock('reload');
    window.__outbox.script('getScope', 'network');
  });
  expect(await rows(page)).toEqual([]);
  await page.evaluate(async () => {
    window.__outbox.setScope('scope-b');
    window.__outbox.script('getScope', { status: 200, body: { scopeId: 'scope-b', installationId: 'inst' } });
    await window.__outbox.outbox.pump();
    await window.__outbox.outbox.pump();
  });
  expect(await posts(page)).toEqual([]);
  expect(await page.evaluate(() => window.__outbox.rawRows('operations'))).toEqual([]);
});

test('offline keeps the entry pending without attempting', async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    window.__outbox.setOnline(false);
    await window.__outbox.send('chat-1', 'later');
    await window.__outbox.outbox.pump();
  });
  expect((await rows(page))[0].state).toBe('pending');
  expect(await posts(page)).toEqual([]);
});

test('discarding an unsent chat creation needs cascade when messages depend on it', async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    const { outbox } = window.__outbox;
    const created = await outbox.enqueue({ kind: 'createChat', payload: {} });
    await outbox.enqueue({ kind: 'sendMessage', conversationKey: created.conversationKey, payload: { prompt: 'x' } });
    const refused = await outbox.discard(created.operationId).catch((error) => error.code);
    const removed = await outbox.discard(created.operationId, { cascade: true });
    return { refused, removed, left: await outbox.list() };
  });
  expect(result).toEqual({ refused: 'has_dependents', removed: true, left: [] });
});

test('a history proof outranks a running send, and only accepted entries can be reconciled away', async ({ page }) => {
  await open(page);
  const out = await page.evaluate(async () => {
    const { outbox } = window.__outbox;
    window.__outbox.script('sendMessage', 'hold');
    const { record } = await window.__outbox.send('chat-1', 'x');
    const early = await outbox.markReconciled(record.operationId);
    window.__outbox.pumpInBackground();
    while (!window.__outbox.heldCount()) await new Promise((resolve) => setTimeout(resolve, 10));
    await outbox.noteAccepted(record.operationId, { runId: 'from-ws' });
    window.__outbox.release({ status: 500, body: null });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const [row] = await outbox.list();
    const unsent = await outbox.countUnsent();
    const gone = await outbox.markReconciled(record.operationId);
    return { early, state: row.state, runId: row.runId, unsent, gone, left: await outbox.list() };
  });
  expect(out).toEqual({ early: false, state: 'accepted', runId: 'from-ws', unsent: 0, gone: true, left: [] });
});

test('retry after the 24h window checks the server, then resends the same id', async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    window.__outbox.setOnline(false);
    await window.__outbox.send('chat-1', 'old');
    window.__outbox.setOnline(true);
    window.__outbox.advance(25 * 3_600_000);
    await window.__outbox.outbox.pump();
  });
  const [blocked] = await rows(page);
  expect(blocked.errorCode).toBe('retry_window_expired');
  await page.evaluate(async (id) => {
    await window.__outbox.outbox.retry(id);
    await window.__outbox.outbox.pump();
  }, blocked.operationId);
  const sent = await posts(page);
  expect(sent.map((c) => c.body.operationId)).toEqual([blocked.operationId]);
  expect(await page.evaluate(() => window.__outbox.calls.map((c) => c.type))).toContain('getOperation');
});

test('a read running while the session boundary locks returns no old content', async ({ page }) => {
  await open(page);
  const out = await page.evaluate(async () => {
    await window.__outbox.send('chat-1', 'secret');
    const { outbox } = window.__outbox;
    const read = outbox.list();
    const unsent = outbox.countUnsent();
    const boundary = window.__outbox.boundary('logout');
    const result = { rows: await read, unsent: await unsent };
    await boundary;
    return result;
  });
  expect(out).toEqual({ rows: [], unsent: 0 });
});

test('writes running while the session boundary locks report failure and leave nothing behind', async ({ page }) => {
  await open(page);
  const out = await page.evaluate(async () => {
    const { outbox } = window.__outbox;
    const { record } = await window.__outbox.send('chat-1', 'secret');
    const events = [];
    outbox.subscribe((event) => events.push(event.type));
    const code = (promise) => promise.then(() => 'resolved', (error) => error.code);
    const writes = [
      code(outbox.enqueue({ kind: 'sendMessage', chatId: 'chat-1', payload: { prompt: 'keep the draft' } })),
      code(outbox.noteAccepted(record.operationId)),
      code(outbox.discard(record.operationId)),
    ];
    const boundary = window.__outbox.boundary('logout');
    const codes = await Promise.all(writes);
    await boundary;
    return { codes, events, raw: await window.__outbox.rawRows('operations') };
  });
  expect(out).toEqual({ codes: ['stale-session', 'stale-session', 'stale-session'], events: ['locked'], raw: [] });
});

/** A create whose response is lost, followed by a message that depends on it. */
async function lostCreate(page) {
  await open(page);
  return page.evaluate(async () => {
    const { outbox } = window.__outbox;
    window.__outbox.script('createChat', 'network');
    const created = await outbox.enqueue({ kind: 'createChat', payload: { initialMessage: 'hello' } });
    await outbox.enqueue({
      kind: 'sendMessage', conversationKey: created.conversationKey, payload: { prompt: 'dependent' },
    });
    await outbox.pump();
    return created.operationId;
  });
}

async function reconcileWith(page, operation) {
  await page.evaluate(async (response) => {
    window.__outbox.script('getOperation', response);
    window.__outbox.advance(120_000);
    await window.__outbox.outbox.pump();
  }, { status: 200, body: { ok: true, operation } });
}

const states = async (page) => (await rows(page)).map((row) => row.state);

test('reconciling starting keeps the create unknown and sends nothing', async ({ page }) => {
  const id = await lostCreate(page);
  await reconcileWith(page, { operationId: id, kind: 'create_chat', state: 'starting', chatId: 'chat-new' });
  await reconcileWith(page, { operationId: id, kind: 'create_chat', state: 'starting', chatId: 'chat-new' });
  expect(await posts(page)).toHaveLength(1);
  expect(await states(page)).toEqual(['unknown', 'pending']);
  expect((await rows(page))[0].attempts).toBe(3);
});

test('reconciling needs_review stops the queue for good', async ({ page }) => {
  const id = await lostCreate(page);
  await reconcileWith(page, {
    operationId: id, kind: 'create_chat', state: 'needs_review', chatId: 'chat-new', errorCode: 'acceptance_unconfirmed',
  });
  const retried = await page.evaluate(async (operationId) => {
    const out = await window.__outbox.outbox.retry(operationId);
    window.__outbox.advance(120_000);
    await window.__outbox.outbox.pump();
    return out;
  }, id);
  expect(retried).toBe(false);
  expect(await posts(page)).toHaveLength(1);
  expect(await states(page)).toEqual(['needs_review', 'pending']);
});

test('reconciling chat_created retries the create with the same id before the dependent message', async ({ page }) => {
  const id = await lostCreate(page);
  const chat = { id: 'chat-new' };
  const busy = { operationId: id, kind: 'create_chat', state: 'chat_created', chatId: 'chat-new', errorCode: 'recipient_busy' };
  await page.evaluate((response) => window.__outbox.script('createChat', response), {
    status: 200, body: { ok: true, chat, operation: busy },
  });
  await reconcileWith(page, busy);
  expect((await posts(page)).map((c) => c.type)).toEqual(['createChat', 'createChat']);
  expect(await states(page)).toEqual(['pending', 'pending']);

  await page.evaluate((response) => window.__outbox.script('createChat', response), {
    status: 200, body: { ok: true, chat, operation: { ...busy, state: 'accepted', errorCode: '' } },
  });
  await reconcileWith(page, busy);
  const sent = await posts(page);
  expect(sent.map((c) => c.type)).toEqual(['createChat', 'createChat', 'createChat', 'sendMessage']);
  expect(sent.slice(0, 3).map((c) => c.body.operationId)).toEqual([id, id, id]);
  expect(sent[3].id).toBe('chat-new');
  expect(await states(page)).toEqual(['accepted', 'accepted']);
});

test('a rejected create found by a status check learns whether its chat exists', async ({ page }) => {
  const id = await lostCreate(page);
  const rejected = {
    operationId: id, kind: 'create_chat', state: 'rejected', chatId: 'chat-pinned', errorCode: 'initial_message_not_sent',
  };
  await page.evaluate((response) => window.__outbox.script('createChat', response), {
    status: 200, body: { ok: true, chat: { id: 'chat-pinned' }, operation: rejected },
  });
  await reconcileWith(page, rejected);
  expect(await states(page)).toEqual(['rejected', 'pending']);
  await page.evaluate(async (operationId) => {
    await window.__outbox.outbox.resendAsNew(operationId);
    await window.__outbox.outbox.pump();
  }, id);
  const sent = await posts(page);
  expect(sent.map((c) => c.type)).toEqual(['createChat', 'createChat', 'sendMessage', 'sendMessage']);
  expect(sent[1].body.operationId).toBe(id);
  expect(sent.slice(2).map((c) => [c.id, c.body.prompt])).toEqual([['chat-pinned', 'hello'], ['chat-pinned', 'dependent']]);
});
