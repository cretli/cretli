/**
 * Queued prompt card: the actions live in a footer outside the collapsible part,
 * stay in one row on a phone and the queue label does not wrap.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { runRichViewScenario } from './helpers/rich-view-chromium.js';

const SCENARIO = async ({ viewUrl }) => {
  const viewMod = await import(viewUrl);
  const mount = document.getElementById('mount');
  const calls = [];
  const record = (name) => (...args) => calls.push([name, ...args]);
  const rich = viewMod.createSdkRichView({ id: 'queue-footer' }, mount, {
    appendPlain() {},
    onSteerQueueItem: record('steer'),
    onForceSendQueueItem: record('force'),
    onMoveQueueItem: record('move'),
    onEditQueueItem: record('edit'),
    onHoldQueueItem: record('hold'),
    onRemoveQueueItem: record('remove'),
  });
  ['first', 'second', 'third'].forEach((text, i) => rich.appendQueuedPrompt(text, i + 1, { silent: true }));
  const blocks = [...mount.querySelectorAll('cr-sdk-block')];
  for (const block of blocks) {
    block.steerable = true;
    block.steerReady = true;
  }
  blocks[2].held = true;
  await Promise.all(blocks.map((block) => block.updateComplete));
  const root = blocks[1].shadowRoot;
  const buttons = [...root.querySelectorAll('.queue-footer button')];
  blocks[1].open = false;
  await blocks[1].updateComplete;
  const tops = buttons.map((button) => Math.round(button.getBoundingClientRect().top));
  const badge = root.querySelector('.badge');
  const out = {
    inSummary: root.querySelectorAll('summary .action-btn--steer, summary .action-btn--remove').length,
    rows: new Set(tops).size,
    visible: buttons.every((button) => button.getBoundingClientRect().height > 0),
    badgeLines: badge.getClientRects().length === 1 && badge.scrollWidth <= badge.clientWidth,
    badgeHeight: badge.getBoundingClientRect().height,
    overflow: root.querySelector('.queue-actions').scrollWidth - root.querySelector('.queue-actions').clientWidth,
    heldBadge: blocks[2].shadowRoot.querySelector('.badge').className,
  };
  buttons.forEach((button) => button.click());
  out.calls = calls;
  out.openAfterClicks = blocks[1].open;
  rich.promoteQueuedPrompt('first');
  await blocks[0].updateComplete;
  out.footerAfterPromote = !!blocks[0].shadowRoot.querySelector('.queue-footer');
  return out;
};

for (const width of [360, 412, 1000]) {
  test(`queue actions sit in a one-row footer at ${width}px`, async () => {
    const { result, pageErrors } = await runRichViewScenario(SCENARIO, {
      viewport: { width, height: 800 },
      hasTouch: width < 768,
      interact: process.env.QUEUE_FOOTER_SHOT
        ? async (page, value) => {
          await page.screenshot({ path: `${process.env.QUEUE_FOOTER_SHOT}-${width}.png` });
          return value;
        }
        : undefined,
      beforeScenario: process.env.QUEUE_FOOTER_SHOT
        ? async (page) => {
          await page.addStyleTag({ path: 'public/dist/app/index.css' });
          await page.addStyleTag({ content: '#mount{height:700px!important} body{display:block!important}' });
        }
        : undefined,
    });
    assert.deepEqual(pageErrors, []);
    assert.equal(result.inSummary, 0);
    assert.equal(result.rows, 1);
    assert.equal(result.visible, true);
    assert.equal(result.badgeLines, true);
    assert.ok(result.badgeHeight < 30, `badge height ${result.badgeHeight}`);
    assert.ok(result.overflow <= 0);
    assert.match(result.heldBadge, /\bwarn\b/);
    assert.deepEqual(result.calls, [
      ['steer', 'second'],
      ['force', 'second'],
      ['move', 'second', 'up'],
      ['move', 'second', 'down'],
      ['edit', 'second'],
      ['hold', 'second', true],
      ['remove', 'second'],
    ]);
    assert.equal(result.openAfterClicks, false);
    assert.equal(result.footerAfterPromote, false);
  });
}
