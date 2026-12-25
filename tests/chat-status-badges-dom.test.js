import test from 'node:test';
import assert from 'node:assert/strict';
import { compile } from 'sass';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

test('chat cards show status on the badge and keep an even border in both themes', async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    const { createSdkRichView } = await import(viewUrl);
    const mount = document.getElementById('mount');
    const rich = createSdkRichView({ id: 'parent' }, mount, { appendPlain() {} });
    await rich.replayHistoryRecords([
      { kind: 'meta', variant: 'delegation', historySeq: 1,
        payload: JSON.stringify({ id: 'job', status: 'running', executor: {} }) },
      { kind: 'meta', variant: 'mailbox', historySeq: 2,
        payload: JSON.stringify({ id: 'reply', status: 'failed', body: 'Example' }) },
    ], { instant: true, source: 'test' });
    return ['dark', 'light'].map((theme) => {
      document.documentElement.dataset.theme = theme;
      return [...mount.querySelectorAll('.sdk-rich-delegation, .sdk-rich-mailbox')].map((card) => {
        const style = getComputedStyle(card);
        const badges = [...card.querySelectorAll('cr-badge')];
        return {
          even: style.borderLeft === style.borderRight,
          tones: badges.map((badge) => badge.getAttribute('tone')),
          styled: badges.every((badge) => getComputedStyle(badge).backgroundColor !== 'rgba(0, 0, 0, 0)'),
        };
      });
    });
  }, {
    viewport: { width: 360, height: 800 },
    beforeScenario: async (page) => {
      for (const file of ['tokens', 'features/chat/_sdk-rich-chat']) {
        await page.addStyleTag({ content: compile('app_front/css/' + file + '.scss').css });
      }
    },
  });
  assert.deepEqual(pageErrors, []);
  for (const cards of result) {
    assert.deepEqual(cards, [
      { even: true, tones: ['warn'], styled: true },
      { even: true, tones: ['status', 'error'], styled: true },
    ]);
  }
});

test('badges wrap long identifiers and links inside a narrow no-wrap container', async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    await import(viewUrl);
    const row = document.createElement('div');
    row.style.cssText = 'width: 132px; white-space: nowrap';
    document.body.append(row);
    const sizes = [];
    for (const attrs of ['outlined mono', 'pill tone="status"']) {
      const identifier = 'example'.repeat(12);
      row.innerHTML = `<cr-badge ${attrs}>${attrs.includes('mono') ? identifier : `<a href="#">${identifier}</a>`}</cr-badge>`;
      const badge = row.firstElementChild;
      await badge.updateComplete;
      sizes.push({
        fits: row.scrollWidth <= row.clientWidth && badge.scrollWidth <= badge.clientWidth,
        wraps: badge.clientHeight > 2 * parseFloat(getComputedStyle(badge).lineHeight),
      });
    }
    row.firstElementChild.hidden = true;
    return { sizes, hidden: row.firstElementChild.getClientRects().length === 0 };
  }, {
    viewport: { width: 320, height: 640 },
    beforeScenario: async (page) => {
      await page.addStyleTag({ content: compile('app_front/css/tokens.scss').css });
    },
  });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result.sizes, [{ fits: true, wraps: true }, { fits: true, wraps: true }]);
  assert.equal(result.hidden, true);
});

test('message actions stay together and alerts wrap on touch screens', async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    await import(viewUrl);
    await import('/app_front/components/ui/cr-alert.js');
    const card = document.createElement('cr-sdk-block');
    Object.assign(card, {
      label: 'Child chat', variant: 'user', createdAt: new Date().toISOString(),
      refCopyable: true, speakable: true, forkable: true, passable: true,
      sourceTitle: 'Example '.repeat(30), sourceHref: '#', open: true,
    });
    const alert = document.createElement('cr-alert');
    alert.textContent = 'example'.repeat(30);
    alert.setAttribute('tone', 'error');
    alert.setAttribute('role', 'alert');
    document.body.append(card, alert);
    await Promise.all([card.updateComplete, alert.updateComplete]);
    const root = card.shadowRoot;
    const buttons = [...root.querySelectorAll('summary button')];
    return [280, 366, 800].map((width) => {
      card.style.width = alert.style.width = width + 'px';
      const rects = buttons.map((button) => button.getBoundingClientRect());
      return {
        fits: card.scrollWidth <= width && alert.scrollWidth <= width,
        rows: new Set(rects.map((rect) => rect.top)).size,
        buttons: rects.length,
        equal: rects.every((rect) => rect.width === rects[0].width && rect.height === rect.width),
        styled: getComputedStyle(alert).borderStyle === 'solid',
      };
    });
  }, {
    hasTouch: true,
    beforeScenario: async (page) => {
      await page.addStyleTag({ content: compile('app_front/css/tokens.scss').css });
    },
  });
  assert.deepEqual(pageErrors, []);
  for (const row of result) {
    assert.deepEqual(row, { fits: true, rows: 1, buttons: 6, equal: true, styled: true });
  }
});
