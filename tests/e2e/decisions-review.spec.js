import { test, expect } from '@playwright/test';
import { ensureAuthenticatedPage } from './chat-e2e-helpers.js';
import { buildScopedPanelPath, ensureScopedRouteContext } from './spa-route-helpers.js';

/**
 * Backlog review ("ask one by one"): shortcut → one triage card → answer → next card, on desktop and at
 * phone width. The decisions API is mocked with fixture cards; the mock plays the server's role (head of
 * `?review=1`, 409 when a card was already answered), which the UI only displays.
 */
function triageCard(id, title, revision) {
  return {
    id, revision, status: 'pending', kind: 'triage_proposal', title, workspaceFolder: '',
    summary: `Context of ${title}: stale for 40 days.`,
    evidence: [{ label: 'Last activity', summary: 'No commits since 2026-10-19' }],
    options: [
      { id: 'defer', label: 'Defer', effect: 'Status deferred until next month', risk: 'medium', reversible: false },
      { id: 'ready', label: 'Mark ready', effect: 'Status ready with a note', risk: 'medium', reversible: false },
      { id: 'port', label: 'Port to current code', effect: 'New idea leaf linked to this todo', risk: 'medium', reversible: false },
    ],
    recommended: 'ready', why: 'The work is still relevant and unblocked.', otherOption: { id: '__other__', label: 'Other answer' },
    subject: { todoId: `todo-${id}` },
  };
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {{ conflictOnFirst?: boolean }} [opts]
 */
async function mockDecisions(page, { conflictOnFirst = false } = {}) {
  // The Todo list itself is not under test: an empty fixture keeps the shortcut independent of the
  // shared e2e data dir (workspaces added by other specs may share a todo folder and raise an error dialog).
  await page.route(/\/api\/todos(?:\?.*)?$/, (route) => (route.request().method() === 'GET'
    ? route.fulfill({ json: { ok: true, items: [] } })
    : route.continue()));
  const state = { queue: [triageCard('t-1', 'Old parser cleanup', 3), triageCard('t-2', 'Flaky upload retry', 7)], answers: [], conflictSent: false };
  await page.route('**/api/decisions**', async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (url.pathname === '/api/decisions/policy') return route.fulfill({ json: { ok: true, policy: { triageDailyLimit: 10 } } });
    if (url.pathname === '/api/decisions/metrics') return route.fulfill({ json: { ok: true, metrics: null } });
    if (url.pathname === '/api/decisions/history') return route.fulfill({ json: { ok: true, items: [] } });
    if (url.pathname === '/api/decisions' && method === 'GET') {
      const items = url.searchParams.get('review') === '1' ? state.queue.slice(0, 1) : state.queue;
      return route.fulfill({ json: {
        ok: true, revision: 10 - state.queue.length, items, autonomy: { gesturesLeft: 50, nextIsControl: false },
        ...(url.searchParams.get('review') === '1' ? { review: { headId: state.queue[0]?.id || null, pending: state.queue.length } } : {}),
      } });
    }
    if (method === 'POST' && url.pathname.startsWith('/api/decisions/')) {
      const id = decodeURIComponent(url.pathname.split('/').pop() || '');
      const body = JSON.parse(route.request().postData() || '{}');
      state.answers.push({ id, ...body });
      if (conflictOnFirst && !state.conflictSent) {
        // Another device answered this card first: the server refuses and the head moves on.
        state.conflictSent = true;
        state.queue = state.queue.filter((card) => card.id !== id);
        return route.fulfill({ status: 409, json: { ok: false, code: 'CONFLICT', error: 'Decision is stale' } });
      }
      state.queue = state.queue.filter((card) => card.id !== id);
      return route.fulfill({ json: { ok: true, decisionId: id, optionId: body.optionId } });
    }
    return route.continue();
  });
  return state;
}

test('backlog review: Todo shortcut, one card at a time, recommended first, answer, next card, other answer', async ({ page }) => {
  await ensureAuthenticatedPage(page);
  const scope = await ensureScopedRouteContext(page.request);
  const state = await mockDecisions(page);
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'todo'));

  const shortcut = page.locator('#todo-review-backlog-btn');
  await expect(shortcut).toBeVisible();
  await expect(shortcut).toContainText('(2)');
  await shortcut.click();

  const review = page.locator('cr-decision-review');
  const card = review.locator('[data-review-card-id]');
  await expect(card).toHaveAttribute('data-review-card-id', 't-1');
  await expect(card).toContainText('Old parser cleanup');
  await expect(card).toContainText('stale for 40 days');
  await expect(card).toContainText('No commits since 2026-10-19');
  // Evidence without a URL has no link.
  await expect(card.locator('.evidence a')).toHaveCount(0);
  await expect(review.getByTestId('review-progress')).toContainText('2');
  await expect(review.getByTestId('review-progress')).toContainText('10');
  // Exactly one card is shown, and the recommended option comes first.
  await expect(page.locator('cr-decision-review [data-review-card-id]')).toHaveCount(1);
  const optionIds = await review.locator('.option').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-option-id')));
  expect(optionIds).toEqual(['ready', 'defer', 'port']);

  // Nothing is sent before the explicit "Answer".
  await review.locator('.option[data-option-id="defer"]').click();
  await expect(review.locator('.option[data-option-id="defer"]')).toHaveAttribute('aria-pressed', 'true');
  expect(state.answers).toHaveLength(0);
  await review.getByTestId('review-send').click();
  await expect.poll(() => state.answers.length).toBe(1);
  expect(state.answers[0]).toMatchObject({ id: 't-1', optionId: 'defer', expectedRevision: 3, gesture: false, detailsOpened: true });

  // The next head card replaces the answered one.
  await expect(card).toHaveAttribute('data-review-card-id', 't-2');
  await expect(card).toContainText('Flaky upload retry');
  await expect(review.locator('.option[aria-pressed="true"]')).toHaveCount(0);

  // "Other answer" is sent as free text.
  await review.getByTestId('review-other').locator('textarea').fill('Split it into two smaller leaves');
  await review.getByTestId('review-send-other').click();
  await expect.poll(() => state.answers.length).toBe(2);
  expect(state.answers[1]).toMatchObject({ id: 't-2', optionId: '__other__', reason: 'Split it into two smaller leaves', expectedRevision: 7 });

  await expect(review.locator('[data-review-card-id]')).toHaveCount(0);
  await expect(review.locator('.empty')).toBeVisible();
  await expect(shortcut).toBeHidden();

  // Leaving the review returns to the regular list.
  await review.getByTestId('review-leave').click();
  await expect(page.locator('cr-decision-review')).toHaveCount(0);
});

test('backlog review at phone width: fits the screen and explains a 409 before the next card', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureAuthenticatedPage(page);
  const scope = await ensureScopedRouteContext(page.request);
  const state = await mockDecisions(page, { conflictOnFirst: true });
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'decisions'));

  const open = page.getByTestId('decisions-review-open');
  await expect(open).toBeVisible();
  await expect(open).toContainText('(2)');
  await open.click();

  const review = page.locator('cr-decision-review');
  const card = review.locator('[data-review-card-id]');
  await expect(card).toHaveAttribute('data-review-card-id', 't-1');

  // Card, options and actions fit the phone width (no horizontal scroll).
  const stack = page.locator('cr-decision-stack');
  expect(await stack.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const boxes = await review.locator('.option, cr-bar-button').evaluateAll((nodes) => nodes
    .filter((node) => node.getBoundingClientRect().width > 0)
    .map((node) => { const box = node.getBoundingClientRect(); return { right: box.right, height: box.height }; }));
  expect(boxes.length).toBeGreaterThan(0);
  for (const box of boxes) {
    expect(box.right).toBeLessThanOrEqual(390);
    expect(box.height).toBeGreaterThanOrEqual(30);
  }

  await review.locator('.option[data-option-id="ready"]').click();
  await review.getByTestId('review-send').click();
  await expect.poll(() => state.answers.length).toBe(1);
  // The server refused (someone else answered first): readable message, then the current head.
  await expect(review.locator('.message[data-tone="error"]')).toBeVisible();
  await expect(card).toHaveAttribute('data-review-card-id', 't-2');

  await review.locator('.option').first().click();
  await review.getByTestId('review-send').click();
  await expect.poll(() => state.answers.length).toBe(2);
  expect(state.answers[1]).toMatchObject({ id: 't-2', optionId: 'ready', expectedRevision: 7 });
  await expect(review.locator('.empty')).toBeVisible();
});
