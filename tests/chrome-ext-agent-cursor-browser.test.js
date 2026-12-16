// Exercise actual animation, top-layer visibility and persistence in a disposable browser.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { paintAgentCursor } from '../extensions/cretli-chrome/agent-cursor.js';

test('cursor stays above dialogs, moves before arrival and remains visible between actions', {
  skip: !fs.existsSync(chromium.executablePath()), timeout: 10000,
}, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 }, reducedMotion: 'reduce' });
    await page.setContent('<style>body{transform:translateX(20px)}</style><dialog><button>Target</button></dialog>');
    await page.evaluate(() => document.querySelector('dialog').showModal());
    const target = await page.locator('button').boundingBox();
    const pending = page.evaluate(paintAgentCursor, {
      action: 'show', rect: { x: target.x, y: target.y, w: target.width, h: target.height },
      moveMs: 700, lingerMs: 100, click: true, label: 'Klik', motion: 'full',
    });
    await page.waitForFunction(() => !!globalThis.__cretliAgentCursorState?.animation);
    const during = await page.evaluate(() => {
      const state = globalThis.__cretliAgentCursorState;
      return { x: state.cursor.getBoundingClientRect().x, top: state.host.matches(':popover-open'),
        width: state.cursor.getBoundingClientRect().width, events: getComputedStyle(state.cursor).pointerEvents };
    });
    assert.equal(during.top, true, 'the pointer is in the top layer above the modal');
    assert.equal(during.width, 28);
    assert.equal(during.events, 'none');
    assert.ok(during.x > target.x + target.width / 2 + 20, 'the pointer is still travelling from the corner');
    const done = await pending;
    assert.equal(done.moveMs, 700);
    await page.waitForFunction(() => globalThis.__cretliAgentCursorState?.label.textContent === 'Cretli agent');
    const arrived = await page.evaluate(() => {
      const state = globalThis.__cretliAgentCursorState;
      return { connected: state.host.isConnected, x: state.cursor.getBoundingClientRect().x,
        y: state.cursor.getBoundingClientRect().y, display: getComputedStyle(state.cursor).display,
        outline: state.box.className, frames: state.animation.effect.getKeyframes().length };
    });
    assert.equal(arrived.connected, true);
    assert.notEqual(arrived.display, 'none');
    assert.ok(Math.abs(arrived.x - (target.x + target.width / 2)) < 1);
    assert.ok(Math.abs(arrived.y - (target.y + target.height / 2)) < 1);
    assert.equal(arrived.outline, 'box hidden');
    assert.equal(arrived.frames, 17);
    // The overlay never intercepts the real target's click.
    await page.locator('button').click();
    await page.evaluate(paintAgentCursor, { action: 'hide' });
    assert.equal(await page.locator('#__cretli_agent_cursor__').count(), 0);
  } finally {
    await browser.close();
  }
});
