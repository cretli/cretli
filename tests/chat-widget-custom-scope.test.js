/**
 * Server-side scope, argument and mode policy of builtin tools reachable from widgets
 * (review findings 1, 4 and 6), driven through the REAL runner and the REAL builtin catalog:
 * - every allowed tool's scope-widening parameters are classified (pin / forbid / reviewed);
 * - a widget of workspace A can neither read workspace B's memory nor list other workspaces' chats;
 * - arguments are validated against the catalog schema before the handler;
 * - a mutating tool is refused in Plan mode even with consent, and allowed in Agent mode.
 */
import './helpers/isolated-data-dir.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { useChatsBackendFromEnv } from './helpers/chats-backends.js';

await useChatsBackendFromEnv();
const { addChatAsync, getChatByIdAsync, updateChatAsync } = await import('../lib/persist/chats-persist.js');
const { addWorkspaceMemory } = await import('../lib/persist/workspace-memory-persist.js');
const { BUILTIN_TOOLS } = await import('../lib/mcp/builtin/catalog.js');
const { createBuiltinWidgetToolRunner, lookupBuiltinWidgetTool } = await import('../lib/chat-widgets/custom/tool-runner.js');
const { WIDGET_TOOL_POLICY, MAX_SCAN_DEPTH, findScopeParameters, scopeWidgetToolArguments } = await import('../lib/chat-widgets/custom/tool-scope.js');
const { validateToolArguments } = await import('../lib/chat-widgets/custom/schema-validate.js');
const { createCretliMcpToolHandlers } = await import('../lib/mcp/builtin/catalog.js');
const { createInProcessMcpClient } = await import('../lib/mcp/mcp-inprocess-client.js');
const { sanitizeWidgetToolResult } = await import('../lib/chat-widgets/custom/result-sanitize.js');
const { resolveDataPath, resolveProjectPath } = await import('../lib/runtime-paths.js');
const { getDocsService } = await import('../lib/docs/docs-service.js');
const { ISOLATED_DATA_DIR } = await import('./helpers/isolated-data-dir.js');
const { setAppsToolsDeps } = await import('../lib/mcp/builtin/apps-tools.js');
const { loadAppsFile } = await import('../lib/apps/schema.js');
const { WIDGET_FORBIDDEN_TOOLS } = await import('../lib/chat-widgets/custom/package.js');
const { isOperatorOnlyTool } = await import('../lib/operator/operator-tool-policy.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-custom-scope-'));
const wsA = fs.mkdtempSync(path.join(root, 'A-'));
const wsB = fs.mkdtempSync(path.join(root, 'B-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const registered = (/** @type {string} */ folder) => [wsA, wsB].some((dir) => path.resolve(dir) === path.resolve(folder));
const runner = createBuiltinWidgetToolRunner({ getChat: getChatByIdAsync, isRegisteredFolder: registered });
/** @param {any} result */
const text = (result) => JSON.stringify(result);
/** @param {Promise<any>} promise @param {string} code */
const refusedWith = (promise, code) => assert.rejects(promise, (error) => /** @type {any} */ (error).code === code);

const chatA = await addChatAsync('scope-session-a', 'Alpha workspace chat', undefined, wsA);
const chatB = await addChatAsync('scope-session-b', 'SecretBeta workspace chat', undefined, wsB);
addWorkspaceMemory(wsA, { type: 'context', key: 'a-note', value: 'alpha memory value' });
addWorkspaceMemory(wsB, { type: 'context', key: 'b-note', value: 'SecretBeta memory value' });

describe('allowlist and schema scan', () => {
  it('every allowed tool exists, is not forbidden/operator-only, and each scope parameter is classified', () => {
    const names = Object.keys(WIDGET_TOOL_POLICY);
    assert.ok(names.length > 0);
    for (const name of names) {
      const tool = BUILTIN_TOOLS.find((row) => row.name === name);
      assert.ok(tool, `${name} is in the catalog`);
      assert.ok(lookupBuiltinWidgetTool(name), `${name} resolves for widgets`);
      assert.ok(!WIDGET_FORBIDDEN_TOOLS.includes(name) && !isOperatorOnlyTool(name), `${name} is not forbidden`);
      const policy = /** @type {any} */ (WIDGET_TOOL_POLICY)[name];
      const covered = new Set([...Object.keys(policy.pin || {}), ...(policy.forbid || []), ...Object.keys(policy.reviewed || {})]);
      const deep = new Set(policy.forbidDeep || []);
      for (const found of findScopeParameters(tool.inputSchema)) {
        const last = found.split('.').pop() || found;
        assert.ok(covered.has(found) || covered.has(last) || [...deep].some((key) => found.split('.').includes(key)), `${name}: scope parameter "${found}" is not classified in WIDGET_TOOL_POLICY`);
      }
      // A pin or forbid must name a real parameter, otherwise it protects nothing.
      for (const param of [...Object.keys(policy.pin || {}), ...(policy.forbid || [])]) {
        assert.ok(Object.hasOwn(tool.inputSchema?.properties || {}, param), `${name}: "${param}" is not a schema parameter`);
      }
      for (const key of deep) assert.ok(JSON.stringify(tool.inputSchema).includes(`"${key}"`), `${name}: forbidDeep "${key}" not in schema`);
    }
  });

  it('tools that cannot be scoped are not available to widgets', () => {
    for (const name of ['app_status', 'watcher_status', 'watcher_show', 'todo_move', 'chat_show', 'chat_history', 'chat_find', 'chat_event', 'chat_rename', 'chat_archive', 'chat_move', 'usage_summary', 'wsreg_add', 'wsreg_list', 'project_ws_add', 'project_ws_list', 'project_ws_update', 'project_ws_remove', 'browser_open', 'chrome_call', 'device_run', 'lesson_list', 'delegation_start', 'port_expose', 'apk_publish', 'server_logs', 'android_install', 'secret_request', 'chat_delete', 'widget_show', 'server_restart']) {
      assert.equal(lookupBuiltinWidgetTool(name), null, `${name} must not be reachable`);
    }
  });

  it('the scan is not vacuous: an unclassified scope parameter would be found', () => {
    assert.deepEqual(findScopeParameters({ properties: { workspace_folder: { type: 'string' }, nested: { properties: { chat_id: {} } }, title: {} } }).sort(), ['nested.chat_id', 'workspace_folder']);
  });
});

describe('workspace pinning through the real runner (A -> B)', () => {
  it('wmem_list returns only the widget workspace and refuses the folder of B', async () => {
    const own = await runner.run({ chatId: chatA.id, name: 'wmem_list', args: {}, mode: 'plan' });
    assert.notEqual(own.isError, true, text(own));
    assert.ok(text(own).includes('alpha memory value'));
    assert.ok(!text(own).includes('SecretBeta'));
    await refusedWith(runner.run({ chatId: chatA.id, name: 'wmem_list', args: { workspace_folder: wsB }, mode: 'plan' }), 'tool_scope_violation');
    // The own folder (any spelling that resolves to it) is fine and returns A's data.
    const explicit = await runner.run({ chatId: chatA.id, name: 'wmem_list', args: { workspace_folder: `${wsA}/.` }, mode: 'plan' });
    assert.ok(text(explicit).includes('alpha memory value') && !text(explicit).includes('SecretBeta'));
  });

  it('wmem_add / wmem_delete cannot write to B', async () => {
    await refusedWith(runner.run({ chatId: chatA.id, name: 'wmem_add', args: { type: 'context', key: 'x', value: 'y', workspace_folder: wsB }, mode: 'agent' }), 'tool_scope_violation');
    await refusedWith(runner.run({ chatId: chatA.id, name: 'wmem_delete', args: { id: 'whatever', workspace_folder: wsB }, mode: 'agent' }), 'tool_scope_violation');
  });

  it('chat_list refuses scope=all and a workspace selector, and lists only chats of A', async () => {
    await refusedWith(runner.run({ chatId: chatA.id, name: 'chat_list', args: { scope: 'all' }, mode: 'plan' }), 'tool_scope_violation');
    await refusedWith(runner.run({ chatId: chatA.id, name: 'chat_list', args: { workspace: 'B-' }, mode: 'plan' }), 'tool_scope_violation');
    const own = await runner.run({ chatId: chatA.id, name: 'chat_list', args: {}, mode: 'plan' });
    assert.ok(text(own).includes('Alpha workspace chat'));
    assert.ok(!text(own).includes('SecretBeta'), 'B chats are never returned');
  });

  it('an unknown parameter name that might select a workspace is rejected, not passed on', async () => {
    await refusedWith(runner.run({ chatId: chatA.id, name: 'wmem_list', args: { workspaceFolder: wsB }, mode: 'plan' }), 'tool_arguments_invalid');
    await refusedWith(runner.run({ chatId: chatA.id, name: 'todo_list', args: { workspace_folder: wsB }, mode: 'plan' }), 'tool_arguments_invalid');
    await refusedWith(runner.run({ chatId: chatA.id, name: 'todo_create', args: { title: 't', idempotency_key: 'k', orchestrator_chat_id: chatB.id }, mode: 'agent' }), 'tool_scope_violation');
    await refusedWith(runner.run({ chatId: chatA.id, name: 'todo_update', args: { todo_id: 'x', expected_updated_at: 'y', patch: { attachments_add: [{ path: '/etc/passwd' }] } }, mode: 'agent' }), 'tool_scope_violation');
  });

  it('scopeWidgetToolArguments pins from the context and never from the arguments', () => {
    const pinned = /** @type {any} */ (scopeWidgetToolArguments({ name: 'wmem_list', args: {}, context: { workspaceFolder: wsA } }));
    assert.equal(pinned.args.workspace_folder, wsA);
    assert.equal(/** @type {any} */ (scopeWidgetToolArguments({ name: 'chat_list', args: {}, context: { workspaceFolder: wsA } })).args.scope, 'workspace');
    assert.equal(scopeWidgetToolArguments({ name: 'secret_request', args: {}, context: { workspaceFolder: wsA } }).ok, false);
  });
});

describe('argument validation against the real catalog schema', () => {
  it('rejects wrong types, unknown keys and missing required values before the handler', async () => {
    await refusedWith(runner.run({ chatId: chatA.id, name: 'todo_list', args: { status: ['ready'], limit: '1' }, mode: 'plan' }), 'tool_arguments_invalid');
    await refusedWith(runner.run({ chatId: chatA.id, name: 'todo_list', args: { status: 'ready', bogus: 1 }, mode: 'plan' }), 'tool_arguments_invalid');
    await refusedWith(runner.run({ chatId: chatA.id, name: 'todo_create', args: { body: 'no title' }, mode: 'agent' }), 'tool_arguments_invalid');
    await refusedWith(runner.run({ chatId: chatA.id, name: 'todo_create', args: { title: 't', idempotency_key: 'k', priority: 'extreme' }, mode: 'agent' }), 'tool_arguments_invalid');
    const ok = await runner.run({ chatId: chatA.id, name: 'todo_list', args: { status: 'ready', limit: 1 }, mode: 'plan' });
    assert.notEqual(ok.isError, true, text(ok));
  });

  it('validator semantics: nested objects, arrays, enum, ranges, additionalProperties', () => {
    const schema = {
      type: 'object',
      required: ['a'],
      properties: {
        a: { type: 'string', minLength: 2, maxLength: 4 },
        n: { type: 'integer', minimum: 1, maximum: 5 },
        list: { type: 'array', items: { type: 'string', enum: ['x', 'y'] }, maxItems: 2 },
        nested: { type: 'object', properties: { k: { type: 'boolean' } }, additionalProperties: false },
      },
    };
    const ok = (/** @type {any} */ args) => validateToolArguments(schema, args).ok;
    assert.equal(ok({ a: 'abc' }), true);
    assert.equal(ok({}), false, 'required');
    assert.equal(ok({ a: 'a' }), false, 'minLength');
    assert.equal(ok({ a: 'abcde' }), false, 'maxLength');
    assert.equal(ok({ a: 'ab', n: 6 }), false, 'maximum');
    assert.equal(ok({ a: 'ab', n: 1.5 }), false, 'integer');
    assert.equal(ok({ a: 'ab', list: ['z'] }), false, 'items enum');
    assert.equal(ok({ a: 'ab', list: ['x', 'y', 'x'] }), false, 'maxItems');
    assert.equal(ok({ a: 'ab', nested: { k: true, extra: 1 } }), false, 'nested additionalProperties');
    assert.equal(ok({ a: 'ab', extra: 1 }), false, 'unknown top-level key');
    const bad = /** @type {any} */ (validateToolArguments(schema, { a: 'secret-value-123456' }));
    assert.ok(!bad.message.includes('secret-value'), 'the message never contains the value');
  });
});

describe('chat mode is independent of consent', () => {
  it('Plan and Ask chats refuse a consented mutating tool; an Agent chat runs it', async () => {
    const chat = await addChatAsync('scope-session-mode', 'Mode chat', undefined, wsA);
    const args = { title: 'from widget', idempotency_key: 'mode-1' };
    await updateChatAsync(chat.id, { sdkMode: 'plan' });
    await refusedWith(runner.run({ chatId: chat.id, name: 'todo_create', args, mode: 'agent' }), 'plan_mode_denied');
    await updateChatAsync(chat.id, { sdkMode: 'ask' });
    await refusedWith(runner.run({ chatId: chat.id, name: 'todo_create', args, mode: 'agent' }), 'plan_mode_denied');
    // Read-only tools stay available in Plan.
    await updateChatAsync(chat.id, { sdkMode: 'plan' });
    assert.notEqual((await runner.run({ chatId: chat.id, name: 'todo_list', args: {}, mode: 'plan' })).isError, true);
    await updateChatAsync(chat.id, { sdkMode: 'agent' });
    const created = await runner.run({ chatId: chat.id, name: 'todo_create', args, mode: 'agent' });
    assert.notEqual(created.isError, true, text(created));
  });
});

describe('forbidDeep fails closed on deep nesting', () => {
  /** @param {number} depth */
  const nest = (depth) => { /** @type {any} */ let value = { leaf: 1 }; for (let i = 0; i < depth; i += 1) value = { n: value }; return value; };
  it('refuses arguments nested deeper than the scan depth, accepts shallower ones', () => {
    const context = { workspaceFolder: wsA };
    const deep = scopeWidgetToolArguments({ name: 'todo_update', args: { todo_id: 'x', expected_updated_at: 'y', patch: nest(MAX_SCAN_DEPTH + 2) }, context });
    assert.equal(deep.ok, false);
    assert.equal(/** @type {any} */ (deep).code, 'tool_scope_violation');
    const shallow = scopeWidgetToolArguments({ name: 'todo_update', args: { todo_id: 'x', expected_updated_at: 'y', patch: nest(3) }, context });
    assert.equal(shallow.ok, true);
    // A forbidden key just inside the limit is still found.
    const hidden = scopeWidgetToolArguments({ name: 'todo_update', args: { todo_id: 'x', expected_updated_at: 'y', patch: { a: { b: { attachments_add: [] } } } }, context });
    assert.equal(hidden.ok, false);
  });
});

describe('results of allowlisted tools carry neither another workspace\'s data nor host paths', () => {
  it('every allowed tool succeeds in A with A data and leaks no B marker, install root, home dir or data dir', async () => {
    const secretPort = 45999;
    // The apps service of the server reads the registry of the workspace it is asked for (scope.dir
    // comes from the pinned chat workspace); the stub does the same with the real registry loader.
    setAppsToolsDeps({ apps: () => ({ list: (/** @type {{ dir?: string }} */ scope) => ({ ok: true, exists: true, apps: /** @type {any} */ (loadAppsFile(String(scope?.dir || ''))).apps || [] }) }) });
    // The docs engine resolves the workspace from the folder the runner pinned (stand-in for the registry lookup).
    const docs = getDocsService(ISOLATED_DATA_DIR, { resolveScope: async (_dir, scope) => ({ workspaceUuid: `ws-${path.basename(String(scope.workspaceFolder))}`, homeFolder: String(scope.workspaceFolder) }), targetExists: async () => false });
    for (const [dir, id, label, note] of [[wsA, 'alpha-app', 'Alpha App', 'AlphaBody'], [wsB, 'beta-app', 'SecretBeta App', 'SecretBeta body']]) {
      fs.mkdirSync(path.join(dir, '.cretli'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.cretli', 'apps.json'), JSON.stringify({ version: 1, apps: [{ id, name: label, start: { command: 'node', args: [`${id}.js`] }, ports: [{ port: dir === wsB ? secretPort : 45998, bind: '127.0.0.1', role: 'http' }] }] }));
      fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'docs', `${dir === wsB ? 'secret-beta' : 'alpha'}.md`), `# ${label} note\n${note}\n`);
    }
    const createdB = await runner.run({ chatId: chatB.id, name: 'todo_create', args: { title: 'SecretBeta todo', idempotency_key: 'beta-1' }, mode: 'agent' });
    assert.notEqual(createdB.isError, true, text(createdB));
    const { createServer } = await import('node:net');
    const listener = createServer().listen(secretPort, '127.0.0.1');
    await new Promise((resolve) => listener.once('listening', resolve));

    const forbidden = ['SecretBeta', String(secretPort), 'beta-app', path.basename(wsB), String(process.pid), resolveProjectPath(), resolveDataPath(), os.homedir(), 'todo-execution-prompt', 'execution_protocol_path', wsA, fs.realpathSync(wsA)];
    /** @param {string} label @param {any} result @param {string} [expected] */
    const check = (label, result, expected) => {
      assert.notEqual(result.isError, true, `${label} failed: ${text(result)}`);
      const output = text(result);
      for (const needle of forbidden) assert.ok(!output.includes(needle), `${label} leaked "${needle}"`);
      if (expected) assert.ok(output.includes(expected), `${label} did not return A data "${expected}"`);
    };
    /** @param {string} name @param {Record<string, unknown>} args @param {'plan' | 'agent'} [mode] */
    const runA = (name, args, mode = 'plan') => runner.run({ chatId: chatA.id, name, args, mode });
    try {
      // Mutating tools first: their own results are checked the same way.
      const created = await runA('todo_create', { title: 'Alpha todo', status: 'ready', idempotency_key: 'alpha-1' }, 'agent');
      check('todo_create', created, 'Alpha todo');
      const alpha = /** @type {any} */ (created.structuredContent)?.item || /** @type {any} */ (created.structuredContent) || {};
      const alphaId = String(alpha.id || '');
      assert.ok(alphaId, `todo_create returned no id: ${text(created)}`);
      check('todo_update', await runA('todo_update', { todo_id: alphaId, expected_updated_at: String(alpha.updated_at || alpha.updatedAt || ''), patch: { body: 'Alpha body text' } }, 'agent'), 'Alpha');
      check('wmem_add', await runA('wmem_add', { type: 'context', key: 'alpha-extra', value: 'alpha extra value' }, 'agent'), 'alpha-extra');
      const memoryList = /** @type {any} */ ((await runA('wmem_list', {})).structuredContent);
      const extra = (memoryList?.entries || memoryList?.items || []).find((/** @type {any} */ row) => row.key === 'alpha-extra');
      check('wmem_delete', await runA('wmem_delete', { id: String(extra?.id || 'alpha-extra') }, 'agent'));

      /** @type {Record<string, [Record<string, unknown>, string]>} */
      const reads = {
        todo_list: [{}, 'Alpha todo'],
        todo_show: [{ todo_id: alphaId }, 'Alpha todo'],
        todo_next_ready: [{}, 'Alpha todo'],
        doc_list: [{}, 'alpha.md'],
        doc_search: [{ q: 'AlphaBody' }, 'alpha'],
        doc_read: [{ path: 'alpha.md' }, 'AlphaBody'],
        doc_backlinks: [{ path: 'alpha.md' }, ''],
        app_list: [{}, 'alpha-app'],
        model_list: [{ harness: 'opencode' }, ''],
        harness_list: [{}, ''],
        wmem_list: [{}, 'alpha memory value'],
        chat_list: [{}, 'Alpha workspace chat'],
      };
      const readTools = Object.keys(WIDGET_TOOL_POLICY).filter((name) => lookupBuiltinWidgetTool(name)?.readOnly === true);
      assert.deepEqual(readTools.sort(), Object.keys(reads).sort(), 'every allowed read tool has a positive case');
      for (const [name, [args, expected]] of Object.entries(reads)) check(name, await runA(name, args), expected || undefined);
    } finally {
      listener.close();
      docs.close();
    }
  });

  it('the sanitizer is what removes the install path: the raw todo_show result does carry it', async () => {
    const context = { chatId: chatA.id, sessionId: '', workspaceId: '', workspaceFolder: wsA, workspaceFile: '', harness: 'chat-widget', mode: 'plan' };
    const handlers = createCretliMcpToolHandlers(createInProcessMcpClient(context), context);
    const todos = await runner.run({ chatId: chatA.id, name: 'todo_list', args: {}, mode: 'plan' });
    const id = String(/** @type {any} */ (todos.structuredContent)?.items?.[0]?.id || '');
    assert.ok(id, 'an A todo exists from the previous test');
    const raw = text(await handlers.todo_show({ todo_id: id }));
    assert.ok(raw.includes('todo-execution-prompt'), 'raw result leaks the install path (what the sanitizer must strip)');
    const clean = sanitizeWidgetToolResult({ content: [{ type: 'text', text: `a\nexecution_protocol_path: ${resolveProjectPath('lib', 'x.js')}\nb ${os.homedir()}/x ${wsA}/y` }], structuredContent: { execution_protocol_path: '/x', nested: [{ file: `${resolveDataPath()}/f` }] } }, { workspaceFolder: wsA });
    const out = text(clean);
    assert.ok(!out.includes('execution_protocol_path') && !out.includes(resolveProjectPath()) && !out.includes(os.homedir()) && !out.includes(wsA), out);
    assert.ok(out.includes('<workspace>/y') && out.includes('<data>/f'), out);
  });
});
