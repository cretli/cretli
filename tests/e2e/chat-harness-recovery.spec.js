import { test, expect } from '@playwright/test';
import { build } from 'esbuild';

// Exercise the real decision UI and run lifecycle without starting a paid agent.
test('a provider limit offers one handoff and leaves the source alone on dismissal', async ({ page }) => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import { mountHarnessRecovery } from './app_front/features/chat/views/harnessRecoveryBanner.js';
      import { syncHarnessRecovery } from './app_front/features/chat/harnessRecovery.js';
      const chat = { id: 'source', agentTransport: 'first' };
      window.calls = [];
      window.failRun = runId => syncHarnessRecovery(chat, {
        type: 'sdkRunFinished', runId, status: 'error', lastErrorMessage: 'Individual quota reached.'
      });
      mountHarnessRecovery(chat, document.querySelector('.chat-pinned-stack'));
    ` },
    bundle: true, write: false, plugins: [{
      name: 'recovery-fixture',
      setup(builder) {
        builder.onResolve({ filter: /\/(newChatHarnessState|core\/api\/runtime|chatRuntimeState|newChatAccount|harnessSwitch|core\/api\/index|i18n\/index)\.js$/ },
          () => ({ path: 'fixture', namespace: 'stub' }));
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: `
          export const t = key => key, isEmbedWidgetMode = () => false, readHarnessAccountSelector = () => null,
            accountFieldsById = () => ({}), pickerAccountOfChat = () => '', refreshPickerAccounts = () => {};
          export const chatRuntime = { activeChatId: 'source' };
          export const newChatUsageCheckFailed = false;
          export function loadNewChatModelCatalogs() {}
          export function refreshNewChatUsageLimits() {}
          export function buildCombinedModelPickerOptions() {
            return { harnesses: [{id:'second',ready:true}], options: [
              {value:JSON.stringify(['second','m']),label:'Model',group:'Second'}
            ] };
          }
          export function getUsageLimitResumeItems() {
            return {ok:true,items:[{subjectId:'source',subjectType:'chat',state:'armed',id:'pause'}]};
          }
          export function cancelUsageLimitResume(id) {
            window.calls.push(id);
            return {ok:true,changed:true,item:{state:'cancelled'}};
          }
          export async function executeHarnessSwitch(chat,harness,model,choice) {
            if (!await choice.beforeHandoff()) return {ok:false};
            window.calls.push([chat.id,harness,model,choice.action,choice.includeContext]);
            return {ok:true};
          }
        ` }));
      },
    }],
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/login');
  await page.addStyleTag({ url: '/dist/app/index.css' });
  await page.evaluate(async () => {
    await customElements.whenDefined('cr-bar-button');
    document.body.innerHTML = '<div class="chat-pinned-stack" style="width:340px"></div>';
  });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const banner = page.locator('.chat-harness-recovery');
  await expect(banner).toBeHidden();
  await page.evaluate(() => window.failRun('one'));
  await expect(banner.locator('cr-searchable-select')).toContainText('Second');
  await expect(banner.locator('[data-harness-recovery-card] .decision-option')).toHaveCount(2);
  expect(await banner.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const archive = banner.getByRole('checkbox', { name: 'chat.recoveryArchive' });
  await archive.check();
  await banner.getByText('chat.recoveryStay', { exact: true }).click();
  await page.evaluate(() => window.failRun('one'));
  await expect(banner).toBeHidden();
  expect(await page.evaluate(() => window.calls)).toEqual([]);
  await page.evaluate(() => window.failRun('two'));
  await expect(archive).not.toBeChecked();
  await banner.getByText('chat.recoveryContinue', { exact: true }).click();
  await expect(banner).toBeHidden();
  expect(await page.evaluate(() => window.calls)).toEqual(['pause', ['source','second','m','keep',true]]);
  await page.evaluate(() => window.failRun('three'));
  await archive.check();
  await banner.getByText('chat.recoveryContinue', { exact: true }).click();
  await expect(banner).toBeHidden();
  expect(await page.evaluate(() => window.calls.slice(-2))).toEqual(['pause', ['source','second','m','archive',true]]);
});
