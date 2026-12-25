/**
 * Contract guards between the tool and release skills and the server: the tool
 * names, arguments, access split, limits and consent codes they document must
 * match the code. Static reads and temporary files only; no tool is executed.
 */

import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeTempDir } from './helpers/temp-dir.js';
import { CRETILI_MCP_TOOL_DEFS } from '../lib/mcp/builtin/catalog.js';
import { BROWSER_AGENT_READ_TOOLS } from '../lib/browser/agent-tools.js';
import { BROWSER_LIMITS } from '../lib/browser/constants.js';
import { CUSTOM_WIDGET_LIMITS, loadWidgetPackage } from '../lib/chat-widgets/custom/package.js';
import { WIDGET_TOOL_POLICY } from '../lib/chat-widgets/custom/tool-scope.js';
import { isServerOnlyChatWidgetType, listChatWidgetTypes } from '../lib/chat-widgets/registry.js';

const root = path.resolve(import.meta.dirname, '..');
const skillsDir = path.join(root, '.agents', 'skills');
const tools = new Map(CRETILI_MCP_TOOL_DEFS.map((tool) => [tool.name, tool]));

/** @param {...string} parts */
const read = (...parts) => fs.readFileSync(path.join(skillsDir, ...parts), 'utf8');

/** @param {string} dir */
function markdownFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((item) => item.isFile() && item.name.endsWith('.md'))
    .map((item) => path.join(item.parentPath, item.name));
}

/** @param {string} dir @returns {string} all `.js` sources below a repository folder */
function sources(dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true, recursive: true })
    .filter((item) => item.isFile() && item.name.endsWith('.js'))
    .map((item) => fs.readFileSync(path.join(item.parentPath, item.name), 'utf8'))
    .join('\n');
}

/** Sorted names of the backticked tools of one family named in a text. */
const namedTools = (text, pattern) => [...new Set([...text.matchAll(pattern)].map((match) => match[1]))].sort();

const TOOL_SKILLS = [
  'cretli-android-devices', 'cretli-apps', 'cretli-browser', 'cretli-chrome-ext',
  'cretli-diagnostics', 'cretli-release', 'cretli-widgets',
];

test('every tool the tool skills name exists in the builtin catalog', () => {
  const pattern = /`((?:android|app|browser|chrome_ext|delegation|harness|mcp|model|port|server|usage|widget|watcher|context|cache|net|secret)_[a-z_]*[a-z])(?=[` {(])/g;
  // Backticked identifiers with a tool prefix that are not tools.
  const notTools = new Set(['delegation_id']);
  const missing = [];
  for (const skill of TOOL_SKILLS) {
    for (const file of markdownFiles(path.join(skillsDir, skill))) {
      for (const name of namedTools(fs.readFileSync(file, 'utf8'), pattern)) {
        if (!notTools.has(name) && !tools.has(name)) missing.push(`${path.relative(skillsDir, file)}: ${name}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('the debugger reference matches the browser_dbg_* schemas and access split', () => {
  const text = read('cretli-browser', 'references', 'debugger.md');
  const rows = [...text.matchAll(/^\| `(browser_dbg_[a-z_]+)` \| (.+?) \| (allowed|denied) \|$/gm)];
  const expected = [...tools.keys()].filter((name) => name.startsWith('browser_dbg_')).sort();
  assert.deepEqual(rows.map((row) => row[1]).sort(), expected);
  for (const [, name, args, access] of rows) {
    const schema = tools.get(name).inputSchema;
    const target = ['browserSessionId', 'browserTabId'];
    const documented = [...args.matchAll(/`([A-Za-z]+)(\??)(?:: true)?`/g)];
    assert.deepEqual(
      documented.map((match) => match[1]).sort(),
      Object.keys(schema.properties).filter((key) => !target.includes(key)).sort(),
      `${name} arguments`,
    );
    assert.deepEqual(
      documented.filter((match) => match[2] !== '?').map((match) => match[1]).sort(),
      schema.required.filter((key) => !target.includes(key)).sort(),
      `${name} required arguments`,
    );
    assert.equal(access === 'allowed', BROWSER_AGENT_READ_TOOLS.includes(name), `${name} access`);
  }
  assert.ok(text.includes(`at most ${BROWSER_LIMITS.DEBUGGER_MAX_BREAKPOINTS} breakpoints`));
  assert.ok(text.includes(`after about ${BROWSER_LIMITS.DEBUGGER_AUTO_RESUME_MS / 1000} seconds`));
  const cleanup = text.split('## Cleanup (also after an error)')[1];
  assert.deepEqual(namedTools(cleanup, /`(browser_dbg_[a-z_]+)/g), ['browser_dbg_del_bp', 'browser_dbg_resume', 'browser_dbg_state']);
  assert.ok(read('cretli-browser', 'SKILL.md').includes('(references/debugger.md)'));
});

test('the browser skill describes tabs with the arguments the server accepts', () => {
  const text = read('cretli-browser', 'SKILL.md');
  const open = tools.get('browser_open').inputSchema.properties;
  for (const key of ['url', 'browserSessionId', 'newTab', 'activate']) assert.ok(open[key], key);
  assert.ok(text.includes('`browser_open { url, browserSessionId, newTab: true }`'));
  assert.deepEqual(tools.get('browser_tabs').inputSchema.required, ['browserSessionId']);
  assert.deepEqual(tools.get('browser_close').inputSchema.required, ['browserSessionId']);
});

test('the chrome extension skill lists exactly the confirm:true actions', () => {
  const text = read('cretli-chrome-ext', 'SKILL.md');
  const sentence = /([A-Za-z/]+) require `confirm: true`/.exec(text);
  const documented = sentence[1].toLowerCase().split('/').sort();
  const needsConfirm = [...tools.values()]
    .filter((tool) => tool.name.startsWith('chrome_ext_') && tool.inputSchema.required?.includes('confirm'))
    .map((tool) => tool.name.slice('chrome_ext_'.length))
    .sort();
  assert.deepEqual(documented, needsConfirm);
});

test('consent and refusal codes of the chrome and android skills exist in the server', () => {
  const server = sources('lib') + sources('extensions');
  const chrome = read('cretli-chrome-ext', 'SKILL.md');
  const android = read('cretli-android-devices', 'SKILL.md');
  const codes = [
    [chrome, ['chrome-ext-policy-pending', 'chrome-ext-policy-denied', 'E_UPLOAD_NOT_APPROVED', 'E_STOPPED_BY_USER']],
    [android, [
      'consent-pending', 'consent-unavailable', 'device-access-denied', 'device-adopt-denied', 'device-remove-denied',
      'device-not-released', 'device-in-human-use', 'device-locked', 'lease-required', 'device-not-in-pool',
    ]],
  ];
  for (const [text, names] of codes) {
    for (const name of names) {
      assert.ok(text.includes(name), `skill no longer documents ${name}`);
      assert.ok(server.includes(name), `the server does not have ${name}`);
    }
  }
  assert.equal(/screencap/.test(android), false, 'raw adb screenshots bypass the device access consent');
});

test('the widget skill matches the package validator and the widget tool allowlist', () => {
  const text = read('cretli-widgets', 'SKILL.md');
  const allowlist = text.split('only an allowlist of built-in tools:')[1].split('They are pinned')[0];
  assert.deepEqual(namedTools(allowlist, /`([a-z_]+)`/g), Object.keys(WIDGET_TOOL_POLICY).sort());
  const limits = `Limits: ${CUSTOM_WIDGET_LIMITS.maxFiles} files, ${CUSTOM_WIDGET_LIMITS.maxFileBytes / 1048576} MiB per file, ${CUSTOM_WIDGET_LIMITS.maxTotalBytes / 1048576} MiB total, ${CUSTOM_WIDGET_LIMITS.maxDepth - 1} directory levels`;
  assert.ok(text.includes(limits), limits);

  const manifest = /```json\n([\s\S]*?)```/.exec(text)[1];
  const workspace = fs.realpathSync(makeTempDir('cretli-skill-widget-'));
  const dir = path.join(workspace, '.cretli', 'widgets', 'todo-ready');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'widget.json'), manifest);
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>x</title>');
  const pkg = loadWidgetPackage({
    scope: 'workspace', base: workspace, id: 'todo-ready',
    lookupTool: (name) => (tools.has(name) ? { name, readOnly: tools.get(name).readOnly } : null),
  });
  assert.deepEqual(pkg.errors, []);
  assert.deepEqual(pkg.manifest.tools, ['todo_list']);
});

test('the release skill stays read-only and reaches every check area', () => {
  const entry = read('cretli-release', 'SKILL.md').replace(/\s+/g, ' ');
  assert.ok(entry.includes('Run a read-only release review'));
  assert.ok(entry.includes('Do not edit files, stage changes, commit, push, or deploy.'));
  assert.ok(entry.includes('no mutating MCP tools, no server start or restart, no builds'));
  assert.ok(entry.includes('(references/release-checks.md)'));
  const checks = read('cretli-release', 'references', 'release-checks.md');
  assert.deepEqual(
    [...checks.matchAll(/^## (.+)$/gm)].map((match) => match[1]),
    ['MCP tools', 'Data migrations', 'Configuration', 'Skills'],
  );
  assert.ok(checks.includes('(mcp-changes.md)'));
  for (const file of ['lib/mcp/mcp-tool-names.js', 'lib/browser/agent-tools.js', 'tests/mcp-tool-names.test.js', 'tests/mcp-builtin-tools.test.js']) {
    assert.ok(read('cretli-release', 'references', 'mcp-changes.md').includes(file), file);
    assert.ok(fs.existsSync(path.join(root, file)), file);
  }
});

/** Wording that lets a skill name a widget type some servers do not have yet. */
const WIDGET_TYPE_GUARD = 'only if `widget_show` offers that type';

/**
 * `widget_show` calls whose type this server cannot show and whose line has no
 * availability guard. Custom package types (`custom:<id>`) are user-defined.
 *
 * @param {string} text
 * @returns {string[]}
 */
function unknownWidgetTypes(text) {
  const usable = new Set(listChatWidgetTypes().filter((type) => !isServerOnlyChatWidgetType(type)));
  return [...text.matchAll(/widget_show\s*\(?\s*\{\s*type:\s*"([^"]+)"/g)]
    .filter((match) => {
      if (match[1].startsWith('custom:') || usable.has(match[1])) return false;
      const lineStart = text.lastIndexOf('\n', match.index) + 1;
      return !text.slice(lineStart, match.index).includes(WIDGET_TYPE_GUARD);
    })
    .map((match) => match[1]);
}

test('skills only name widget types that exist or are guarded by availability', () => {
  const unknown = markdownFiles(skillsDir)
    .flatMap((file) => unknownWidgetTypes(fs.readFileSync(file, 'utf8'))
      .map((type) => `${path.relative(skillsDir, file)}: ${type}`));
  assert.deepEqual(unknown, []);

  assert.deepEqual(unknownWidgetTypes('call `widget_show { type: "no_such_type", props: {} }`'), ['no_such_type']);
  assert.deepEqual(unknownWidgetTypes('widget_show({ type: "consent" })'), ['consent']);
  assert.deepEqual(unknownWidgetTypes(`${WIDGET_TYPE_GUARD}, \`widget_show { type: "no_such_type" }\``), []);
  assert.deepEqual(unknownWidgetTypes(`${WIDGET_TYPE_GUARD}\nwidget_show { type: "no_such_type" }`), ['no_such_type']);
});
