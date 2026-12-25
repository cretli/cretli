import { test, expect } from '@playwright/test';

function userRecord(seq, text, at) {
  return {
    kind: 'localUser',
    historySeq: seq,
    text,
    createdAt: at,
  };
}

function assistantRecord(seq, text, roomSeq, at, streamId = 'room-sync') {
  return {
    kind: 'sdk',
    historySeq: seq,
    eventStreamId: streamId,
    roomEventSeq: roomSeq,
    createdAt: at,
    event: {
      type: 'assistant',
      message: { content: [{ type: 'text', text }] },
    },
  };
}

function mailboxRecord(seq, status = 'delivered') {
  return {
    kind: 'meta',
    variant: 'mailbox',
    historySeq: seq,
    createdAt: '2026-09-19T10:00:02.000Z',
    payload: JSON.stringify({
      id: 'mail-gap',
      status,
      kind: 'final_report',
      body: 'child finished',
    }),
  };
}

function delegationRecord(seq) {
  return {
    kind: 'meta',
    variant: 'delegation',
    historySeq: seq,
    createdAt: '2026-09-19T10:00:03.000Z',
    payload: JSON.stringify({
      id: 'job-gap',
      status: 'completed',
      childChatId: 'child-1',
      attemptId: 'a1',
      attempts: [],
      sourceKind: 'text',
      executor: { transport: 'sdk', model: 'test' },
      startedAt: '2026-09-19T10:00:00.000Z',
      finishedAt: '2026-09-19T10:00:03.000Z',
    }),
  };
}

function indexOfCard(order, needle) {
  return order.findIndex((row) => String(row.text || '').includes(needle));
}

async function waitReady(page) {
  await page.goto('/');
  await page.waitForFunction(() => window.__chatSync?.ready === true);
}

test.describe('chat history transport store DOM', () => {
  test('hidden fetch, restore, gap live card, render retry, replay, pane reset', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.seed([record]), userRecord(100, 'question', '2026-09-19T10:00:00.000Z'));
    await expect(page.getByText('question')).toBeVisible();

    await page.evaluate(() => window.__chatSync.hide());
    const hiddenResult = await page.evaluate((record) => (
      window.__chatSync.fetchFromServer([record], 101)
    ), assistantRecord(101, 'missing answer', 1, '2026-09-19T10:00:01.000Z'));
    expect(hiddenResult.status).toBe('deferred');
    await expect(page.getByText('missing answer')).toHaveCount(0);

    await page.evaluate(() => window.__chatSync.show());
    const restored = await page.evaluate(() => window.__chatSync.converge());
    expect(restored.status).toBe('success');
    await expect(page.getByText('missing answer')).toBeVisible();

    const liveSeq = await page.evaluate((record) => window.__chatSync.liveCard(record), mailboxRecord(103));
    expect(liveSeq).toBe(101);
    await expect(page.locator('[data-mailbox-id="mail-gap"]')).toHaveCount(1);

    const gap = await page.evaluate((record) => (
      window.__chatSync.fetchFromServer([record], 103)
    ), delegationRecord(102));
    expect(gap.seqs).toContain(102);
    await expect(page.locator('[data-delegation-id="job-gap"]')).toBeVisible();
    await expect(page.getByText('missing answer')).toBeVisible();

    await page.evaluate(() => window.__chatSync.failNextAppend());
    const failed = await page.evaluate((record) => (
      window.__chatSync.fetchFromServer([record], 104)
    ), assistantRecord(104, 'after failure', 2, '2026-09-19T10:00:04.000Z'));
    expect(failed.status).toBe('error');
    const retried = await page.evaluate(() => window.__chatSync.converge());
    expect(['success', 'unchanged', 'partial']).toContain(retried.status);
    await expect(page.getByText('after failure')).toBeVisible();

    await page.evaluate(() => window.__chatSync.replayExisting());
    await expect(page.getByText('question')).toBeVisible();
    await expect(page.getByText('missing answer')).toBeVisible();
    await expect(page.getByText('after failure')).toBeVisible();
    const afterReplay = await page.evaluate((record) => (
      window.__chatSync.fetchFromServer([record], 105)
    ), assistantRecord(105, 'post replay', 3, '2026-09-19T10:00:05.000Z'));
    expect(afterReplay.seqs).toContain(105);
    await expect(page.getByText('post replay')).toBeVisible();

    await page.evaluate(() => window.__chatSync.destroyView());
    await expect(page.getByText('question')).toHaveCount(0);
    const recreated = await page.evaluate(() => window.__chatSync.recreateView());
    expect(recreated.status === 'success' || recreated.status === 'partial').toBeTruthy();
    await expect(page.getByText('question')).toBeVisible();
    await expect(page.getByText('missing answer')).toBeVisible();
    await expect(page.getByText('after failure')).toBeVisible();
    await expect(page.getByText('post replay')).toBeVisible();
  });

  test('production resume uses IndexedDB, HTTP catch-up, and view generation guards', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'));
    await expect(page.getByText('seeded question')).toBeVisible();

    await page.evaluate(() => {
      window.__chatSync.liveSdkEvent({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'live answer' }] },
      }, 1);
    });
    await expect(page.getByText('live answer')).toBeVisible();

    const promptAndCovered = [
      userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'),
      userRecord(101, 'other device prompt', '2026-09-19T10:00:01.000Z'),
      assistantRecord(102, 'live answer', 1, '2026-09-19T10:00:02.000Z'),
    ];
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 102), promptAndCovered);
    const resumed = await page.evaluate(() => window.__chatSync.productionResume('visibility'));
    expect(resumed.viewAppliedSeq).toBe(102);
    expect(resumed.storeAckSeq).toBe(102);
    await expect(page.getByText('other device prompt')).toBeVisible();
    await expect(page.getByText('seeded question')).toBeVisible();
    await expect(page.getByText('live answer')).toBeVisible();

    await page.evaluate(() => window.__chatSync.setSession('sess-next'));
    const afterSession = await page.evaluate(() => window.__chatSync.productionResume('visibility'));
    expect(afterSession.viewAppliedSeq).toBe(0);

    const afterSwapRecords = [
      ...promptAndCovered,
      userRecord(103, 'after swap', '2026-09-19T10:00:03.000Z'),
    ];
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 103), afterSwapRecords);
    await page.evaluate(() => window.__chatSync.holdFetch());
    const held = page.evaluate(() => window.__chatSync.productionResume('visibility'));
    await page.evaluate(() => window.__chatSync.swapView());
    await page.evaluate(() => window.__chatSync.releaseFetch());
    const swapped = await held;
    expect(swapped.deferReason).toBe('view_replaced');
    expect(swapped.viewAppliedSeq).toBe(0);
    expect(swapped.notified).toBe(false);
    await expect(page.getByText('after swap')).toHaveCount(0);
  });

  test('a live answer wiped by the local replay during hydration comes back on catch-up', async ({ page }) => {
    await waitReady(page);
    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'open question', '2026-09-19T10:00:00.000Z'));
    await expect(page.getByText('open question')).toBeVisible();

    // Opening the chat: hydration starts, the answer streams in live meanwhile.
    await page.evaluate(() => window.__chatSync.beginHydration());
    const applied = await page.evaluate(() => window.__chatSync.liveSdkEvent({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'answer during hydration' }] },
    }, 5));
    expect(applied).toBe(true);
    await expect(page.getByText('answer during hydration')).toBeVisible();

    // The local snapshot (IndexedDB) then rebuilds the view without that answer.
    await page.evaluate((record) => window.__chatSync.replayExisting([record]), userRecord(100, 'open question', '2026-09-19T10:00:00.000Z'));
    await expect(page.getByText('answer during hydration')).toHaveCount(0);

    // The server has the answer by now; the catch-up must bring it back exactly once.
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 101), [
      userRecord(100, 'open question', '2026-09-19T10:00:00.000Z'),
      assistantRecord(101, 'answer during hydration', 5, '2026-09-19T10:00:01.000Z'),
    ]);
    await page.evaluate(() => window.__chatSync.productionResume('visibility'));
    await expect(page.getByText('answer during hydration')).toHaveCount(1);
    await expect(page.getByText('open question')).toBeVisible();
  });

  test('transport replay survives HTTP failure and renders the reply once', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'already on screen', '2026-09-19T10:00:00.000Z'));
    await expect(page.getByText('already on screen')).toBeVisible();

    const connected = await page.evaluate(() => window.__chatSync.connectTransport());
    expect(connected).toBe(true);
    await page.evaluate(() => window.__chatSync.beginHydration());
    const pendingCount = await page.evaluate(() => (
      window.__chatSync.replayViaTransport({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'transport reply' }] },
      }, 1)
    ));
    expect(pendingCount).toBe(1);
    await expect(page.getByText('transport reply')).toHaveCount(0);

    await page.evaluate(() => window.__chatSync.failNextHistory());
    const failed = await page.evaluate(() => window.__chatSync.productionResume('replay_complete'));
    expect(failed.status).toBe('error');
    await expect(page.getByText('transport reply')).toBeVisible();

    const afterRetryRecords = [
      userRecord(100, 'already on screen', '2026-09-19T10:00:00.000Z'),
      assistantRecord(101, 'transport reply', 1, '2026-09-19T10:00:01.000Z'),
    ];
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 101), afterRetryRecords);
    await page.evaluate(() => window.__chatSync.beginHydration());
    const retried = await page.evaluate(() => window.__chatSync.productionResume('replay_complete'));
    expect(['success', 'unchanged', 'partial']).toContain(retried.status);
    await expect(page.getByText('transport reply')).toHaveCount(1);
    await expect(page.getByText('already on screen')).toBeVisible();
  });

  test('missing replay end and partial HTTP still show the buffered reply once', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'));
    await expect(page.getByText('seeded question')).toBeVisible();

    const connected = await page.evaluate(() => window.__chatSync.connectTransport());
    expect(connected).toBe(true);
    await page.evaluate(() => window.__chatSync.beginHydration());
    await page.evaluate(() => (
      window.__chatSync.replayViaTransport({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'late replay' }] },
      }, 1)
    ));
    await expect(page.getByText('late replay')).toHaveCount(0);

    await page.evaluate(() => window.__chatSync.partialNextHistory());
    const partial = await page.evaluate(() => window.__chatSync.productionResume('replay_fallback'));
    expect(partial.status).toBe('partial');
    await expect(page.getByText('late replay')).toBeVisible();

    const afterPartial = [
      userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'),
      assistantRecord(101, 'late replay', 1, '2026-09-19T10:00:01.000Z'),
    ];
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 101), afterPartial);
    await page.evaluate(() => window.__chatSync.beginHydration());
    const caughtUp = await page.evaluate(() => window.__chatSync.productionResume('replay_fallback'));
    expect(['success', 'unchanged', 'partial']).toContain(caughtUp.status);
    await expect(page.getByText('late replay')).toHaveCount(1);
  });

  test('live applyEvent failure is retried after seq 102 without duplicating 102', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'));
    await expect(page.getByText('seeded question')).toBeVisible();

    const connected = await page.evaluate(() => window.__chatSync.connectTransport());
    expect(connected).toBe(true);
    await page.evaluate(() => window.__chatSync.failNextApplyEvent());
    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'room-sync',
      roomEventSeq: 101,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'response 101' }] },
      },
    }));
    expect(await page.evaluate(() => window.__chatSync.hasUnrenderedRoomSeq(101))).toBe(true);
    await expect(page.getByText('response 101')).toHaveCount(0);

    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkRunFinished',
      eventStreamId: 'room-sync',
      roomEventSeq: 102,
      status: 'finished',
      runId: 'run-102',
    }));
    expect(await page.evaluate(() => window.__chatSync.roomSeq())).toBe(102);
    expect(await page.evaluate(() => window.__chatSync.hasUnrenderedRoomSeq(101))).toBe(true);
    await expect(page.getByText('response 101')).toHaveCount(0);

    const catchUpRecords = [
      userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'),
      assistantRecord(101, 'response 101', 101, '2026-09-19T10:00:01.000Z'),
      assistantRecord(102, 'status 102', 102, '2026-09-19T10:00:02.000Z'),
    ];
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 102), catchUpRecords);
    const caughtUp = await page.evaluate(() => window.__chatSync.productionResume('visibility'));
    expect(['success', 'unchanged', 'partial']).toContain(caughtUp.status);
    await expect(page.getByText('response 101')).toHaveCount(1);
    expect(await page.evaluate(() => window.__chatSync.hasUnrenderedRoomSeq(101))).toBe(false);
    const afterHttp = await page.evaluate(() => window.__chatSync.cardOrder());
    expect(indexOfCard(afterHttp, 'response 101')).toBeGreaterThanOrEqual(0);
    expect(indexOfCard(afterHttp, 'Run finished')).toBeGreaterThan(indexOfCard(afterHttp, 'response 101'));

    const retried = await page.evaluate(() => window.__chatSync.productionResume('visibility'));
    expect(['success', 'unchanged', 'partial']).toContain(retried.status);
    await expect(page.getByText('response 101')).toHaveCount(1);
    await expect(page.getByText('status 102')).toHaveCount(0);

    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'room-sync',
      roomEventSeq: 101,
      replay: true,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'response 101' }] },
      },
    }));
    await expect(page.getByText('response 101')).toHaveCount(1);
    const afterReplay = await page.evaluate(() => window.__chatSync.cardOrder());
    expect(indexOfCard(afterReplay, 'response 101')).toBeGreaterThanOrEqual(0);
    expect(indexOfCard(afterReplay, 'Run finished')).toBeGreaterThan(indexOfCard(afterReplay, 'response 101'));
  });

  test('HTTP catch-up inserts 101 before live 102 and keeps draft plus visible scroll', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'));
    await expect(page.getByText('seeded question')).toBeVisible();

    const connected = await page.evaluate(() => window.__chatSync.connectTransport());
    expect(connected).toBe(true);
    await page.evaluate(() => window.__chatSync.failNextApplyEvent());
    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'room-sync',
      roomEventSeq: 101,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'response 101' }] },
      },
    }));
    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'room-sync',
      roomEventSeq: 102,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'response 102' }] },
      },
    }));
    await expect(page.getByText('response 101')).toHaveCount(0);
    await expect(page.getByText('response 102')).toHaveCount(1);

    await page.evaluate(() => window.__chatSync.setDraft('keep this draft'));
    await page.evaluate(() => window.__chatSync.prepareScrollMount());
    await page.evaluate(() => window.__chatSync.scrollNeedleIntoView('response 102'));
    const beforeAnchor = await page.evaluate(() => window.__chatSync.anchorMetrics('response 102'));
    expect(beforeAnchor).toBeTruthy();

    const catchUpRecords = [
      userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'),
      assistantRecord(101, 'response 101', 101, '2026-09-19T10:00:01.000Z'),
      assistantRecord(102, 'response 102', 102, '2026-09-19T10:00:02.000Z'),
    ];
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 102), catchUpRecords);
    const caughtUp = await page.evaluate(() => window.__chatSync.productionResume('visibility'));
    expect(['success', 'unchanged', 'partial']).toContain(caughtUp.status);
    await expect(page.getByText('response 101')).toHaveCount(1);
    await expect(page.getByText('response 102')).toHaveCount(1);
    const order = await page.evaluate(() => window.__chatSync.cardOrder());
    expect(indexOfCard(order, 'response 101')).toBeGreaterThanOrEqual(0);
    expect(indexOfCard(order, 'response 102')).toBeGreaterThan(indexOfCard(order, 'response 101'));
    expect(await page.evaluate(() => window.__chatSync.getDraft())).toBe('keep this draft');
    const afterAnchor = await page.evaluate(() => window.__chatSync.anchorMetrics('response 102'));
    expect(Math.abs((afterAnchor?.top || 0) - (beforeAnchor?.top || 0))).toBeLessThanOrEqual(3);
  });

  test('WS retry inserts 101 before live 102 without a full replay', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'));
    const connected = await page.evaluate(() => window.__chatSync.connectTransport());
    expect(connected).toBe(true);
    await page.evaluate(() => window.__chatSync.failNextApplyEvent());
    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'room-sync',
      roomEventSeq: 101,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'response 101' }] },
      },
    }));
    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'room-sync',
      roomEventSeq: 102,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'response 102' }] },
      },
    }));
    await expect(page.getByText('response 102')).toHaveCount(1);
    await page.evaluate(() => window.__chatSync.setDraft('typed while waiting'));
    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'room-sync',
      roomEventSeq: 101,
      replay: true,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'response 101' }] },
      },
    }));
    await expect(page.getByText('response 101')).toHaveCount(1);
    await expect(page.getByText('response 102')).toHaveCount(1);
    const order = await page.evaluate(() => window.__chatSync.cardOrder());
    expect(indexOfCard(order, 'response 102')).toBeGreaterThan(indexOfCard(order, 'response 101'));
    expect(await page.evaluate(() => window.__chatSync.getDraft())).toBe('typed while waiting');
  });

  test('recovered 101 sits before a live delegation card 102', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'));
    const connected = await page.evaluate(() => window.__chatSync.connectTransport());
    expect(connected).toBe(true);
    await page.evaluate(() => window.__chatSync.failNextApplyEvent());
    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'room-sync',
      roomEventSeq: 101,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'response 101' }] },
      },
    }));
    await page.evaluate((record) => window.__chatSync.liveCard(record), delegationRecord(102));
    await expect(page.locator('[data-delegation-id="job-gap"]')).toHaveCount(1);
    await expect(page.getByText('response 101')).toHaveCount(0);

    const catchUpRecords = [
      userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'),
      assistantRecord(101, 'response 101', 101, '2026-09-19T10:00:01.000Z'),
      delegationRecord(102),
    ];
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 102), catchUpRecords);
    const caughtUp = await page.evaluate(() => window.__chatSync.productionResume('visibility'));
    expect(['success', 'unchanged', 'partial']).toContain(caughtUp.status);
    await expect(page.getByText('response 101')).toHaveCount(1);
    await expect(page.locator('[data-delegation-id="job-gap"]')).toHaveCount(1);
    const order = await page.evaluate(() => window.__chatSync.cardOrder());
    expect(indexOfCard(order, 'Delegated execution')).toBeGreaterThan(indexOfCard(order, 'response 101'));
  });

  test('new stream B1 stays after old stream A102', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'));
    const connected = await page.evaluate(() => window.__chatSync.connectTransport());
    expect(connected).toBe(true);
    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'stream-a',
      roomEventSeq: 102,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'old A102' }] },
      },
    }));
    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'stream-b',
      roomEventSeq: 1,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'new B1' }] },
      },
    }));
    await expect(page.getByText('old A102')).toHaveCount(1);
    await expect(page.getByText('new B1')).toHaveCount(1);
    const order = await page.evaluate(() => window.__chatSync.cardOrder());
    expect(indexOfCard(order, 'new B1')).toBeGreaterThan(indexOfCard(order, 'old A102'));
  });

  test('recovered B1 sits before live B2; both stay after A102', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'));
    const connected = await page.evaluate(() => window.__chatSync.connectTransport());
    expect(connected).toBe(true);
    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'stream-a',
      roomEventSeq: 102,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'old A102' }] },
      },
    }));
    await page.evaluate(() => window.__chatSync.failNextApplyEvent());
    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'stream-b',
      roomEventSeq: 1,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'new B1' }] },
      },
    }));
    await page.evaluate(() => window.__chatSync.emitViaTransport({
      type: 'sdkEvent',
      eventStreamId: 'stream-b',
      roomEventSeq: 2,
      event: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'new B2' }] },
      },
    }));
    await expect(page.getByText('old A102')).toHaveCount(1);
    await expect(page.getByText('new B1')).toHaveCount(0);
    await expect(page.getByText('new B2')).toHaveCount(1);
    const beforeRecover = await page.evaluate(() => window.__chatSync.cardOrder());
    expect(indexOfCard(beforeRecover, 'new B2')).toBeGreaterThan(indexOfCard(beforeRecover, 'old A102'));

    const catchUpRecords = [
      userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'),
      assistantRecord(200, 'old A102', 102, '2026-09-19T10:00:02.000Z', 'stream-a'),
      assistantRecord(201, 'new B1', 1, '2026-09-19T10:00:03.000Z', 'stream-b'),
      assistantRecord(202, 'new B2', 2, '2026-09-19T10:00:04.000Z', 'stream-b'),
    ];
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 202), catchUpRecords);
    const caughtUp = await page.evaluate(() => window.__chatSync.productionResume('visibility'));
    expect(['success', 'unchanged', 'partial']).toContain(caughtUp.status);
    await expect(page.getByText('new B1')).toHaveCount(1);
    await expect(page.getByText('new B2')).toHaveCount(1);
    const order = await page.evaluate(() => window.__chatSync.cardOrder());
    expect(indexOfCard(order, 'new B1')).toBeGreaterThan(indexOfCard(order, 'old A102'));
    expect(indexOfCard(order, 'new B2')).toBeGreaterThan(indexOfCard(order, 'new B1'));
  });

  test('hidden production resume defers without fetch; show catch-up exposes historySyncing', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'));
    await expect(page.getByText('seeded question')).toBeVisible();
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 101), [
      userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'),
      assistantRecord(101, 'catch-up after unlock', 1, '2026-09-19T10:00:01.000Z'),
    ]);
    await page.evaluate(() => window.__chatSync.resetFetchCount());
    await page.evaluate(() => window.__chatSync.hide());
    const hiddenResume = await page.evaluate(() => window.__chatSync.productionResume('visibility'));
    expect(hiddenResume.status).toBe('deferred');
    expect(hiddenResume.deferReason).toBe('document_hidden');
    expect(await page.evaluate(() => window.__chatSync.fetchCount())).toBe(0);
    await expect(page.getByText('catch-up after unlock')).toHaveCount(0);
    expect(await page.evaluate(() => window.__chatSync.historySyncing())).toBe(false);

    await page.evaluate(() => window.__chatSync.show());
    await page.evaluate(() => window.__chatSync.holdFetch());
    const pending = page.evaluate(() => window.__chatSync.productionResume('visibility'));
    await page.waitForFunction(() => window.__chatSync?.historySyncing?.() === true);
    expect(await page.evaluate(() => window.__chatSync.historySyncing())).toBe(true);
    await page.evaluate(() => window.__chatSync.releaseFetch());
    const shown = await pending;
    expect(['success', 'unchanged', 'partial']).toContain(shown.status);
    await expect(page.getByText('catch-up after unlock')).toBeVisible();
    expect(await page.evaluate(() => window.__chatSync.historySyncing())).toBe(false);
  });

  test('resume defer keeps historySyncing before fetch; hidden flip during sleep skips fetch', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'));
    await expect(page.getByText('seeded question')).toBeVisible();
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 101), [
      userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'),
      assistantRecord(101, 'after defer', 1, '2026-09-19T10:00:01.000Z'),
    ]);
    await page.evaluate(() => window.__chatSync.resetFetchCount());
    await page.evaluate(() => window.__chatSync.setResumeDeferMs(80));
    await page.evaluate(() => window.__chatSync.holdFetch());
    const deferred = page.evaluate(() => window.__chatSync.productionResume('visibility'));
    await page.waitForFunction(() => window.__chatSync?.historySyncing?.() === true);
    expect(await page.evaluate(() => window.__chatSync.fetchCount())).toBe(0);
    await page.waitForFunction(() => window.__chatSync?.fetchCount?.() === 1);
    expect(await page.evaluate(() => window.__chatSync.historySyncing())).toBe(true);
    await page.evaluate(() => window.__chatSync.releaseFetch());
    const afterDefer = await deferred;
    expect(['success', 'unchanged', 'partial']).toContain(afterDefer.status);
    await expect(page.getByText('after defer')).toBeVisible();
    expect(await page.evaluate(() => window.__chatSync.historySyncing())).toBe(false);

    await page.evaluate(() => window.__chatSync.resetFetchCount());
    await page.evaluate(() => window.__chatSync.setResumeDeferMs(40));
    await page.evaluate(() => window.__chatSync.hideDuringNextResumeSleep());
    const hiddenDuringSleep = await page.evaluate(() => window.__chatSync.productionResume('visibility'));
    expect(hiddenDuringSleep.status).toBe('deferred');
    expect(hiddenDuringSleep.deferReason).toBe('document_hidden');
    expect(await page.evaluate(() => window.__chatSync.fetchCount())).toBe(0);
    expect(await page.evaluate(() => window.__chatSync.historySyncing())).toBe(false);
  });

  test('ws replay wait keeps historySyncing until HTTP catch-up ends', async ({ page }) => {
    await waitReady(page);

    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'));
    await expect(page.getByText('seeded question')).toBeVisible();
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 101), [
      userRecord(100, 'seeded question', '2026-09-19T10:00:00.000Z'),
      assistantRecord(101, 'after replay wait', 1, '2026-09-19T10:00:01.000Z'),
    ]);
    await page.evaluate(() => window.__chatSync.resetFetchCount());
    expect(await page.evaluate(() => window.__chatSync.markReplayWait())).toBe(true);
    expect(await page.evaluate(() => window.__chatSync.historySyncing())).toBe(true);
    expect(await page.evaluate(() => window.__chatSync.fetchCount())).toBe(0);

    await page.evaluate(() => window.__chatSync.holdFetch());
    const pending = page.evaluate(() => window.__chatSync.productionResume('replay_complete'));
    await page.waitForFunction(() => window.__chatSync?.fetchCount?.() === 1);
    expect(await page.evaluate(() => window.__chatSync.historySyncing())).toBe(true);
    await page.evaluate(() => window.__chatSync.releaseFetch());
    const caughtUp = await pending;
    expect(['success', 'unchanged', 'partial']).toContain(caughtUp.status);
    await expect(page.getByText('after replay wait')).toBeVisible();
    expect(await page.evaluate(() => window.__chatSync.historySyncing())).toBe(false);

    expect(await page.evaluate(() => window.__chatSync.markReplayWait())).toBe(true);
    expect(await page.evaluate(() => window.__chatSync.finishReplayWait(true))).toBe(false);
    expect(await page.evaluate(() => window.__chatSync.historySyncing())).toBe(true);
    expect(await page.evaluate(() => window.__chatSync.finishReplayWait(false))).toBe(true);
    expect(await page.evaluate(() => window.__chatSync.historySyncing())).toBe(false);
  });

  test('cold boot replay of a started prompt binds to the cached echo instead of adding a copy', async ({ page }) => {
    await waitReady(page);
    // The cached echo record of the sent prompt has no request id (a killed WebView restarts from it).
    await page.evaluate((record) => window.__chatSync.productionSeed([record]), userRecord(1, 'cold boot question', '2026-09-19T10:00:00.000Z'));
    await expect(page.getByText('cold boot question')).toHaveCount(1);

    expect(await page.evaluate(() => window.__chatSync.connectTransport())).toBe(true);
    await page.evaluate(() => window.__chatSync.beginHydration());
    const room = { eventStreamId: 'room-sync', replay: true };
    const frames = [
      { ...room, type: 'sdkPromptStarted', text: 'cold boot question', requestId: 'req-cold', fromQueue: false, remaining: 0, roomEventSeq: 1 },
      { ...room, type: 'sdkEvent', roomEventSeq: 2, event: { type: 'assistant', message: { content: [{ type: 'text', text: 'progress before the phone slept' }] } } },
    ];
    await page.evaluate((list) => {
      const sync = window.__chatSync;
      sync.emitViaTransport({ type: 'replayBatchStart', totalEvents: list.length, totalBatches: 1 });
      sync.emitViaTransport({ type: 'replayBatch', batchIndex: 0, totalBatches: 1, events: list });
      sync.emitViaTransport({ type: 'replayBatchEnd', totalEvents: list.length, totalBatches: 1 });
    }, frames);
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 1), [
      { ...userRecord(1, 'cold boot question', '2026-09-19T10:00:00.000Z'), requestId: 'req-cold' },
    ]);
    const resumed = await page.evaluate(() => window.__chatSync.productionResume('replay_complete'));
    expect(['success', 'unchanged', 'partial']).toContain(resumed.status);

    await expect(page.getByText('progress before the phone slept')).toHaveCount(1);
    await expect(page.getByText('cold boot question')).toHaveCount(1);
  });

  test('a replayed prompt that repeats an answered one is shown as a new turn', async ({ page }) => {
    await waitReady(page);
    // The cache holds a finished "continue" turn; the second "continue" was sent from another device.
    await page.evaluate((records) => window.__chatSync.productionSeed(records), [
      userRecord(1, 'continue', '2026-09-19T10:00:00.000Z'),
      assistantRecord(2, 'first answer', 5, '2026-09-19T10:00:01.000Z'),
    ]);
    await expect(page.getByText('first answer')).toHaveCount(1);

    expect(await page.evaluate(() => window.__chatSync.connectTransport())).toBe(true);
    await page.evaluate(() => window.__chatSync.beginHydration());
    const frames = [
      { eventStreamId: 'room-sync', replay: true, type: 'sdkPromptStarted', text: 'continue', requestId: 'req-second', fromQueue: false, remaining: 0, roomEventSeq: 9 },
    ];
    await page.evaluate((list) => {
      const sync = window.__chatSync;
      sync.emitViaTransport({ type: 'replayBatchStart', totalEvents: list.length, totalBatches: 1 });
      sync.emitViaTransport({ type: 'replayBatch', batchIndex: 0, totalBatches: 1, events: list });
      sync.emitViaTransport({ type: 'replayBatchEnd', totalEvents: list.length, totalBatches: 1 });
    }, frames);

    await expect(page.getByText('continue', { exact: true })).toHaveCount(2);
  });

  test('cold boot from the local mirror does not render a replayed delta answer twice', async ({ page }) => {
    await waitReady(page);
    const answer = 'Only the live re-measurement after a server restart is left.';
    const answerEvent = { type: 'assistant', streamTextMode: 'delta', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } };
    const usageEvent = { type: 'usage', usage: { input_tokens: 10, output_tokens: 5 }, final: true };
    // Local mirror shape: live records carry their room position but no history seq.
    const mirror = [
      { kind: 'localUser', text: 'measure it', createdAt: '2026-09-19T10:00:00.000Z' },
      { kind: 'sdk', eventStreamId: 'room-sync', roomEventSeq: 700, createdAt: '2026-09-19T10:00:01.000Z', event: answerEvent },
      { kind: 'sdk', eventStreamId: 'room-sync', roomEventSeq: 703, createdAt: '2026-09-19T10:00:02.000Z', event: usageEvent },
    ];
    await page.evaluate((records) => window.__chatSync.productionSeed(records), mirror);
    await expect(page.getByText(answer)).toHaveCount(1);

    expect(await page.evaluate(() => window.__chatSync.connectTransport())).toBe(true);
    await page.evaluate(() => window.__chatSync.beginHydration());
    const frames = [
      { type: 'sdkEvent', eventStreamId: 'room-sync', roomEventSeq: 700, event: answerEvent, replay: true },
      { type: 'sdkEvent', eventStreamId: 'room-sync', roomEventSeq: 703, event: usageEvent, replay: true },
    ];
    await page.evaluate((list) => {
      const sync = window.__chatSync;
      sync.emitViaTransport({ type: 'replayBatchStart', totalEvents: list.length, totalBatches: 1 });
      sync.emitViaTransport({ type: 'replayBatch', batchIndex: 0, totalBatches: 1, events: list });
      sync.emitViaTransport({ type: 'replayBatchEnd', totalEvents: list.length, totalBatches: 1 });
    }, frames);
    await page.evaluate((records) => window.__chatSync.productionPublish(records, 3), mirror.map((record, index) => ({ ...record, historySeq: index + 1 })));
    const resumed = await page.evaluate(() => window.__chatSync.productionResume('replay_complete'));
    expect(['success', 'unchanged', 'partial']).toContain(resumed.status);
    await expect(page.getByText(answer)).toHaveCount(1);
  });
});
