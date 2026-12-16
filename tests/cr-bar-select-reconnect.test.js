import assert from 'node:assert/strict';
import test from 'node:test';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

for (const width of [1280, 390]) {
  test(`bar select survives dialog portal moves and repeated selection at ${width}px`, async () => {
    const { pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
      await import(new URL('../components/ui/cr-bar-select.js', viewUrl));
      const container = document.createElement('section');
      container.id = 'select-dialog';
      const select = document.createElement('cr-bar-select');
      select.id = 'cooperation';
      select.options = [
        { value: 'independent', label: 'Independent' },
        { value: 'exchange', label: 'Exchange' },
        { value: 'collaborative', label: 'Collaborative' },
      ];
      select.value = 'independent';
      container.appendChild(select);
      document.getElementById('mount').appendChild(container);
      await select.updateComplete;
      // Chat initialization moves the already rendered dialog to the body.
      document.body.appendChild(container);
      await select.updateComplete;
    }, {
      viewport: { width, height: 844 },
      interact: async (page) => {
        const select = page.locator('#cooperation');
        const trigger = select.getByRole('button');
        for (const [value, label] of [['exchange', 'Exchange'], ['collaborative', 'Collaborative'], ['independent', 'Independent']]) {
          await trigger.click();
          const panel = page.locator('.cr-bar-select-modal:not([hidden])');
          await panel.getByRole('option', { name: label, exact: true }).click();
          assert.equal(await select.getAttribute('value'), value);
          assert.equal(await page.locator('.cr-bar-select-modal:not([hidden])').count(), 0);
          // Reconnect again: each click must toggle exactly once, with one live panel.
          await page.evaluate(async () => {
            const dialog = document.getElementById('select-dialog');
            dialog.remove();
            document.body.appendChild(dialog);
            await document.getElementById('cooperation').updateComplete;
          });
          assert.equal(await page.locator('.cr-bar-select-modal').count(), 1);
        }
        await trigger.press('ArrowDown');
        await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'option');
        await page.keyboard.press('End');
        await page.keyboard.press('Enter');
        assert.equal(await select.getAttribute('value'), 'collaborative');
      },
    });
    assert.deepEqual(pageErrors, []);
  });
}
