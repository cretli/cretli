import { test, expect } from '@playwright/test';
import { ensureMockNewChatEnvironment } from './chat-e2e-helpers.js';

const LONG = 'mcp__example_bridge__mcp__example_builtin__android_lease_with_a_long_name';

for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? 'touch' : 'mouse', () => {
    test.use({ viewport: { width: 390, height: 800 }, hasTouch, isMobile: hasTouch });

    test('chat block header keeps the chevron, time and buttons on the badge line', async ({ page }, testInfo) => {
      await ensureMockNewChatEnvironment(page);
      const rows = await page.evaluate(async (long) => {
        await customElements.whenDefined('cr-sdk-block');
        const host = document.createElement('div');
        host.id = 'header-probe';
        host.style.cssText = 'position:fixed;inset:0;z-index:99999;background:var(--cr-bg);padding:8px;display:grid;gap:8px;align-content:start';
        document.body.append(host);
        const cases = [
          { label: 'You', open: true },
          { label: 'Activity', activity: 'Token usage' },
          { label: 'Activity', activity: 'Calls 8 · Error · Commands × 3 · Other × 4 · File reads × 1 · Searches × 2' },
          { label: 'error', name: long, open: true },
        ];
        const blocks = cases.map(({ activity, ...props }) => {
          const block = Object.assign(document.createElement('cr-sdk-block'), props, { createdAt: new Date().toISOString() });
          if (activity) {
            block.className = 'sdk-has-activity';
            const text = document.createElement('span');
            text.slot = 'activity';
            text.textContent = activity;
            block.append(text);
          }
          host.append(block);
          return block;
        });
        await Promise.all(blocks.map((block) => block.updateComplete));
        await new Promise((resolve) => setTimeout(resolve, 300));
        const middle = (rect) => rect.top + rect.height / 2;
        return blocks.map((block) => {
          const summary = block.shadowRoot.querySelector('summary');
          const box = summary.getBoundingClientRect();
          const arrow = getComputedStyle(summary, '::before');
          const pad = parseFloat(getComputedStyle(summary).paddingTop);
          const badge = middle(block.shadowRoot.querySelector('.badge').getBoundingClientRect());
          const main = block.shadowRoot.querySelector('.summary-main').getBoundingClientRect();
          // A pseudo-element has no rect: the arrow starts where the first line starts.
          const arrowMiddle = main.top + parseFloat(arrow.marginTop) + parseFloat(arrow.height) / 2;
          return {
            align: getComputedStyle(summary).alignItems,
            arrow: arrowMiddle - badge,
            time: middle(block.shadowRoot.querySelector('.timestamp').getBoundingClientRect()) - badge,
            button: middle(block.shadowRoot.querySelector('.copy-btn').getBoundingClientRect()) - badge,
            wrapped: main.height > parseFloat(arrow.height) + 2 * parseFloat(arrow.marginTop) + 4,
            topGap: main.top - box.top - pad,
          };
        });
      }, LONG);
      await page.locator('#header-probe').screenshot({ path: testInfo.outputPath('header.png') });
      expect(rows.map((row) => row.wrapped)).toEqual([false, false, true, true]);
      for (const row of rows) {
        expect(row.align).toBe('flex-start');
        for (const key of ['arrow', 'time', 'button']) expect(Math.abs(row[key]), `${key} ${JSON.stringify(row)}`).toBeLessThanOrEqual(1);
      }
    });
  });
}
