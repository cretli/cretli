/**
 * Server security UI (stage 4b): values reported by the server — here a key
 * comment `<img src=x onerror=…>` — are rendered as text and marked as server
 * data, never parsed as HTML. Checked structurally (Lit template values) and,
 * when Chromium is available, by rendering into a real DOM.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, extname, join } from 'node:path';
import { chromium } from 'playwright-core';
import { renderAuthorizedKeys, renderSnapshotSummary, serverData } from '../app_front/features/servers/serverSecurityView.js';
import { bundleFileName } from '../app_front/features/servers/auditPackageDialog.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EVIL = '<img src=x onerror="window.__xss=1">';
const snapshot = JSON.parse(fs.readFileSync(join(repoRoot, 'tests/fixtures/servers/snapshot-debian12.json'), 'utf8'));
snapshot.authorizedKeys.accounts.find((a) => a.user === 'alice').files[0].keys[0].comment = EVIL;
snapshot.users.find((u) => u.name === 'alice').name = '<b>alice</b>';
const record = { at: '2026-11-28T10:00:00.000Z', via: null, snapshot };
const t = (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key);

/** Every static template string and every dynamic value of a Lit TemplateResult tree. */
function walk(result, out = { strings: [], values: [] }) {
  if (Array.isArray(result)) { for (const item of result) walk(item, out); return out; }
  if (result && typeof result === 'object' && Array.isArray(result.strings)) {
    out.strings.push(...result.strings);
    for (const value of result.values) walk(value, out);
    return out;
  }
  if (typeof result === 'string') out.values.push(result);
  return out;
}

test('server data: a key comment with <img onerror> is a text value, never template markup', () => {
  const tree = walk(renderAuthorizedKeys(snapshot.authorizedKeys, t));
  assert.ok(tree.values.includes(EVIL), 'comment passed as a value');
  assert.ok(!tree.strings.some((s) => s.includes('<img')), 'never part of the static template');
  const marked = walk(serverData(EVIL));
  assert.ok(marked.strings.join('').includes('data-source="server"'), 'server data is marked');
  const summary = walk(renderSnapshotSummary(record, t));
  assert.ok(summary.values.includes(EVIL) && summary.values.includes('<b>alice</b>'));
  assert.ok(!summary.strings.some((s) => s.includes('<img') || s.includes('<b>')));
});

test('servers UI sources never use unsafeHTML, innerHTML or unsafeStatic', () => {
  const dir = join(repoRoot, 'app_front/features/servers');
  for (const name of fs.readdirSync(dir)) {
    // Code only: doc comments may name the forbidden APIs.
    const src = fs.readFileSync(join(dir, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/unsafeHTML|innerHTML|unsafeStatic|unsafeSVG/.test(src), name);
    assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(src), `${name}: colours come from --cr-* tokens`);
  }
  assert.equal(bundleFileName('db.internal:22'), 'cretli-audit-db.internal_22.sh');
  assert.equal(bundleFileName('../../x'), 'cretli-audit-.._.._x.sh');
});

const exe = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome']
  .filter(Boolean).find((p) => fs.existsSync(p));

const PAGE = `<!doctype html><script type="importmap">{"imports":{
"lit":"/node_modules/lit/index.js","lit/":"/node_modules/lit/",
"lit-html":"/node_modules/lit-html/lit-html.js","lit-html/":"/node_modules/lit-html/",
"lit-element/":"/node_modules/lit-element/","@lit/reactive-element":"/node_modules/@lit/reactive-element/reactive-element.js",
"@lit/reactive-element/":"/node_modules/@lit/reactive-element/"}}</script><body></body>`;

test('server data renders as text in a real DOM (no <img>, no handler run)', { skip: !exe && 'no chromium' }, async () => {
  const server = createServer(async (req, res) => {
    const url = (req.url || '/').split('?')[0];
    if (url === '/') { res.setHeader('content-type', 'text/html'); res.end(PAGE); return; }
    try {
      const file = resolve(repoRoot, `.${url}`);
      if (!file.startsWith(repoRoot)) throw new Error('outside');
      res.setHeader('content-type', extname(file) === '.js' ? 'text/javascript' : 'text/plain');
      res.end(await readFile(file));
    } catch { res.statusCode = 404; res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const result = await page.evaluate(async (rec) => {
      const { render } = await import('lit');
      const { renderSnapshotSummary } = await import('/app_front/features/servers/serverSecurityView.js');
      const host = document.body.appendChild(document.createElement('div'));
      render(renderSnapshotSummary(rec, (k) => k), host);
      await new Promise((r) => setTimeout(r, 50));
      const marked = [...host.querySelectorAll('.server-data[data-source="server"]')].map((el) => el.textContent);
      return {
        imgs: host.querySelectorAll('img').length,
        bolds: host.querySelectorAll('b').length,
        xss: Boolean(window.__xss),
        marked,
      };
    }, record);
    assert.equal(result.imgs, 0);
    assert.equal(result.bolds, 0);
    assert.equal(result.xss, false);
    assert.ok(result.marked.includes(EVIL), 'comment shown verbatim inside a server-data element');
    assert.ok(result.marked.includes('<b>alice</b>'));
  } finally {
    await browser.close();
    server.close();
  }
});
