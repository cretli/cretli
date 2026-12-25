/** DOM regressions use the existing browser test dependency, without a production build. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { readServedModule } from './helpers/serve-ts-module.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const executablePath = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].filter(Boolean).find((p) => fs.existsSync(p));
const shell = `<!doctype html><script type="importmap">{"imports":{
"lit":"/node_modules/lit/index.js","lit/":"/node_modules/lit/",
"lit-html":"/node_modules/lit-html/lit-html.js","lit-html/":"/node_modules/lit-html/",
"lit-element/":"/node_modules/lit-element/","@lit/reactive-element":"/node_modules/@lit/reactive-element/reactive-element.js",
"@lit/reactive-element/":"/node_modules/@lit/reactive-element/",
"@floating-ui/dom":"/node_modules/@floating-ui/dom/dist/floating-ui.dom.esm.js",
"@floating-ui/core":"/node_modules/@floating-ui/core/dist/floating-ui.core.esm.js",
"@floating-ui/utils":"/node_modules/@floating-ui/utils/dist/floating-ui.utils.esm.js",
"@floating-ui/utils/dom":"/node_modules/@floating-ui/utils/dist/floating-ui.utils.dom.esm.js"}}</script><body></body>`;

test('DOM: severities/counts, project filter, acknowledgement dialog, escaping, before/after and Settings toggle payload', { timeout: 60_000 }, async () => {
  assert.ok(executablePath, 'Chromium is required for the acceptance DOM check');
  const server = createServer((req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(shell); return; }
    try {
      const file = path.resolve(root, `.${req.url.split('?')[0]}`);
      if (!file.startsWith(`${root}/`)) throw new Error('outside');
      const module = readServedModule(file);
      res.setHeader('Content-Type', module.type);
      res.end(module.body);
    } catch { res.statusCode = 404; res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const result = await page.evaluate(async () => {
      const evil = '<img src=x onerror="window.__xss=1"><b>server</b>';
      let state = 'open';
      let enabled = false;
      let rejectSave = false;
      const requests = [];
      const hosts = [
        { id: 'web', alias: evil, hostname: 'web.example', projectId: 'one', projectName: 'One', counts: { critical: 2, high: 3, medium: 4, info: 5 }, lastAudit: '2026-11-29T00:00:00Z' },
        { id: 'other', alias: 'Other', projectId: 'two', projectName: 'Two', counts: {}, lastAudit: null },
      ];
      window.fetch = async (url, options = {}) => {
        const pathname = new URL(String(url), location.href).pathname;
        const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
        if (pathname === '/api/auth-status') return response({ csrfToken: 'test' });
        if (pathname === '/api/servers/audit') return response({ settings: { fromAddresses: [] }, key: {}, serverAudit: { enabled } });
        if (pathname === '/api/servers/security') return response({ hosts });
        if (pathname.endsWith('/snapshots')) return response({ latest: null });
        if (pathname.endsWith('/agent-access')) return response({ entries: [] });
        if (pathname.endsWith('/acknowledge')) {
          requests.push({ pathname, body: JSON.parse(options.body) });
          state = 'acknowledged';
          return response({ finding: { state } });
        }
        if (pathname.endsWith('/security')) return response({ findings: [{ id: 'f1', severity: 'critical', state, title: evil, details: { comment: evil } }],
          grants: [{ account: evil, fingerprint: 'SHA256:test', options: { command: evil }, known: false, status: 'new' }],
          comparison: { beforeAt: '2026-11-28', afterAt: '2026-11-29', changes: [{ field: 'sshd.password', before: 'no', after: evil }] } });
        if (pathname === '/api/settings') {
          requests.push({ pathname, method: options.method, body: JSON.parse(options.body) });
          if (rejectSave) return response({ error: 'storage' }, 503);
          enabled = JSON.parse(options.body).serverAudit.enabled;
          return response({ ok: true });
        }
        throw new Error(`Unexpected request ${pathname}`);
      };
      const { setCsrfToken } = await import('/app_front/lib/cretliApiRequest.js');
      setCsrfToken('test');
      await import('/app_front/features/servers/auditSettingsCard.js');
      const card = document.body.appendChild(document.createElement('cr-audit-settings-card'));
      await card.updateComplete;
      await card.load();
      await card.updateComplete;
      const list = card.shadowRoot.querySelector('cr-server-security-list');
      await list.load();
      await list.updateComplete;
      const countText = list.shadowRoot.querySelector('.counts').textContent;
      const select = list.shadowRoot.querySelector('select');
      select.value = 'one';
      select.dispatchEvent(new Event('change'));
      await list.updateComplete;
      const filteredCount = list.shadowRoot.querySelectorAll('article').length;
      const host = list.shadowRoot.querySelector('cr-server-security');
      await host.updateComplete;
      host.open = true;
      await host.load();
      await host.updateComplete;
      const detailsText = host.shadowRoot.textContent;
      const confirmButton = [...host.shadowRoot.querySelectorAll('li cr-bar-button')][0];
      confirmButton.click();
      await host.updateComplete;
      const dialog = host.shadowRoot.querySelector('cr-dialog');
      const wasOpen = dialog.open;
      const textarea = dialog.querySelector('cr-bar-textarea');
      await textarea.updateComplete;
      const input = textarea.shadowRoot.querySelector('textarea');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      await host.acknowledge();
      await host.updateComplete;
      const validationInsideDialog = Boolean(dialog.querySelector('[role=alert]'));
      const requestsBeforeNote = requests.length;
      input.value = 'Human reviewed';
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      await host.acknowledge();
      await host.updateComplete;
      const dialogClosed = !dialog.open;
      const stateAfter = host.security.findings[0].state;
      const serverTexts = [...host.shadowRoot.querySelectorAll('[data-source=server]')].map((el) => el.textContent);
      const injectedElements = host.shadowRoot.querySelectorAll('img,b').length + list.shadowRoot.querySelectorAll('img,b').length;
      const checkbox = card.shadowRoot.querySelector('cr-checkbox');
      await checkbox.updateComplete;
      checkbox.shadowRoot.querySelector('input').click();
      for (let i = 0; i < 100 && (!card.enabled || card.busy); i++) await new Promise((r) => setTimeout(r, 5));
      await card.updateComplete;
      const enabledAfterClick = card.enabled;
      rejectSave = true;
      await card.saveEnabled(false);
      await card.updateComplete;
      const checkedAfterFailure = checkbox.checked;
      rejectSave = false;
      await card.saveEnabled(false);
      await card.load();
      await card.updateComplete;
      const opsDialog = document.body.appendChild(document.createElement('cr-server-operations-dialog'));
      await opsDialog.updateComplete;
      let previewReady;
      let passwordClearedAtSend = false;
      opsDialog.request = async (url) => {
        if (url.endsWith('/preview')) return new Promise((resolve) => { previewReady = resolve; });
        passwordClearedAtSend = opsDialog.shadowRoot.querySelector('input').value === '';
        throw new Error('test-failure');
      };
      const opening = opsDialog.openFor('op');
      await opsDialog.updateComplete;
      const passwordBeforePreview = Boolean(opsDialog.shadowRoot.querySelector('input'));
      previewReady({ host: evil, environment: 'Production', operation: { id: 'op', state: 'pending', verb: 'restart', arg: 'nginx.service', requestedBy: 'chat:test' },
        snapshot: { at: '2026-11-29', snapshot: { updates: { listsAgeSeconds: 42 }, ops: { restartUnits: ['nginx.service'], unitStates: { 'nginx.service': 'active' } } } } });
      await opening; await opsDialog.updateComplete;
      const previewText = opsDialog.shadowRoot.textContent;
      const password = opsDialog.shadowRoot.querySelector('input'); password.value = 'test-only-secret';
      await opsDialog.approve(); await opsDialog.updateComplete;
      const retainedPassword = password.value;
      const previewInjection = opsDialog.shadowRoot.querySelectorAll('img,b').length;
      return { passwordBeforePreview, previewText, passwordClearedAtSend, retainedPassword, previewInjection, countText, filteredCount, detailsText, wasOpen, validationInsideDialog, requestsBeforeNote, requests,
        dialogClosed, stateAfter, serverTexts, injectedElements, xss: Boolean(window.__xss), enabledAfterClick, checkedAfterFailure, enabledAfterReload: card.enabled };
    });
    assert.deepEqual(errors, []);
    assert.equal(result.passwordBeforePreview, false);
    assert.match(result.previewText, /42/); assert.match(result.previewText, /nginx.service/); assert.match(result.previewText, /active/);
    assert.equal(result.passwordClearedAtSend, true); assert.equal(result.retainedPassword, ''); assert.equal(result.previewInjection, 0);
    for (const text of ['Critical: 2', 'High: 3', 'Medium: 4', 'Info: 5']) assert.ok(result.countText.includes(text), text);
    assert.equal(result.filteredCount, 1);
    assert.ok(result.detailsText.includes('Critical'));
    assert.ok(result.detailsText.includes('Before:') && result.detailsText.includes('After:'));
    assert.ok(result.detailsText.includes('sshd.password') && result.detailsText.includes('no'));
    assert.equal(result.wasOpen, true);
    assert.equal(result.validationInsideDialog, true);
    assert.equal(result.requestsBeforeNote, 0);
    assert.equal(result.requests[0].body.note, 'Human reviewed');
    assert.equal(result.dialogClosed, true);
    assert.equal(result.stateAfter, 'acknowledged');
    assert.ok(result.serverTexts.some((text) => text.includes('<img src=x')));
    assert.equal(result.injectedElements, 0);
    assert.equal(result.xss, false);
    assert.equal(result.enabledAfterClick, true);
    assert.equal(result.checkedAfterFailure, true);
    assert.equal(result.enabledAfterReload, false);
    assert.deepEqual(result.requests.slice(1).map((r) => [r.method, r.body]), [
      ['PATCH', { serverAudit: { enabled: true } }], ['PATCH', { serverAudit: { enabled: false } }], ['PATCH', { serverAudit: { enabled: false } }],
    ]);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
