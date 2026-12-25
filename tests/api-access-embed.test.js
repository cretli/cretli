import assert from 'node:assert/strict';
import test from 'node:test';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

test('API cards only test a configured provider on click and hide raw errors', async () => {
  const { result, pageErrors } = await runRichViewScenario(async () => {
    await import('/app_front/components/ui/cr-bar-button.js');
    const { mountApiAccess } = await import('/app_front/features/settings/apiAccessEmbed.js');
    const posts = [];
    let configured = false;
    window.fetch = async (url, opts) => {
      if (opts.method === 'POST') {
        posts.push([String(url), JSON.parse(opts.body)]);
        return Response.json({ ok: false, error: 'title generator HTTP 401 private-detail' });
      }
      return Response.json({ ok: true, claudeApiKeyEffective: true, openaiApiKeyEffective: configured });
    };
    const tick = () => new Promise(resolve => setTimeout(resolve, 10));
    const states = [];
    for (const tab of ['openai', 'anthropic']) {
      const root = document.body.appendChild(document.createElement('div'));
      const dispose = mountApiAccess(root, { tab });
      await tick();
      states.push(posts.length);
      const button = root.querySelector('[data-test-key]');
      button.click();
      await tick();
      if (tab === 'openai') {
        states.push(posts.length);
        configured = true;
        button.click();
        await tick();
      }
      states.push(root.querySelector('[role=status]').textContent);
      dispose();
      root.remove();
    }
    return { posts, states };
  });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result.states.filter(Number.isInteger), [0, 0, 1]);
  for (const status of result.states.filter(value => typeof value === 'string')) {
    assert.match(status, /401/);
    assert.doesNotMatch(status, /private-detail/);
  }
  assert.deepEqual(result.posts, ['openai', 'claude-api'].map(provider => [
    '/api/settings/auto-title/test',
    { provider, model: provider === 'openai' ? 'gpt-4o-mini' : 'claude-haiku-5-5', httpOnly: true },
  ]));
});

test('masked key entry saves only the selected credential and clears it after success', async () => {
  const { result, pageErrors } = await runRichViewScenario(async () => {
    await import('/app_front/components/ui/cr-bar-button.js');
    const { mountApiAccess } = await import('/app_front/features/settings/apiAccessEmbed.js');
    const writes = [];
    const checks = [];
    window.fetch = async (url, opts) => {
      if (opts.method) writes.push([String(url), opts.method, Object.keys(JSON.parse(opts.body))]);
      return Response.json({ ok: true, claudeApiKeyEffective: true, openaiApiKeyEffective: true });
    };
    const tick = () => new Promise(resolve => setTimeout(resolve, 15));
    for (const tab of ['openai', 'anthropic']) {
      const root = document.body.appendChild(document.createElement('div'));
      const dispose = mountApiAccess(root, { tab });
      await tick();
      const input = root.querySelector('cr-bar-input').shadowRoot.querySelector('input');
      const save = root.querySelector('[data-save-key]');
      save.click();
      const dummy = (tab === 'openai' ? 'sk-proj-' : 'sk-ant-api03-') + 'fixture-only-example';
      input.value = dummy;
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      root.querySelector('[data-test-key]').click();
      save.click();
      await tick();
      checks.push([input.type, input.value, root.innerHTML.includes(dummy)]);
      dispose();
      root.remove();
    }
    return { writes, checks };
  });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result.writes, ['openaiApiKey', 'claudeApiKey'].map(field => ['/api/settings', 'PATCH', [field]]));
  assert.deepEqual(result.checks, Array(2).fill(['password', '', false]));
});
