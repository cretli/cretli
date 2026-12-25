import { test, expect } from '@playwright/test';
import { ensureMockNewChatEnvironment, ensureSidebarOpen } from './chat-e2e-helpers.js';

test('dialog panels fit the viewport and keep the footer accessible above the keyboard', async ({ page }, testInfo) => {
  await ensureMockNewChatEnvironment(page);
  await ensureSidebarOpen(page);
  await page.locator('.sidebar-workspace-new-btn').first().click();
  const panel = page.locator('#chat-new-modal cr-dialog');
  await expect(panel).toBeVisible();
  for (const [width, height, keyboard] of [[1440, 900, 0], [390, 844, 0], [320, 640, 280], [700, 360, 0]]) {
    await page.setViewportSize({ width, height });
    await panel.evaluate((el, inset) => el.parentElement.style.setProperty('--cr-keyboard-offset', inset + 'px'), keyboard);
    await panel.locator('#chat-new-message-input').focus();
    const metrics = await panel.evaluate(el => {
      const form = el.querySelector('form');
      const footer = el.querySelector('.chat-settings-actions');
      form.scrollTop = form.scrollHeight;
      return {
        overflow: form.scrollWidth - form.clientWidth,
        bottom: footer.getBoundingClientRect().bottom,
        top: el.getBoundingClientRect().top,
        visible: form.clientHeight,
        buttons: [...footer.children].map(node => node.getBoundingClientRect().height),
      };
    });
    await panel.screenshot({ path: testInfo.outputPath('dialog-' + width + '.png') });
    expect(metrics.overflow).toBeLessThanOrEqual(1);
    expect(metrics.top).toBeGreaterThanOrEqual(0);
    expect(metrics.bottom).toBeLessThanOrEqual(height - keyboard);
    expect(metrics.visible).toBeGreaterThan(70);
    expect(metrics.buttons[0]).toBe(metrics.buttons[1]);
  }
});

test('static dialog panels keep actions and content within the phone width', async ({ page }, testInfo) => {
  await ensureMockNewChatEnvironment(page);
  await page.setViewportSize({ width: 360, height: 640 });
  // Move each real panel out of its inactive tab without triggering the underlying operation.
  const panels = await page.locator('cr-dialog[panel].chat-settings-dialog')
    .evaluateAll(nodes => nodes.map(node => node.parentElement.id));
  expect(panels.length).toBeGreaterThan(8);
  for (const id of panels) {
    const panel = page.locator('#' + id + ' > cr-dialog');
    await panel.evaluate(el => {
      const root = el.parentElement;
      document.body.append(root);
      root.hidden = false;
    });
    await expect(panel, id).toBeVisible({ timeout: 3000 });
    if (id === 'chat-settings-modal') {
      const title = panel.locator('#chat-settings-title-input input');
      const idle = await title.evaluate(el => getComputedStyle(el).borderTopColor);
      await title.focus();
      await expect(title).not.toHaveCSS('border-top-color', idle);
      await title.blur();
    }
    await panel.screenshot({ animations: 'disabled', path: testInfo.outputPath(id + '.png') });
    const dimensions = await panel.evaluate(el => ({
      width: el.getBoundingClientRect().width,
      overflow: el.scrollWidth - el.clientWidth,
    }));
    expect.soft(dimensions.width, id).toBeLessThanOrEqual(360);
    expect.soft(dimensions.overflow, id).toBeLessThanOrEqual(1);
    await panel.evaluate(el => { el.parentElement.hidden = true; });
  }
});

test('shared dialog keeps long content between its header and actions', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  await page.setViewportSize({ width: 360, height: 640 });
  await page.evaluate(() => {
    const dialog = document.createElement('cr-dialog');
    dialog.id = 'layout-fixture';
    dialog.heading = 'A long dialog heading that wraps on small screens';
    dialog.closable = true;
    dialog.style.setProperty('--cr-keyboard-offset', '250px');
    dialog.innerHTML = `
      <cr-form-field>
        <label slot="label" for="example-value">Project</label>
        <cr-switch slot="action" aria-label="Recent first"></cr-switch>
        <input id="example-value" aria-describedby="example-hint example-error">
        <p id="example-hint" slot="hint">A short hint</p>
        <p id="example-error" slot="error" role="alert"></p>
      </cr-form-field>
      <p>${'Long content '.repeat(120)}</p>
      <cr-bar-button slot="actions">Cancel</cr-bar-button>
      <cr-bar-button slot="actions" variant="primary">Save changes</cr-bar-button>`;
    document.body.append(dialog);
    dialog.show();
  });
  const dialog = page.locator('#layout-fixture');
  await expect(dialog.locator('#example-error')).toBeHidden();
  await dialog.locator('#example-error').evaluate(el => { el.textContent = 'Required'; });
  await expect(dialog.locator('#example-error')).toBeVisible();
  await dialog.locator('label[for="example-value"]').click();
  await expect(dialog.locator('#example-value')).toBeFocused();
  const body = dialog.locator('.body');
  const footer = dialog.locator('.actions');
  const before = await footer.boundingBox();
  expect(before.y + before.height).toBeLessThanOrEqual(390);
  expect(await body.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; })).toBeGreaterThan(0);
  expect(await footer.boundingBox()).toEqual(before);
  await dialog.locator('.close').click();
  await expect(dialog.locator('.dialog')).toBeHidden();
});

test('both dropdown menus match the field size on mobile', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    const dialog = document.createElement('cr-dialog');
    dialog.id = 'select-fixture';
    dialog.heading = 'Select example';
    for (const tag of ['cr-bar-select', 'cr-searchable-select']) {
      const field = document.createElement(tag);
      field.options = [{ label: 'Selected', value: 'a' }, { label: 'Second', value: 'b' }];
      field.value = 'a';
      field.searchThreshold = 0;
      dialog.append(field);
    }
    document.body.append(dialog);
    dialog.show();
  });
  for (const tag of ['cr-bar-select', 'cr-searchable-select']) {
    const trigger = page.locator('#select-fixture ' + tag + ' .trigger');
    await expect(trigger).toHaveCSS('font-size', '14px');
    await trigger.click();
    const menu = page.locator('.' + tag + '-modal:visible');
    const selected = menu.getByRole('option', { selected: true });
    await expect(selected.locator('.chat-list-item-title')).toHaveCSS('font-size', '14px');
    await expect(selected.locator('.chat-list-item-title')).toHaveCSS('font-weight', '600');
    if (tag === 'cr-searchable-select') await expect(menu.locator('input')).toHaveCSS('font-size', '14px');
    await menu.getByRole('option', { name: 'Second' }).click();
    await expect(trigger).toContainText('Second');
  }
});

test('Polish project picker and switch align in the light theme', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem('cretli-lang', 'pl');
    localStorage.setItem('cretli-theme', 'light');
  });
  await ensureMockNewChatEnvironment(page);
  await ensureSidebarOpen(page);
  await page.locator('.sidebar-workspace-new-btn').first().click();
  const panel = page.locator('#chat-new-modal cr-dialog');
  await expect(panel.locator('#chat-new-heading')).toHaveText('Nowy czat');
  await expect(page.locator('body')).toHaveClass(/theme-light/);
  // Exercise the long label without adding workspaces to the shared test server.
  await panel.evaluate(el => {
    for (const id of ['chat-new-project', 'chat-new-workspace-row', 'chat-new-workspace-sort']) {
      el.querySelector('#' + id).hidden = false;
    }
    const picker = el.querySelector('#chat-new-workspace-picker');
    picker.items = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }];
    picker.value = 'a';
  });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 740 });
    const label = panel.locator('#chat-new-workspace-heading');
    const toggle = panel.getByRole('switch', { name: 'Ostatnie pierwsze' });
    await expect(toggle).toBeVisible();
    await expect(panel.locator('#chat-new-workspace-picker .chip[aria-selected="true"]')).toHaveCSS('font-size', '14px');
    await expect(panel.locator('#chat-new-agent-model .trigger')).toHaveCSS('font-size', '14px');
    const center = async node => {
      const box = await node.boundingBox();
      return box.y + box.height / 2;
    };
    expect(Math.abs(await center(label) - await center(toggle))).toBeLessThan(1);
    expect(await panel.locator('form').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const tools = await panel.locator('.chat-new-tool-btn:visible').evaluateAll(nodes =>
      nodes.map(node => node.getBoundingClientRect().top));
    expect(tools).toHaveLength(4);
    expect(tools[2]).toBe(tools[3]);
    if (width === 390) expect(new Set(tools).size).toBe(1);
    const message = panel.locator('#chat-new-message-input');
    expect(await message.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    await panel.screenshot({ path: testInfo.outputPath('chat-pl-' + width + '.png') });
  }
});

test('keyboard navigation stays in the top dialog and restores each opener', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  await page.evaluate(() => {
    const opener = document.createElement('button');
    opener.id = 'dialog-opener';
    document.body.append(opener);
    opener.focus();
    const lower = document.createElement('cr-dialog');
    lower.id = 'lower-dialog';
    lower.innerHTML = '<cr-bar-button>Open</cr-bar-button>';
    document.body.append(lower);
    lower.show();
  });
  const lowerButton = page.locator('#lower-dialog button');
  await lowerButton.focus();
  await page.evaluate(() => {
    const dialog = document.createElement('cr-dialog');
    dialog.id = 'upper-dialog';
    dialog.closable = true;
    dialog.innerHTML = '<cr-bar-select></cr-bar-select><cr-searchable-select></cr-searchable-select><button slot="actions">Done</button>';
    for (const field of dialog.querySelectorAll('cr-bar-select, cr-searchable-select')) {
      field.options = [{ label: 'First', value: 'a' }, { label: 'Second', value: 'b' }];
      field.searchThreshold = 0;
    }
    dialog.open = true;
    document.body.append(dialog);
  });
  const upper = page.locator('#upper-dialog');
  await page.keyboard.press('Shift+Tab');
  await expect(upper.locator('[slot=actions]')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(upper.locator('.close')).toBeFocused();
  for (const tag of ['cr-bar-select', 'cr-searchable-select']) {
    const trigger = upper.locator(tag + ' .trigger');
    await trigger.click();
    const menu = page.locator('.' + tag + '-modal:visible');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
  }
  await page.keyboard.press('Escape');
  await expect(upper.locator('.dialog')).toBeHidden();
  await expect(lowerButton).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#dialog-opener')).toBeFocused();
});

test('persistent dialogs and choices handle backdrop and Escape separately', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  await page.evaluate(() => {
    const dialog = document.createElement('cr-dialog');
    dialog.id = 'choice-fixture';
    dialog.persistent = true;
    dialog.setAttribute('no-backdrop-close', '');
    document.body.append(dialog);
    dialog.show();
  });
  const dialog = page.locator('#choice-fixture');
  await expect(dialog.locator('.dialog')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog.locator('.dialog')).toBeVisible();
  await dialog.evaluate(el => { el.persistent = false; });
  await dialog.locator('.backdrop').click({ position: { x: 4, y: 4 } });
  await expect(dialog.locator('.dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog.locator('.dialog')).toBeHidden();
});

test('toolbar, form and dialog controls match the sidebar frame on phone and desktop', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  await ensureSidebarOpen(page);
  const reference = page.locator('#sidebar-view-modes .strip');
  await expect(reference).toBeVisible();
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await ensureSidebarOpen(page);
    const height = (await reference.boundingBox()).height;
    expect(height).toBeGreaterThan(24);
    for (const scope of ['panel-toolbar', 'cr-form', 'cr-uniform-controls', 'cr-dialog']) {
      const metrics = await page.evaluate(async name => {
        const container = document.createElement(name === 'cr-dialog' ? name : 'div');
        if (name === 'cr-dialog') container.setAttribute('panel', '');
        else container.className = name;
        container.innerHTML = `
          <cr-bar-button>Action</cr-bar-button>
          <cr-bar-button size="small">Action</cr-bar-button>
          <cr-icon-button aria-label="Filter"></cr-icon-button>
          <cr-bar-input></cr-bar-input>
          <cr-bar-input type="search"></cr-bar-input>
          <cr-bar-select size="sm"></cr-bar-select>
          <cr-searchable-select></cr-searchable-select>
          <cr-switch>Enable</cr-switch>
          <cr-checkbox>Include</cr-checkbox>
          <cr-segmented-control compact><button value="one">One</button></cr-segmented-control>
          ${name === 'cr-form' ? '<input type="text"><select><option>One</option></select>' : ''}`;
        // Settings can pass the outer field height down to a nested form.
        if (name === 'cr-form') container.style.setProperty('--cr-control-height', 'var(--cr-standard-control-height)');
        document.body.append(container);
        try {
          const controls = [...container.children];
          await Promise.all([container, ...controls].map(el => el.updateComplete));
          await Promise.all(container.getAnimations().map(animation => animation.finished));
          return controls.map(el => {
            const node = ['cr-switch', 'cr-checkbox'].includes(el.localName)
              ? el : el.shadowRoot?.querySelector('[part="control"]') || el;
            return {
              tag: el.localName,
              search: el.matches('cr-bar-input[type="search"]'),
              height: node.getBoundingClientRect().height,
              font: getComputedStyle(node).fontSize,
            };
          });
        } finally {
          container.remove();
        }
      }, scope);
      const search = metrics.find(item => item.search);
      for (const item of metrics) {
        expect(item.height, `${width} ${scope} ${item.tag}`).toBeCloseTo(height, 1);
        if (['cr-bar-button', 'cr-bar-select', 'cr-searchable-select'].includes(item.tag)) {
          expect(item.font, `${width} ${scope} ${item.tag}`).toBe(search.font);
        }
      }
    }
  }
});
