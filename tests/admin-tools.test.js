import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { createConsentWidgetBridge, getConsentWidgetBridge, setConsentWidgetBridge } from '../lib/chat-widgets/types/consent.js';
import { createAdminTools } from '../lib/mcp/builtin/admin-tools.js';
import { consentAnswerRequest } from '../app_front/features/chat/widgets/consent/consentWidgetModel.js';
import { readAdminParentOrigin } from '../lib/admin-parent-origin.js';

test('the Admin frame parent is an exact https origin from the environment, with no default', () => {
  const read = value => readAdminParentOrigin({ CRETLI_ADMIN_PARENT_ORIGIN: value });
  assert.equal(readAdminParentOrigin({}), '');
  assert.equal(read('https://your-pc:3011'), 'https://your-pc:3011');
  for (const bad of ['http://your-pc:3011', 'https://your-pc:3011/', 'https://your-pc:3011/path', 'your-pc', '*']) {
    assert.equal(read(bad), '', bad);
  }
});

test('agents cannot request a shell command through admin_request', async () => {
  const { tools: [request] } = createAdminTools(async () => assert.fail('broker must not be called'));
  assert.equal(request.inputSchema.properties.action.enum.includes('shell'), false);
  const reply = await request.handler({ action: 'shell' }, { session: { chatId: 'chat-1' } });
  assert.equal(reply.isError, true);
});

test('admin request and widget carry no capability, owner POST only opens confirmation', async t => {
  const token = 'a'.repeat(64);
  const items = [];
  const store = {
    create(row) { items.push(row); return { ...row, id: 'card' }; },
    updateState(id, state, resolution) { items.push({ id, state, resolution }); },
  };
  setBuiltinMcpRuntimeDeps({ chatWidgetStore: store });
  setConsentWidgetBridge(createConsentWidgetBridge({ appendHistory: async () => {} }));
  t.after(() => {
    setBuiltinMcpRuntimeDeps({ chatWidgetStore: undefined });
    setConsentWidgetBridge(null);
  });
  const calls = [];
  const complete = Promise.withResolvers();
  let runs = 0;
  const { tools: [request, status], answer, review, history, pendingAlerts } = createAdminTools(async input => {
    calls.push(input.op);
    if (input.op === 'request') return { token, origin: 'https://cretli-admin.local:9443', id: 'ref', description: 'SMART' };
    return { status: 'done', approvalMethod: 'phone', result: { code: 0 } };
  }, undefined, undefined, async (input, lang, publish) => {
    runs++;
    publish({ summary: 'unknown' });
    return complete.promise;
  });
  const ctx = { session: { chatId: 'chat-1' } };
  assert.equal((await request.handler({ action: 'sh' }, ctx)).isError, true);
  assert.equal((await request.handler({ action: 'smart_970', args: ['x'] }, ctx)).isError, true);
  const response = await request.handler({ action: 'smart_970' }, ctx);
  const { id } = response.structuredContent;
  const [alert] = pendingAlerts();
  assert.deepEqual(alert, { id, chatId: 'chat-1', expiresAt: alert.expiresAt });
  assert.ok(alert.expiresAt > Date.now());
  assert.equal(items[0].props.kind, 'admin_run');
  assert.equal(await review(id, 'other', 'pl', 0), null);
  const legacy = review(id, 'chat-1', 'pl');
  const partial = await review(id, 'chat-1', 'pl', 0);
  assert.equal(partial.pending, true);
  assert.equal(partial.revision, 1);
  const next = review(id, 'chat-1', 'pl', partial.revision);
  complete.resolve({ summary: 'high', model: 'demo', level: 'high' });
  assert.equal((await next).pending, false);
  assert.equal((await legacy).analysis.summary, 'high');
  assert.equal((await review(id, 'chat-1', 'pl', 0)).analysis.summary, 'high');
  assert.equal(runs, 1);
  assert.equal(JSON.stringify([items, response]).includes(token), false);
  assert.equal(consentAnswerRequest('admin_run', id, 'chat-1', 'once').url, '/api/admin/consents/' + id);
  assert.equal((await answer(id, 'other', 'once')).ok, false);
  assert.equal((await answer(id, 'chat-1', 'always')).ok, false);
  assert.equal((await answer(id, 'chat-1', 'once')).url, 'https://cretli-admin.local:9443/#' + token);
  assert.deepEqual(calls, ['request']);
  assert.equal((await status.handler({ id }, { session: { chatId: 'other' } })).isError, true);
  assert.equal((await status.handler({ id }, ctx)).structuredContent.result.code, 0);
  assert.equal(items[1].resolution.decision, 'once');
  const [entry] = history();
  assert.equal(entry.command, 'smart_970');
  assert.equal(entry.status, 'done');
  assert.equal(entry.code, 0);
  assert.equal(entry.approvalMethod, 'phone');
  assert.deepEqual(pendingAlerts(), []);
  assert.deepEqual(entry.assessments.pl, [{ model: 'demo', level: 'high' }]);
  assert.ok(!JSON.stringify(entry).includes(token));
  assert.equal((await answer(id, 'chat-1', 'once')).ok, false);
  const denied = (await request.handler({ action: 'swap_16g' }, ctx)).structuredContent.id;
  assert.equal((await answer(denied, 'chat-1', 'deny')).ok, true);
  assert.equal((await status.handler({ id: denied }, ctx)).structuredContent.status, 'denied');
  assert.equal(calls.at(-1), 'cancel');
  assert.ok(history().some(item => item.status === 'denied' && item.code == null));
});

test('signed update only retries status after a broker restart', async t => {
  const items = [];
  setBuiltinMcpRuntimeDeps({ chatWidgetStore: {
    create(row) { items.push(row); return { ...row, id: 'card' }; },
    updateState() {},
  } });
  setConsentWidgetBridge(createConsentWidgetBridge({ appendHistory: async () => {} }));
  t.after(() => {
    setBuiltinMcpRuntimeDeps({ chatWidgetStore: undefined });
    setConsentWidgetBridge(null);
  });
  const calls = [];
  const ctx = { session: { chatId: 'update-test' } };
  const bundle = 'c2lnbmVk';
  const { tools: [request, status] } = createAdminTools(async input => {
    calls.push(input.op);
    if (input.op === 'request') {
      assert.equal(input.bundle, bundle);
      return { token: 'b'.repeat(64), origin: 'https://cretli-admin.local:9443', id: 'ref', description: 'Wersja 2' };
    }
    if (calls.length === 2) throw new Error('ECONNRESET');
    return { status: 'done', result: { code: 0 } };
  }, async () => bundle);
  const action = 'admin_update';
  assert.equal((await request.handler({ action, bundle }, ctx)).isError, true);
  const response = await request.handler({ action }, ctx);
  assert.equal(JSON.stringify([items, response]).includes(bundle), false);
  const { id } = response.structuredContent;
  assert.equal((await status.handler({ id }, ctx)).structuredContent.result.code, 0);
  assert.deepEqual(calls, ['request', 'status', 'status']);
});

test('admin_shell creates an admin_run widget with 300s TTL, validates input, and never leaks token', async t => {
  const token = 'c'.repeat(64);
  const sha256 = 'd'.repeat(64);
  const items = [];
  setBuiltinMcpRuntimeDeps({ chatWidgetStore: {
    create(row) { items.push(row); return { ...row, id: 'shell-card' }; },
    updateState(id, state, resolution) { items.push({ id, state, resolution }); },
  } });
  const bridge = createConsentWidgetBridge({ appendHistory: async () => {} });
  setConsentWidgetBridge(bridge);
  t.after(() => {
    setBuiltinMcpRuntimeDeps({ chatWidgetStore: undefined });
    setConsentWidgetBridge(null);
  });
  const calls = [];
  const reviews = [];
  const { tools: [, status, shell], answer, review } = createAdminTools(async input => {
    calls.push(input);
    if (input.op === 'request') {
      return { token, origin: 'https://cretli-admin.local:9443', id: 'shellref', description: 'Polecenie powłoki', sha256 };
    }
    if (input.op === 'cancel') return { status: 'cancelled' };
    return { status: 'done', result: { code: 0, output: 'root\n', reason: 'exit' } };
  }, undefined, async raw => ({ cwd: raw, cwdId: [42, 99] }), async input => {
    reviews.push(input);
    if (reviews.length === 2) throw new Error("offline");
    return { level: 'low' };
  });
  const ctx = { session: { chatId: 'chat-shell', workspaceFolder: '/tmp/work' } };

  // Validation rejects bad commands, control chars, relative cwd, extra keys.
  assert.equal((await shell.handler({ command: '' }, ctx)).isError, true);
  assert.equal((await shell.handler({ command: 'echo \x00' }, ctx)).isError, true);
  assert.equal((await shell.handler({ command: 'echo ok', cwd: 'relative/path' }, ctx)).isError, true);
  assert.equal((await shell.handler({ command: 'echo ok', extra: true }, ctx)).isError, true);
  assert.equal(calls.length, 0);

  // Valid request defaults cwd to workspaceFolder and uses 300s TTL.
  const before = Date.now();
  const response = await shell.handler({ command: 'id -u' }, ctx);
  assert.equal(response.isError, false);
  const { id, ref, cwd } = response.structuredContent;
  assert.equal(ref, 'shellref');
  assert.equal(cwd, '/tmp/work');
  assert.equal(response.structuredContent.sha256, sha256);
  assert.equal(JSON.stringify([items, response]).includes(token), false);
  assert.equal(items[0].props.kind, 'admin_run');
  assert.ok(bridge.enrich({ ...items[0], state: 'live' }).consent.expiresAt >= before + 295_000);
  assert.deepEqual(calls[0], {
    op: 'request', action: 'shell', chat: 'chat-shell',
    cwd: '/tmp/work', cwd_id: [42, 99], command: 'id -u',
  });
  assert.equal(await review(id, 'wrong-chat', 'pl'), null);
  const results = await Promise.all([review(id, 'chat-shell', 'pl'), review(id, 'chat-shell', 'pl')]);
  assert.deepEqual(reviews, [{ action: 'shell', command: 'id -u', cwd: '/tmp/work' }]);
  assert.deepEqual(results[0], { ref: 'shellref', sha256, analysis: { level: 'low' } });
  assert.equal((await review(id, 'chat-shell', 'en')).analysis, null);
  assert.equal((await review(id, 'chat-shell', 'en')).analysis.level, 'low');
  assert.equal(calls.length, 1);
  assert.equal((await answer(id, 'chat-shell', 'once')).url, 'https://cretli-admin.local:9443/#' + token);
  const done = await status.handler({ id }, ctx);
  assert.equal(done.isError, false);
  assert.deepEqual(done.structuredContent.result, { code: 0, output: 'root\n', reason: 'exit' });

  // Explicit cwd works and denial cancels the job.
  const denied = (await shell.handler({ command: 'loginctl unlock-session 4', cwd: '/' }, ctx)).structuredContent.id;
  assert.equal(calls.at(-1).cwd, '/');
  assert.equal((await answer(denied, 'chat-shell', 'deny')).ok, true);
  assert.equal(await review(denied, 'chat-shell', 'pl'), null);
  assert.equal((await status.handler({ id: denied }, ctx)).structuredContent.status, 'denied');
});

test('Admin review uses local completion only and rejects malformed verdicts', async () => {
  const { reviewAdminAction } = await import('../lib/admin-review.js');
  const input = { command: 'id -u', cwd: '/' };
  const generate = async request => {
    assert.equal(request.feature, 'admin-review');
    assert.match(request.prompt, /id -u/);
    assert.equal(request.model, 'qwen3:8b');
    return JSON.stringify({ effect: 'Reads UID', level: 'low', risk: 'Read only', approve: true });
  };
  const result = await reviewAdminAction(input, 'en', { autoTitle: { provider: 'openai' } }, generate);
  const { elapsedMs, ...reviewData } = result;
  assert.ok(elapsedMs >= 0);
  assert.deepEqual(reviewData, { effect: 'Reads UID', level: 'low', risk: 'Read only', model: 'qwen3:8b', summary: 'low' });
  assert.equal(await reviewAdminAction(input, 'en', {}, async () => '{"level":"approve"}'), null);
  const pinned = { adminAi: { enabled: true, model: 'local:4b' }, decisionExplain: { enabled: false } };
  const review = await reviewAdminAction(input, 'pl', pinned, async request => {
    assert.equal(request.model, 'local:4b');
    return JSON.stringify({ effect: 'Reads UID', level: 'low', risk: 'Read only' });
  });
  assert.equal(review.model, 'local:4b');
  assert.equal(await reviewAdminAction(input, 'pl', { adminAi: { enabled: false } }, assert.fail), null);
  assert.equal(await reviewAdminAction(input, 'pl', { decisionExplain: { enabled: false } }, assert.fail), null);
});

test('Admin supports multiple local models and explicit external selection with partial failure', async () => {
  const { parseAdminAi, reviewAdminAction } = await import('../lib/admin-review.js');
  const providers = [{ id: 'claude', models: [{ id: 'haiku' }] }];
  const local = ['one', 'two'].map(model => ({ provider: 'ollama', model }));
  const targets = [...local, { provider: 'claude', model: 'haiku' }];
  const config = { enabled: true, targets };
  assert.equal(parseAdminAi(config, providers), null);
  assert.equal(parseAdminAi({ ...config, targets: [...local, local[0]] }, providers), null);
  assert.equal(parseAdminAi({ ...config, targets: [] }, providers), null);
  const adminAi = parseAdminAi({ ...config, allowExternal: true }, providers);
  const output = level => JSON.stringify({ effect: 'Reads UID', level, risk: 'Read only' });
  const result = await reviewAdminAction({ command: 'id -u' }, 'pl', { adminAi }, async ({ model }) => {
    if (model === 'two') throw new Error('offline');
    return output('low');
  }, target => ({ ...target, ok: true, adapter: { generate: async () => output('medium') } }));
  assert.deepEqual(result.reviews.map(row => row.model), ['one', 'two', 'claude · haiku']);
  assert.deepEqual(result.reviews.map(row => row.level), ['low', undefined, 'medium']);
  assert.equal(result.reviews[1].unavailable, true);
  assert.equal(result.summary, 'unknown');
});

test('partial assessments never report low risk and high risk takes priority', async () => {
  const { reviewAdminAction } = await import('../lib/admin-review.js');
  const targets = ['one', 'two'].map(model => ({ provider: 'ollama', model }));
  for (const [first, second, expected] of [['low', 'low', 'low'], ['low', 'medium', 'medium'],
    ['high', 'unknown', 'high'], ['low', 'unknown', 'unknown'], ['unknown', 'high', 'high']]) {
    const updates = [];
    const result = await reviewAdminAction({ action: 'demo' }, 'en', { adminAi: { targets } },
      async ({ model }) => JSON.stringify({ level: model === 'one' ? first : second, risk: 'Example', effect: 'Example' }),
      undefined, snapshot => updates.push(snapshot));
    assert.equal(updates.length, 1);
    assert.equal(updates[0].summary, first === 'high' ? 'high' : 'unknown');
    assert.equal(updates[0].reviews[1].pending, true);
    assert.equal(result.summary, expected);
    assert.ok(result.reviews.every(row => Number.isInteger(row.elapsedMs)));
  }
});

test('restart rebinds the existing Admin card and never submits the command twice', async t => {
  const cards = [];
  const store = {
    create(row) { cards.push({ ...row, state: 'live', id: 'card' }); return cards[0]; },
    list() { return cards; },
    updateState(id, state) { cards[0].state = state; },
  };
  setBuiltinMcpRuntimeDeps({ chatWidgetStore: store });
  t.after(() => {
    setBuiltinMcpRuntimeDeps({ chatWidgetStore: undefined });
    setConsentWidgetBridge(null);
  });
  const reset = () => setConsentWidgetBridge(createConsentWidgetBridge({ appendHistory: async () => {} }));
  reset();
  let snapshot;
  const recovery = { load: () => snapshot ? [structuredClone(snapshot)] : [], save: row => { snapshot = structuredClone(row); } };
  const ctx = { session: { chatId: 'demo' } };
  const token = 'd'.repeat(64);
  const original = createAdminTools(async ({ op }) => op === 'request'
    ? { id: 'ref', token, origin: 'https://cretli-admin.local:9443', description: 'SMART' }
    : new Promise(() => {}));
  original.restore(recovery);
  const { id } = (await original.tools[0].handler({ action: 'smart_970' }, ctx)).structuredContent;
  const { expiresAt } = snapshot;
  reset();
  const calls = [];
  const restored = createAdminTools(async input => {
    calls.push(input.op);
    return calls.length === 1 ? { status: 'pending' } : { status: 'done', result: { code: 0 } };
  }, undefined, undefined, async input => input.action);
  restored.restore(recovery);
  assert.equal(cards.length, 1);
  assert.equal(getConsentWidgetBridge().enrich(cards[0]).consent.expiresAt, expiresAt);
  assert.equal((await restored.answer(id, 'other', 'once')).status, 404);
  assert.equal((await restored.review(id, 'demo', 'pl')).analysis, 'smart_970');
  assert.equal((await restored.answer(id, 'demo', 'once')).url, 'https://cretli-admin.local:9443/#' + token);
  const result = await restored.tools[1].handler({ id }, ctx);
  assert.equal(result.structuredContent.result.code, 0);
  assert.deepEqual(calls, ['status', 'status']);
  assert.equal(cards[0].state, 'done');
  assert.equal(JSON.stringify(snapshot).includes(token), false);
  const finished = createAdminTools(assert.fail);
  finished.restore(recovery);
  assert.equal(finished.history()[0].command, 'smart_970');
  assert.equal((await finished.tools[1].handler({ id }, ctx)).structuredContent.status, 'done');
});

test('expired or missing broker tickets cannot reopen or cancel a shell after restart', async () => {
  const ctx = { session: { chatId: 'demo' } };
  for (const expired of [true, false]) {
    const calls = [];
    const tools = createAdminTools(async ({ op }) => {
      calls.push(op);
      if (expired) return { status: 'pending' };
      throw new Error('refused');
    });
    const until = Date.now() + 60000;
    const id = crypto.randomUUID();
    tools.restore({ save() {}, load: () => [{ id, until, expiresAt: expired ? Date.now() - 1 : until,
      job: { status: 'pending', deadline: until, chatId: 'demo', shell: true, token: 'c'.repeat(64) } }] });
    assert.equal((await tools.answer(id, 'demo', 'once')).status, 404);
    assert.equal((await tools.tools[1].handler({ id }, ctx)).structuredContent.status, expired ? 'expired' : 'unknown');
    assert.deepEqual(calls, ['status']);
  }
});
