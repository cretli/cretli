// Closed shadow roots are reachable only through chrome.dom.openOrClosedShadowRoot, stubbed here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';

const unavailable = !fs.existsSync(chromium.executablePath());
const ext = (file) => new URL(`../extensions/cretli-chrome/${file}`, import.meta.url).pathname;

async function setup(browser, withStub) {
  const page = await browser.newPage();
  await page.setContent('<main><x-gate id="gate"></x-gate></main>');
  await page.evaluate((stub) => {
    const roots = new WeakMap();
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function patched(init) {
      const root = attach.call(this, init);
      roots.set(this, root);
      return root;
    };
    if (stub) globalThis.chrome = { dom: { openOrClosedShadowRoot: (el) => roots.get(el) || null } };
  }, withStub);
  await page.evaluate(() => {
    const root = document.querySelector('x-gate').attachShadow({ mode: 'closed' });
    root.innerHTML = '<h2>Question text</h2><button id="yes">Yes</button><input type="password" value="PASSWORD_SECRET">';
    root.querySelector('#yes').onclick = () => { document.body.dataset.clicked = 'yes'; };
  });
  for (const file of ['page-read.js', 'content-script.js']) await page.addScriptTag({ path: ext(file) });
  return page;
}

test('closed shadow roots: invisible without chrome.dom, readable and clickable with it', { skip: unavailable, timeout: 30000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const plain = await setup(browser, false);
    const blind = await plain.evaluate(() => globalThis.__cretliExt.pageRead());
    assert.doesNotMatch(blind.text, /Question text/);

    const page = await setup(browser, true);
    const read = await page.evaluate(() => globalThis.__cretliExt.pageRead());
    assert.match(read.text, /Question text/);
    assert.doesNotMatch(read.text, /PASSWORD_SECRET/);
    assert.equal((await page.evaluate(() => globalThis.__cretliExt.click({ selector: '#yes' }))).clicked, true);
    assert.equal(await page.locator('body').getAttribute('data-clicked'), 'yes');
    assert.equal(
      (await page.evaluate(() => globalThis.__cretliExt.typeText({ selector: '#gate', text: 'x' }))).error,
      'E_FIELD_FORBIDDEN',
    );
  } finally {
    await browser.close();
  }
});
