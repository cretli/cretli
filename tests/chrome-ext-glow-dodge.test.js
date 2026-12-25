// Real DOM regression: the "Stop agent" badge must not sit under the agent's own click.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { GLOW_COLOR, paintGlow } from '../extensions/cretli-chrome/glow.js';

const unavailable = !fs.existsSync(chromium.executablePath());
const HOST = '__cretli_agent_glow__';

for (const glowFirst of [true, false]) {
  test(`a button under the Stop badge is clickable when the glow is painted ${glowFirst ? 'before' : 'after'} the hit test`,
    { skip: unavailable, timeout: 30000 }, async () => {
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        await page.setContent('<button id="save" style="position:fixed;right:16px;bottom:16px;width:80px;height:40px">Save</button>');
        await page.addScriptTag({ path: 'extensions/cretli-chrome/content-script.js' });
        await page.evaluate(() => {
          window.stops = 0;
          globalThis.chrome = { runtime: { sendMessage: async () => { window.stops += 1; } } };
          document.querySelector('#save').onclick = () => { document.body.dataset.saved = 'yes'; };
        });
        const paint = (on) => page.evaluate(`(${paintGlow})(${on}, ${JSON.stringify(GLOW_COLOR)})`);
        const hit = () => page.evaluate(() => {
          const r = document.querySelector('#save').getBoundingClientRect();
          return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.id;
        });
        if (glowFirst) {
          await paint(true);
          assert.equal(await hit(), HOST, 'the badge covers the button before the agent aims at it');
        }
        const result = await page.evaluate(() => globalThis.__cretliExt.click({ selector: '#save', nativeButton: true, checkId: 1 }));
        assert.equal(result.error, undefined);
        // A later repaint (idle timer, next command) must stay clear of the same point.
        if (glowFirst) await paint(false);
        if (glowFirst) await page.evaluate(() => globalThis.__cretliExt.click({ selector: '#save', nativeButton: true, checkId: 2 }));
        await paint(true);
        assert.equal(await hit(), 'save');
        await page.mouse.click(result.point.x, result.point.y);
        assert.equal(await page.locator('body').getAttribute('data-saved'), 'yes');
        assert.equal(await page.evaluate(() => window.stops), 0);
      } finally { await browser.close(); }
    });
}
