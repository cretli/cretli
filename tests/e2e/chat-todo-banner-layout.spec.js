import fs from 'node:fs';
import { test, expect } from '@playwright/test';

for (const width of [390, 1440]) {
  test(`chat top banners align with stream cards at ${width}px`, async ({ page }) => {
    const bannerSource = fs.readFileSync(new URL('../../app_front/features/chat/chatTodoBanner.js', import.meta.url), 'utf8');
    const decisionSource = fs.readFileSync(new URL('../../app_front/features/chat/chatDecisionBanners.js', import.meta.url), 'utf8');
    await page.route('**/decision-banners-fixture.js', (route) => route.fulfill({
      contentType: 'text/javascript',
      body: decisionSource,
    }));
    await page.route('**/todo-banner-fixture.js', (route) => route.fulfill({
      contentType: 'text/javascript',
      body: bannerSource,
    }));
    await page.setViewportSize({ width, height: 844 });
    // Login loads the real UI primitives without opening or changing a user chat.
    await page.goto('/login');
    await page.addStyleTag({ url: '/dist/app/index.css' });
    await page.evaluate(async () => {
      await customElements.whenDefined('cr-bar-button');
      document.body.innerHTML = `<section id="chat-panel" class="active" style="display:flex;height:100dvh;padding:0">
        <div class="chat-tab-pane active" style="display:flex;flex-direction:column;flex:1;min-height:0">
          <button type="button" class="chat-delegation-parent-link">Back to planner</button>
          <div class="terminal-viewport-wrap">
            <div class="sdk-rich-chat-mount">
              <div class="sdk-rich-stream">
                <div id="first-card" class="sdk-rich-block--user">First message</div>
              </div>
            </div>
          </div>
          <div id="pending-bar-probe" style="margin: var(--cr-space-1) var(--chat-stream-inset-x, 0); height: 24px;"></div>
        </div>
      </section>`;
      const { createChatTodoBanner } = await import('/todo-banner-fixture.js');
      const mount = document.querySelector('.sdk-rich-chat-mount');
      const banner = createChatTodoBanner(
        { todoId: '12345678-1234-1234-1234-1234567890ab', _todoRowMeta: { '12345678-1234-1234-1234-1234567890ab': { title: 'Long task title that truncates cleanly' } } },
        { t: () => 'Open task', loadSummary: async () => null, onOpen: () => {} },
      );
      banner.sync();
      const stack = document.createElement('div');
      stack.className = 'chat-pinned-stack';
      stack.append(banner.root);
      mount.prepend(stack);
    });

    const banner = page.locator('.chat-todo-banner');
    const firstCard = page.locator('#first-card');
    const parentLink = page.locator('.chat-delegation-parent-link');
    await expect(banner).toBeVisible();

    const bannerBox = await banner.boundingBox();
    const cardBox = await firstCard.boundingBox();
    const parentLinkBox = await parentLink.boundingBox();
    const pendingBarBox = await page.locator('#pending-bar-probe').boundingBox();

    // Unscrolled: banner matches the exact width and horizontal edges of the message card below.
    expect(Math.abs(bannerBox.x - cardBox.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(bannerBox.width - cardBox.width)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(parentLinkBox.x - cardBox.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(pendingBarBox.x - cardBox.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(pendingBarBox.width - cardBox.width)).toBeLessThanOrEqual(0.5);
    expect(bannerBox.y + bannerBox.height).toBeLessThanOrEqual(cardBox.y);

    // Pending decisions stack under the task banner, one row each, and stay pinned with it.
    await page.evaluate(async () => {
      const { createChatDecisionBanners } = await import('/decision-banners-fixture.js');
      const decisions = createChatDecisionBanners({ id: 'chat' }, {
        t: (key) => (key.endsWith('Open') ? 'Answer' : 'Decision'),
        getDecisions: () => [{ id: 'a', title: 'Restart the server?' }, { id: 'b', title: 'A long second question that has to be truncated on a phone screen' }],
        subscribe: () => () => {},
        onOpen: (id) => { document.body.dataset.opened = id; },
      });
      const notices = document.createElement('div');
      notices.className = 'chat-pinned-notices';
      notices.append(decisions.root);
      document.querySelector('.chat-pinned-stack').append(notices);
      // Inline cards of both decisions, further down the transcript.
      const stream = document.querySelector('.sdk-rich-stream');
      for (const id of ['a', 'b']) {
        const host = document.createElement('cr-chat-widget');
        host.style.cssText = 'display:block;flex:none;height:120px';
        host.item = {}; // Loaded widget: the banners ignore its decision only while it is unknown.
        host.attachShadow({ mode: 'open' }).innerHTML = `<cr-decision-widget decision-id="${id}"></cr-decision-widget>`;
        const spacer = document.createElement('div');
        spacer.style.cssText = 'flex:none;height:900px';
        stream.append(host, spacer);
      }
      decisions.watch(document.querySelector('.sdk-rich-chat-mount'));
    });
    const rows = page.locator('.chat-decision-banner:not([hidden])');
    // Nothing is pinned while the cards are still in view or below.
    await expect(rows).toHaveCount(0);
    const scrollPast = (index) => page.evaluate((i) => {
      const mount = document.querySelector('.sdk-rich-chat-mount');
      const host = mount.querySelectorAll('cr-chat-widget')[i];
      mount.scrollTop += host.getBoundingClientRect().bottom - mount.getBoundingClientRect().top;
    }, index);
    await scrollPast(0);
    await expect(rows).toHaveCount(1);
    await scrollPast(1);
    await expect(rows).toHaveCount(2);
    const todoRow = await banner.boundingBox();
    const firstRow = await rows.nth(0).boundingBox();
    const secondRow = await rows.nth(1).boundingBox();
    expect(firstRow.y).toBeGreaterThanOrEqual(todoRow.y + todoRow.height);
    expect(secondRow.y).toBeGreaterThanOrEqual(firstRow.y + firstRow.height);
    expect(Math.abs(secondRow.width - todoRow.width)).toBeLessThanOrEqual(0.5);
    await rows.nth(1).locator('cr-bar-button').click();
    await expect(page.locator('body')).toHaveAttribute('data-opened', 'b');
    await page.screenshot({ path: `test-results/chat-pinned-banners-${width}.png` });
    await page.evaluate(() => { document.querySelector('.sdk-rich-chat-mount').scrollTop = 0; });
    await expect(rows).toHaveCount(0);
    await page.evaluate(() => { document.querySelector('.sdk-rich-stream').querySelectorAll(':scope > :not(#first-card)').forEach((el) => el.remove()); });

    // Overflow the scroll container (adds a vertical scrollbar on desktop) and scroll down.
    await page.evaluate(() => {
      const stream = document.querySelector('.sdk-rich-stream');
      for (let i = 0; i < 60; i += 1) {
        const card = document.createElement('div');
        card.className = 'sdk-rich-block--user';
        card.textContent = `Message ${i}`;
        stream.appendChild(card);
      }
      const mount = document.querySelector('.sdk-rich-chat-mount');
      mount.scrollTop = 400;
    });

    const scrolledBannerBox = await banner.boundingBox();
    const scrolledCardBox = await page.locator('.sdk-rich-stream > .sdk-rich-block--user').last().boundingBox();
    expect(Math.abs(scrolledBannerBox.x - scrolledCardBox.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(scrolledBannerBox.width - scrolledCardBox.width)).toBeLessThanOrEqual(0.5);
    // Sticky banner stays pinned at the top of the viewport while scrolled.
    expect(Math.abs(scrolledBannerBox.y - bannerBox.y)).toBeLessThanOrEqual(1);
  });
}
