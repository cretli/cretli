// Real DOM regression for composed-tree reads and actions in open shadow roots.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';

const unavailable = !fs.existsSync(chromium.executablePath());

test('open shadow roots: text, wireframe, refs, selectors, slots and privacy guards', { skip: unavailable, timeout: 30000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<main><x-catalog id="catalog"><span slot="label">Slotted catalog</span><button id="unassigned">Unassigned secret</button></x-catalog></main>');
    await page.evaluate(() => {
      const catalog = document.querySelector('x-catalog');
      const root = catalog.attachShadow({ mode: 'open' });
      root.innerHTML = `<section><slot name="label"></slot><h2>Products</h2><x-product></x-product>
        <label for="query">Search products</label><input id="query" value="INPUT_SECRET">
        <textarea>TEXTAREA_SECRET</textarea><div contenteditable>EDITABLE_SECRET</div>
        <div id="scroller" style="height:40px;overflow:auto"><div style="height:500px">Scroll products</div></div></section>`;
      const product = root.querySelector('x-product').attachShadow({ mode: 'open' });
      product.innerHTML = '<button id="buy">Buy mug</button><button class="duplicate">One</button><button class="duplicate">Two</button><input type="password" value="PASSWORD_SECRET">';
      product.querySelector('#buy').onclick = () => { document.body.dataset.clicked = 'yes'; };
      const hidden = document.createElement('x-hidden');
      hidden.hidden = true;
      hidden.attachShadow({ mode: 'open' }).innerHTML = '<button id="hidden">HIDDEN_SECRET</button>';
      document.body.append(hidden);
      const editable = document.createElement('x-editor');
      editable.setAttribute('contenteditable', 'true');
      editable.attachShadow({ mode: 'open' }).innerHTML = '<button id="editor">EDITOR_SECRET</button>';
      document.body.append(editable);
      const closed = document.createElement('x-closed');
      closed.attachShadow({ mode: 'closed' }).innerHTML = '<button>CLOSED_SECRET</button>';
      document.body.append(closed);
    });
    for (const file of ['page-read.js', 'content-script.js']) {
      await page.addScriptTag({ path: new URL(`../extensions/cretli-chrome/${file}`, import.meta.url).pathname });
    }
    const read = await page.evaluate(() => globalThis.__cretliExt.pageRead());
    assert.match(read.text, /Products/);
    assert.match(read.text, /Buy mug/);
    assert.equal(read.text.split('Slotted catalog').length, 2, 'assigned text appears once');
    assert.doesNotMatch(read.text, /SECRET|Unassigned/);
    const selected = await page.evaluate(() => globalThis.__cretliExt.pageRead({ selector: '#catalog, #buy' }));
    assert.equal(selected.text.split('Buy mug').length, 2, 'cross-root selector ancestors are deduplicated');
    const wireframe = await page.evaluate(() => globalThis.__cretliExt.pageRead({ mode: 'wireframe' }));
    const flatten = (nodes) => nodes.flatMap((node) => [node, ...flatten(node.children || [])]);
    const controls = flatten(wireframe.nodes);
    const buy = controls.find((node) => node.text === 'Buy mug');
    assert.ok(buy?.ref);
    assert.equal(controls.find((node) => node.tag === 'input')?.label, 'Search products');
    assert.doesNotMatch(JSON.stringify(wireframe), /SECRET|Unassigned/);
    assert.equal((await page.evaluate((ref) => globalThis.__cretliExt.click({ ref }), buy.ref)).clicked, true);
    assert.equal(await page.locator('body').getAttribute('data-clicked'), 'yes');
    assert.equal((await page.evaluate(() => globalThis.__cretliExt.click({ selector: '.duplicate' }))).error, 'E_SELECTOR');
    assert.equal((await page.evaluate(() => globalThis.__cretliExt.click({ selector: '#buy' }))).clicked, true);
    assert.equal((await page.evaluate(() => globalThis.__cretliExt.typeText({ selector: '#catalog', text: 'blocked' }))).error, 'E_FIELD_FORBIDDEN');
    const elems = await page.evaluate(() => globalThis.__cretliExt.listElements());
    assert.ok(elems.elements.some((el) => el.ref === buy.ref));
    assert.doesNotMatch(JSON.stringify(elems), /SECRET|Unassigned/);
    assert.equal((await page.evaluate(() => globalThis.__cretliExt.typeText({ selector: '#query', text: 'mug', clear: true }))).typed, 3);
    assert.equal((await page.evaluate(() => globalThis.__cretliExt.scrollPage({ selector: '#scroller', to: 'bottom' }))).at_end, true);
    for (const args of [{ text: 'Buy mug' }, { selector: '#buy' }]) {
      assert.equal((await page.evaluate((opts) => globalThis.__cretliExt.waitCheck(opts), args)).present, true);
    }
    for (const args of [{ text: 'PASSWORD_SECRET' }, { selector: '#hidden' }, { selector: '#unassigned' }]) {
      assert.equal((await page.evaluate((opts) => globalThis.__cretliExt.waitCheck(opts), args)).present, false);
    }
    await page.evaluate(() => document.querySelector('x-catalog').remove());
    assert.equal((await page.evaluate((ref) => globalThis.__cretliExt.click({ ref }), buy.ref)).error, 'E_STALE_REF');
  } finally {
    await browser.close();
  }
});
