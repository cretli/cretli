import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import * as sass from 'sass';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ID1 = `nsa_${'a'.repeat(32)}`;
const ID2 = `nsa_${'b'.repeat(32)}`;
let bundle; let css;

test('Codex real persisted artifact opens parallel children and resumed transcript', async ({ page }, testInfo) => {
  test.skip(!process.env.CODEX_NATIVE_VIEWER_ARTIFACT, 'Set the artifact path from real Codex acceptance');
  const fs = await import('node:fs');
  const artifact = JSON.parse(fs.readFileSync(process.env.CODEX_NATIVE_VIEWER_ARTIFACT, 'utf8'));
  expect(artifact.agents).toHaveLength(2);
  expect(artifact.agents.every(a => a.harness === 'codex')).toBe(true);
  const calls = await setup(page, { agents: artifact.agents, pages: artifact.pages });
  await expect(page.locator('.native-subagent-row')).toHaveCount(2);
  for (const a of artifact.agents) {
    await page.goto('http://native.test/?chat=parent-1&subagent=' + a.id);
    const viewer = page.locator('[data-native-subagent-viewer]');
    await expect(viewer).toBeVisible();
    await expect(viewer).toContainText('codex');
    await expect(viewer).toContainText('Completed');
    const final = artifact.pages[a.id].find(e => e.kind === 'message' && e.role === 'assistant' && /CHILD/.test(e.text));
    expect(final).toBeTruthy();
    await expect(viewer).toContainText(final.text);
    await expect(viewer.locator('textarea,input,[contenteditable]')).toHaveCount(0);
    await page.reload();
    await expect(page.locator('[data-native-subagent-viewer]')).toContainText(final.text);
  }
  const resumed = artifact.agents.find(a => a.invocationCount >= 2);
  expect(resumed).toBeTruthy();
  await page.goto('http://native.test/?chat=parent-1&subagent=' + resumed.id);
  await expect(page.locator('[data-native-subagent-viewer]')).toContainText('RESUMED-CHILD');
  expect(artifact.pages[resumed.id].some(e => e.kind === 'tool')).toBe(true);
  await expect(page.locator('[data-native-subagent-viewer] .native-subagent-entry')).toHaveCount(artifact.pages[resumed.id].length);
  expect(calls.every(c => c.startsWith('GET '))).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('codex-persisted-viewer.png'), fullPage: true });
});

test.beforeAll(async () => {
  const result = await build({
    entryPoints: [path.join(root, 'tests/native-subagents-ui-e2e/harness.js')],
    bundle: true, write: false, format: 'esm', target: 'es2022', outdir: 'out', platform: 'browser', splitting: false,
    loader: { '.css': 'css', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl', '.eot': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  bundle = result.outputFiles.find((f) => f.path.endsWith('.js')).text;
  css = (result.outputFiles.find((f) => f.path.endsWith('.css'))?.text || '') + sass.compileString("@use 'tokens'; @use 'features/sidebar/sidebar'; @use 'features/chat/sdk-rich-chat'; @use 'features/chat/native-subagents';", { loadPaths: [path.join(root, 'app_front/css')] }).css + '.chat-tab-pane:not(.active){display:none}';
});

const agent = (id, over = {}) => ({ id, kind: 'native-subagent', harness: 'claude', model: 'sonnet', task: 'Investigate flaky test', status: 'running', completeness: 'complete', headSeq: 3, entryCount: 3, parentSubagentId: '', toolCallAlias: 'toolu_1', ...over });
const entries = (n, from = 1) => Array.from({ length: n }, (_, i) => ({ seq: from + i, kind: 'message', role: 'assistant', final: true, text: `message ${from + i}` }));

async function setup(page, { agents, pages, lang = 'en', routeSearch = '?chat=parent-1', ...opts }) {
  const calls = [];
  await page.addInitScript((l) => { localStorage.setItem('cretli-lang', l); }, lang);
  await page.route('http://native.test/**', async (route) => {
    const url = new URL(route.request().url());
    calls.push(`${route.request().method()} ${url.pathname}${url.search}`);
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/' || url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><link rel="stylesheet" href="/app.css"><style>:root{--cr-bg:#1e1e1e;--cr-surface:#252526;--cr-text:#d4d4d4;--cr-text-muted:#858585;--cr-border-strong:#444;--cr-field-bg:#222;--cr-field-border:#444;--cr-accent:#007acc;--cr-error:#f48771;--cr-success:#4ec9b0;--cr-space-1:.25rem;--cr-space-2:.5rem;--cr-space-3:.75rem;--cr-radius-sm:4px;--cr-radius-md:6px;--cr-control-height:1.75rem;--cr-font-size-xs:.72rem;--cr-font-size-sm:.8rem;--cr-font-size-lg:1rem;--cr-transition:120ms}body{background:var(--cr-bg);color:var(--cr-text);margin:0}</style></head><body><script type="module" src="/bundle.js"></script></body></html>' });
    if (url.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
    if (url.pathname === '/app.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (url.pathname === '/api/native-subagents/discovery') {
      const parents = {};
      for (const id of url.searchParams.get('parents').split(',')) {
        parents[id] = opts.byParent ? (opts.byParent()[id] || []) : id === 'parent-1' ? (opts.live ? opts.live() : agents) : [];
      }
      return json({ ok: true, parents });
    }
    const m = url.pathname.match(/^\/api\/chats\/([^/]+)\/native-subagents(?:\/([^/]+)(?:\/(messages))?)?$/);
    if (!m) {
      if (url.pathname === '/api/chats/parent-2') return json({ ok: true, chat: { id: 'parent-2', title: 'Loaded parent' } });
      return route.fulfill({ status: 404, body: '' });
    }
    if (!['parent-1', 'parent-2'].includes(m[1]) && !m[1].startsWith('empty-')) return json({ ok: false, code: 'parent_not_found' }, 404);
    if (!m[2]) return json({ ok: true, subagents: m[1].startsWith('empty-') ? [] : (opts.live ? opts.live() : agents) });
    const found = agents.find((a) => a.id === m[2]);
    if (!found) return json({ ok: false, code: 'subagent_not_found' }, 404);
    if (!m[3]) return json({ ok: true, subagent: found });
    const all = pages[m[2]] || [];
    const before = url.searchParams.get('before'); const after = url.searchParams.get('after');
    let slice;
    if (before) slice = all.filter((e) => e.seq < Number(before)).slice(-50);
    else if (after) slice = all.filter((e) => e.seq > Number(after));
    else slice = all.slice(-50);
    const first = slice[0]?.seq ?? 0;
    return json({ ok: true, entries: slice, prevCursor: first > all[0].seq ? first : null, nextCursor: null, headSeq: all[all.length - 1]?.seq || 0 });
  });
  await page.goto(`http://native.test/${routeSearch}`);
  await page.waitForFunction(() => window.__ready === true);
  return calls;
}

test('compact subagent rows have no section heading and keep ordinary subchats visible', async ({ page }) => {
  await setup(page, { agents: [agent(ID1), agent(ID2, { task: 'Second', status: 'completed' })], pages: { [ID1]: entries(2), [ID2]: entries(1) } });
  const group = page.locator('[data-native-subagents-group]');
  await expect(group).toBeVisible();
  await expect(group.locator('.native-subagents-title, .native-subagents-toggle')).toHaveCount(0);
  await expect(group.locator('.native-subagent-row')).toHaveCount(2);
  await expect(group.locator('.native-subagent-row').first()).toContainText('Subagent');
  await expect(group.locator('.native-subagent-row').first()).toHaveAccessibleName(/status Running/);
  await expect(group.getByRole('img', { name: 'Running', exact: true })).toBeVisible();
  await expect(page.locator('.sidebar-chat-item[data-chat-id="child-1"]')).toBeVisible();
});

test('empty list renders nothing', async ({ page }) => {
  await setup(page, { agents: [], pages: {} });
  await expect(page.locator('[data-native-subagents-group]')).toHaveCount(0);
  await expect(page.locator('[data-native-subagent-viewer]')).toHaveCount(0);
});

test('viewer is read-only, safe against XSS, opens without any non-GET request, back and reload work', async ({ page }) => {
  const xss = [{ seq: 1, kind: 'message', role: 'assistant', final: true, text: '<img src=x onerror="window.__xss=1"> **md** <script>window.__xss=2</script>' },
    { seq: 2, kind: 'tool', name: 'Bash', input: '<b>in</b>', output: '<svg onload="window.__xss=3">', done: true }];
  const calls = await setup(page, { agents: [agent(ID1)], pages: { [ID1]: xss } });
  await page.locator('.native-subagent-row').click();
  const viewer = page.locator('[data-native-subagent-viewer]');
  await expect(viewer).toBeVisible();
  await expect(viewer).toContainText('Subagent');
  await expect(viewer).toContainText('Read-only preview');
  await expect(viewer.locator('.is-assistant .native-subagent-text')).toContainText('<img src=x');
  await expect(viewer.locator('.native-subagent-text img, .native-subagent-text svg, .native-subagent-text script')).toHaveCount(0);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  await expect(viewer.locator('input, textarea, select, [contenteditable]')).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: 'Back to parent chat' })).toBeVisible();
  await expect(viewer.locator('cr-sdk-block .action-btn')).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: 'Copy block content', exact: true })).toHaveCount(3);
  expect(calls.every((c) => c.startsWith('GET '))).toBe(true);
  expect(page.url()).toContain(`subagent=${ID1}`);
  await page.reload();
  await expect(page.locator('[data-native-subagent-viewer]')).toBeVisible();
  await page.goBack();
  await expect(page.locator('[data-native-subagent-viewer]')).toHaveCount(0);
  await expect(page.locator('[data-native-subagents-group]')).toBeVisible();
  await page.goForward();
  await expect(page.locator('[data-native-subagent-viewer]')).toBeVisible();
  await page.locator('.native-subagent-back').click();
  await expect(page.locator('[data-native-subagents-group]')).toBeVisible();
  expect(calls.every((c) => c.startsWith('GET '))).toBe(true);
});

test('direct link to an unknown or foreign subagent shows a notice, not data', async ({ page }) => {
  await setup(page, { agents: [agent(ID1)], pages: { [ID1]: entries(1) } });
  await page.goto(`http://native.test/?chat=parent-1&subagent=${ID2}`);
  await expect(page.locator('.native-subagent-notice')).toContainText('not available');
  await expect(page.locator('[data-native-subagent-viewer]')).toHaveCount(0);
});

test('older messages paginate without duplicates', async ({ page }) => {
  await setup(page, { agents: [agent(ID1, { headSeq: 120 })], pages: { [ID1]: entries(120) } });
  await page.locator('.native-subagent-row').click();
  await expect(page.locator('.native-subagent-entry')).toHaveCount(50);
  await page.locator('.native-subagent-older').click();
  await expect(page.locator('.native-subagent-entry')).toHaveCount(100);
  await page.locator('.native-subagent-older').click();
  await expect(page.locator('.native-subagent-entry')).toHaveCount(120);
  await expect(page.locator('.native-subagent-older')).toHaveCount(0);
  const seqs = await page.locator('.native-subagent-entry').evaluateAll((els) => els.map((e) => e.dataset.seq));
  expect(new Set(seqs).size).toBe(120);
});

test('unconfirmed status is shown as text and Polish labels work', async ({ page }) => {
  await setup(page, { lang: 'pl', agents: [agent(ID1, { status: 'unknown', completeness: 'partial', completenessReason: 'retention' })], pages: { [ID1]: entries(1) } });
  await expect(page.locator('.native-subagents-title')).toHaveCount(0);
  await expect(page.locator('.native-subagent-row')).toContainText('Subagent');
  await expect(page.locator('.native-subagent-row')).toHaveAccessibleName(/Natywny subagent:.*Niepotwierdzony/);
  await page.locator('.native-subagent-row').click();
  await expect(page.locator('[data-native-subagent-viewer]')).toContainText('Wróć do czatu rodzica');
  await expect(page.locator('[data-native-subagent-viewer]')).toContainText('niepełny');
});

test('mobile viewport keeps the text label visible and fits the width', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 700 });
  await setup(page, { agents: [agent(ID1, { task: 'A very long task description '.repeat(6) })], pages: { [ID1]: entries(2) } });
  const row = page.locator('.native-subagent-row');
  await expect(row).toContainText('Subagent');
  const box = await row.boundingBox();
  expect(box.width).toBeLessThanOrEqual(360);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
});

test('R1A1-F6: real history renderer links only correlated Agent/Task aliases', async ({ page }) => {
  await setup(page, { agents: [agent(ID1)], pages: { [ID1]: entries(1) } });
  await expect(page.locator('.sdk-rich-native-subagent-link')).toHaveCount(1);
  await page.getByRole('button', { name: 'Agent: completed', exact: true }).click();
  await page.locator('.sdk-rich-native-subagent-link:visible').click();
  await expect(page.locator('[data-native-subagent-viewer]')).toBeVisible();
});


test('R1A1-F3: real sidebar keeps native entities distinct from ordinary subchat actions', async ({ page }) => {
  await setup(page, { agents: [agent(ID1)], pages: { [ID1]: entries(1) } });
  const workspace = page.locator('cr-sidebar-workspace');
  await expect(workspace.locator('.sidebar-native-subagents')).toContainText('Subagent');
  await expect(workspace.locator('.sidebar-subchats-title, .native-subagents-title')).toHaveCount(0);
  await expect(workspace.locator('.sidebar-chat-item[data-chat-id="child-1"] .sidebar-chat-archive-btn')).toBeVisible();
  await expect(workspace.locator('.sidebar-native-subagents .sidebar-chat-archive-btn, .sidebar-native-subagents [draggable]')).toHaveCount(0);
  await expect(workspace.locator('.sidebar-chat-item[data-chat-id="child-1"]')).toBeVisible();
});

test('R1A1-F4: initial deep link loads another parent and opens its passive preview', async ({ page }) => {
  const calls = await setup(page, { agents: [agent(ID1)], pages: { [ID1]: entries(1) }, routeSearch: `?chat=parent-2&subagent=${ID1}` });
  await expect(page.locator('.chat-tab-pane.active')).toHaveAttribute('data-chat-id', 'parent-2');
  await expect(page.locator('.chat-tab-pane.active')).toHaveAttribute('data-native-preview', 'true');
  await expect(page.locator('[data-native-subagent-viewer]')).toBeVisible();
  expect(calls).toContain('GET /api/chats/parent-2');
  expect(calls.every((call) => call.startsWith('GET '))).toBe(true);
  await expect(page.locator('.chat-tab-pane.active textarea, .chat-tab-pane.active input')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.chat-tab-pane.active [data-native-subagent-viewer]')).toBeVisible();
});

test('R1A1-F5: multiple panes of the same parent open only one viewer', async ({ page }) => {
  await setup(page, { agents: [agent(ID1)], pages: { [ID1]: entries(1) } });
  await page.evaluate(() => window.__addDuplicatePane());
  await page.locator('.native-subagent-row').click();
  await expect(page.locator('[data-native-subagent-viewer]')).toHaveCount(1);
  await page.goBack();
  await expect(page.locator('[data-native-subagent-viewer]')).toHaveCount(0);
  await page.goForward();
  await expect(page.locator('[data-native-subagent-viewer]')).toHaveCount(1);
});

test('live revision refreshes a changed existing block without duplicating its seq', async ({ page }) => {
  const agents = [agent(ID1, { revision: 1, headSeq: 1 })];
  const pages = { [ID1]: [{ seq: 1, kind: 'message', role: 'assistant', text: 'he', final: false }] };
  await setup(page, { agents, pages });
  await page.locator('.native-subagent-row').click();
  await expect(page.locator('.is-assistant .native-subagent-text')).toHaveText('he');
  agents[0].revision = 2;
  pages[ID1][0] = { ...pages[ID1][0], text: 'hello', final: true };
  await page.evaluate(() => window.__pollNative());
  await expect(page.locator('.is-assistant .native-subagent-text')).toHaveText('hello');
  await expect(page.locator('.native-subagent-entry')).toHaveCount(1);
});

test('large tool results use the shared bounded preview and expand controls', async ({ page }) => {
  const output = 'line <script>window.__xss=1</script>\n'.repeat(12_000);
  await setup(page, { agents: [agent(ID1)], pages: { [ID1]: [{ seq: 1, kind: 'tool', name: 'Read', output, done: true }] } });
  await page.locator('.native-subagent-row').click();
  const tool = page.locator('.native-subagent-entry.is-tool');
  await tool.getByText('Read', { exact: true }).click();
  await expect(tool.locator('[data-report-action="expand"]')).toBeVisible();
  const before = await tool.textContent();
  expect(before.length).toBeLessThan(output.length / 2);
  await tool.locator('[data-report-action="expand"]').click();
  expect((await tool.textContent()).length).toBeGreaterThan(before.length);
  await expect(tool.locator('script')).toHaveCount(0);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
});

test('a removed parent closes the open transcript on the next metadata refresh', async ({ page }) => {
  const agents = [agent(ID1)];
  await setup(page, { agents, pages: { [ID1]: entries(1) } });
  await page.locator('.native-subagent-row').click();
  await expect(page.locator('[data-native-subagent-viewer]')).toBeVisible();
  agents.splice(0);
  await page.evaluate(() => window.__pollNative());
  await expect(page.locator('[data-native-subagent-viewer]')).toHaveCount(0);
});

test('R1A2-F7: many empty sidebar chats do not fetch or poll; active parent still discovers and updates', async ({ page }) => {
  await page.clock.install();
  let live = [];
  const calls = await setup(page, { agents: [], live: () => live, pages: { [ID1]: entries(1) }, routeSearch: '?chat=parent-1&empties=12' });
  await expect(page.locator('cr-sidebar-workspace .sidebar-chat-item[data-chat-id="empty-11"]')).toBeVisible();
  const lists = () => calls.filter((c) => /^GET \/api\/chats\/[^/]+\/native-subagents$/.test(c));
  expect(lists().filter((c) => c.includes('/empty-'))).toHaveLength(0);
  expect(lists().filter((c) => c.includes('/parent-1/'))).toHaveLength(1);
  await expect(page.locator('.sidebar-native-subagents')).toHaveCount(0);
  const before = lists().length;
  live = [agent(ID1)];
  await page.clock.runFor(5200);
  await expect(page.locator('cr-sidebar-workspace .sidebar-native-subagents')).toContainText('Subagent');
  live = [agent(ID1, { status: 'completed' })];
  await page.clock.runFor(5200);
  await expect(page.locator('cr-sidebar-workspace .native-subagent-row')).toHaveAccessibleName(/status Completed/);
  expect(lists().filter((c) => c.includes('/empty-'))).toHaveLength(0);
  expect(lists().length - before).toBeLessThanOrEqual(4);
});


test('R1A3-F8: inactive persisted and new background agents survive reload with bounded shared discovery', async ({ page }) => {
  await page.clock.install();
  let background = [agent(ID1, { task: 'Persisted background task' })];
  const calls = await setup(page, { agents: [], byParent: () => ({ 'parent-2': background }), pages: {},
    routeSearch: '?chat=parent-1&background=1&empties=12' });
  const group = page.locator('cr-sidebar-workspace .sidebar-native-subagents[data-parent-id="parent-2"]');
  await expect(group).toContainText('Persisted background task');
  await expect(page.locator('.chat-tab-pane.active')).toHaveAttribute('data-chat-id', 'parent-1');
  await page.reload();
  await expect(group).toContainText('Persisted background task');
  await expect(page.locator('.chat-tab-pane.active')).toHaveAttribute('data-chat-id', 'parent-1');
  const before = calls.filter((c) => c.startsWith('GET /api/native-subagents/discovery?')).length;
  background = [...background, agent(ID2, { task: 'New background task' })];
  await page.clock.runFor(5200);
  await expect(group.locator('.native-subagent-row')).toHaveCount(2);
  background = background.map((a) => ({ ...a, status: 'completed' }));
  await page.clock.runFor(5200);
  await expect(group.locator('.native-subagent-row').first()).toHaveAccessibleName(/status Completed/);
  expect(calls.filter((c) => c.startsWith('GET /api/native-subagents/discovery?')).length - before).toBe(2);
  expect(calls.filter((c) => /^GET \/api\/chats\/(empty-|parent-2)/.test(c))).toHaveLength(0);
  expect(calls.filter((c) => c.includes('/messages'))).toHaveLength(0);
  background = [];
  await page.clock.runFor(5200);
  await expect(group).toHaveCount(0);
});

test('R1A3-F8/F7: discovery chunks visible rows and stops when the sidebar disconnects', async ({ page }) => {
  await page.clock.install();
  const calls = await setup(page, { agents: [], pages: {}, routeSearch: '?chat=parent-1&empties=32' });
  const discovery = () => calls.filter((c) => c.startsWith('GET /api/native-subagents/discovery?'));
  await expect.poll(() => discovery().length).toBe(3);
  for (const call of discovery()) {
    expect(new URL(call.slice(4), 'http://native.test').searchParams.get('parents').split(',').length).toBeLessThanOrEqual(16);
  }
  await page.clock.runFor(5200);
  await expect.poll(() => discovery().length).toBe(6);
  expect(calls.filter((c) => /^GET \/api\/chats\/(empty-|child-1)/.test(c))).toHaveLength(0);
  await page.locator('aside').evaluate((sidebar) => sidebar.remove());
  const before = discovery().length;
  await page.clock.runFor(10_200);
  expect(discovery()).toHaveLength(before);
});

for (const [appearance, width] of [['dark', 360], ['light', 1280]]) {
  test(`${appearance} ${width}px: long prompts stay compact and transcript uses shared message blocks`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    const task = 'Inspect the application and verify the requested behavior. '.repeat(80);
    const agents = [agent(ID1, { title: 'Inspect application behavior', task, revision: 1 })];
    const pages = { [ID1]: [
      { seq: 1, kind: 'message', role: 'thinking', text: 'Checking the implementation.', final: true },
      { seq: 2, kind: 'tool', name: 'Read', input: 'src/app.js', output: 'File content', done: true },
      { seq: 3, kind: 'message', role: 'assistant', text: '**Verified.**\n\n```js\nconst result = true;\n```', final: true },
    ] };
    await setup(page, { agents, pages });
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
      document.body.classList.toggle('theme-light', theme === 'light');
      document.querySelector('aside').style.maxWidth = '360px';
    }, appearance);
    const row = page.locator('.native-subagent-row');
    await expect(row.locator('.native-subagent-row-task')).toHaveText('Inspect application behavior');
    expect((await row.boundingBox()).height).toBeLessThan(48);
    await page.screenshot({ path: testInfo.outputPath('compact-sidebar.png') });
    await row.click();
    await expect(row).toHaveAttribute('aria-current', 'page');
    const viewer = page.locator('[data-native-subagent-viewer]');
    expect((await viewer.locator('header').boundingBox()).height).toBeLessThan(150);
    const taskBlock = viewer.locator('.native-subagent-task-prompt cr-sdk-block');
    await expect(taskBlock).not.toHaveAttribute('open', '');
    await taskBlock.locator('summary').click();
    await expect(taskBlock.locator('.native-subagent-text')).toContainText('Inspect the application');
    await taskBlock.locator('summary').click();
    const tool = viewer.locator('.is-tool cr-sdk-block');
    await tool.getByText('Read', { exact: true }).click();
    await expect(tool).toHaveAttribute('open', '');
    await expect(viewer.locator('.is-assistant strong')).toHaveText('Verified.');
    await expect(viewer.locator('.sdk-rich-copy-btn--block')).toHaveCount(1);
    agents[0].revision = 2;
    await page.evaluate(() => window.__pollNative());
    await expect(tool).toHaveAttribute('open', '');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);
    await page.screenshot({ path: testInfo.outputPath('shared-transcript.png') });
  });
}
