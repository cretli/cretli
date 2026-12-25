/**
 * Completeness guards for the `cretli-ui` skill: its generated component
 * catalogue must cover every `cr-*` element in `app_front/components/`, and the
 * paths, tokens and webpack/service-worker facts it states must exist.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import './helpers/isolated-data-dir.js';
import {
  CATALOG_END,
  CATALOG_START,
  DEFAULT_PATHS,
  REGISTRATION_EXCEPTIONS,
  barrelImports,
  renderCatalog,
  replaceCatalog,
  scanComponents,
  verifyCatalog,
} from '../scripts/skill-ui-catalog.js';

const root = path.resolve(import.meta.dirname, '..');
const skillDir = path.join(root, '.agents', 'skills', 'cretli-ui');
const referencesDir = path.join(skillDir, 'references');
const reference = fs.readFileSync(DEFAULT_PATHS.reference, 'utf8');

/** Copies `components/ui` into a temp dir so a test can break it safely. */
function tempUiDir() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-ui-catalog-'));
  const uiDir = path.join(base, 'components', 'ui');
  fs.cpSync(DEFAULT_PATHS.uiDir, uiDir, { recursive: true });
  return { base, uiDir, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

const FAKE_COMPONENT = `import { LitElement, html } from 'lit';
class CrFakeWidget extends LitElement {
  static properties = { value: { type: String } };
  render() { return html\`<slot></slot>\`; }
}
if (!customElements.get('cr-fake-widget')) customElements.define('cr-fake-widget', CrFakeWidget);
`;

test('the catalogue lists every cr-* component and is up to date', () => {
  const components = scanComponents();
  assert.deepEqual(verifyCatalog(reference, components), []);
  assert.equal(reference.includes(CATALOG_START), true);
  assert.equal(reference.includes(CATALOG_END), true);
});

test('the catalogue names the primitives the leaf requires', () => {
  const tags = new Set(scanComponents().filter((c) => c.registration === 'barrel').map((c) => c.tag));
  for (const tag of [
    'cr-switch', 'cr-radio', 'cr-sheet', 'cr-dropdown-menu', 'cr-tabs',
    'cr-segmented-control', 'cr-skeleton', 'cr-meter', 'cr-dialog',
  ]) {
    assert.ok(tags.has(tag), `${tag} is not a barrel component`);
    assert.ok(reference.includes(`| \`${tag}\` |`), `${tag} missing from components.md`);
  }
});

test('registration exceptions are exactly the files the barrel does not import', () => {
  const barrel = barrelImports(path.join(DEFAULT_PATHS.uiDir, 'index.js'));
  const unimported = scanComponents()
    .filter((c) => c.registration !== 'domain' && !barrel.has(path.basename(c.file)))
    .map((c) => path.basename(c.file))
    .sort();
  assert.deepEqual(unimported, Object.keys(REGISTRATION_EXCEPTIONS).sort());
});

test('a component missing from the catalogue is detected (negative)', () => {
  const { uiDir, cleanup } = tempUiDir();
  try {
    fs.writeFileSync(path.join(uiDir, 'cr-fake-widget.js'), FAKE_COMPONENT);
    fs.appendFileSync(path.join(uiDir, 'index.js'), "import './cr-fake-widget.js';\n");
    const problems = verifyCatalog(reference, scanComponents({ uiDir, domainDirs: [] }), { uiDir });
    assert.ok(problems.some((p) => p.startsWith('cr-fake-widget') && p.includes('missing from the catalogue')), problems.join('\n'));
    // Regenerating fixes it, so the test fails for the right reason only.
    const regenerated = replaceCatalog(reference, renderCatalog(scanComponents({ uiDir, domainDirs: [] })));
    assert.deepEqual(verifyCatalog(regenerated, scanComponents({ uiDir, domainDirs: [] }), { uiDir, domainDirs: [] }), []);
  } finally {
    cleanup();
  }
});

test('a component neither in the barrel nor an exception is detected (negative)', () => {
  const { uiDir, cleanup } = tempUiDir();
  try {
    fs.writeFileSync(path.join(uiDir, 'cr-fake-widget.js'), FAKE_COMPONENT);
    const components = scanComponents({ uiDir, domainDirs: [] });
    const regenerated = replaceCatalog(reference, renderCatalog(components));
    const problems = verifyCatalog(regenerated, components, { uiDir });
    assert.ok(problems.some((p) => p.includes('cr-fake-widget') && p.includes('neither in the barrel')), problems.join('\n'));
  } finally {
    cleanup();
  }
});

test('a component with an unreadable define() call is detected (negative)', () => {
  const { uiDir, cleanup } = tempUiDir();
  try {
    fs.writeFileSync(path.join(uiDir, 'cr-fake-widget.js'), FAKE_COMPONENT.replace("define('cr-fake-widget'", 'define(TAG'));
    const problems = verifyCatalog(reference, scanComponents({ uiDir, domainDirs: [] }), { uiDir });
    assert.ok(problems.some((p) => p.startsWith('components/ui/cr-fake-widget.js defines no detectable')), problems.join('\n'));
  } finally {
    cleanup();
  }
});

test('an unreadable define() in a domain folder is detected (negative)', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-ui-domain-'));
  try {
    const domainDirs = ['chat', 'todo'].map((name) => path.join(base, 'components', name));
    for (const dir of domainDirs) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'cr-fake-widget.js'), FAKE_COMPONENT.replace("define('cr-fake-widget'", 'define(TAG'));
    }
    const components = scanComponents({ domainDirs, appFront: base });
    const problems = verifyCatalog(reference, components, { domainDirs });
    for (const name of ['chat', 'todo']) {
      assert.ok(problems.some((p) => p.startsWith(`components/${name}/cr-fake-widget.js defines no detectable`)), problems.join('\n'));
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('property-only and internal reactive properties are told apart', () => {
  const { uiDir, cleanup } = tempUiDir();
  try {
    fs.writeFileSync(path.join(uiDir, 'cr-fake-widget.js'), FAKE_COMPONENT.replace(
      'value: { type: String }',
      `value: { type: String },
    items: { attribute: false },
    ready: {
      type: Boolean,
      attribute: false,
    },
    count: { type: Number, state: true },
    log: {
      state: true,
    },
    ariaText: { type: String, attribute: 'aria-text' }`,
    ));
    const fake = scanComponents({ uiDir, domainDirs: [] }).find((c) => c.tag === 'cr-fake-widget');
    assert.deepEqual(fake.props, ['value', '`items` (property only)', '`ready` (property only)', 'ariaText (`aria-text`)']);
  } finally {
    cleanup();
  }
});

test('replaceCatalog keeps the text around the block', () => {
  const text = `before\n${CATALOG_START}\nold\n${CATALOG_END}\nafter\n`;
  const block = `${CATALOG_START}\nnew\n${CATALOG_END}`;
  assert.equal(replaceCatalog(text, block), `before\n${block}\nafter\n`);
});

test('a row deleted from the catalogue is detected (negative)', () => {
  const stripped = reference.split('\n').filter((line) => !line.startsWith('| `cr-switch` |')).join('\n');
  const problems = verifyCatalog(stripped, scanComponents());
  assert.ok(problems.some((p) => p.startsWith('cr-switch') && p.includes('missing from the catalogue')), problems.join('\n'));
});

test('a stale exception and a dangling barrel import are detected (negative)', () => {
  const { uiDir, cleanup } = tempUiDir();
  try {
    fs.appendFileSync(path.join(uiDir, 'index.js'), "import './cr-todo-card.js';\nimport './cr-gone.js';\n");
    const problems = verifyCatalog(reference, scanComponents({ uiDir, domainDirs: [] }), { uiDir });
    assert.ok(problems.some((p) => p.includes('cr-todo-card.js') && p.includes('registration exception')), problems.join('\n'));
    assert.ok(problems.some((p) => p.includes('cr-gone.js') && p.includes('does not exist')), problems.join('\n'));
  } finally {
    cleanup();
  }
});

test('catalogue markers are required', () => {
  assert.deepEqual(verifyCatalog('# no block', scanComponents()), ['catalog markers missing from the reference']);
});

/** @returns {{ file: string, text: string }[]} */
function skillTexts() {
  const files = [path.join(skillDir, 'SKILL.md'), ...fs.readdirSync(referencesDir).map((name) => path.join(referencesDir, name))];
  return files.filter((file) => file.endsWith('.md')).map((file) => ({ file, text: fs.readFileSync(file, 'utf8') }));
}

test('repository paths named in backticks by the skill exist', () => {
  const missing = [];
  for (const { file, text } of skillTexts()) {
    for (const match of text.matchAll(/`((?:app_front|lib|public|docs|tests|scripts|\.agents)\/[A-Za-z0-9_./-]+)`/g)) {
      const target = match[1].replace(/[.,;:]+$/, '');
      // public/dist/ is gitignored build output; a fresh checkout does not have it.
      if (target.startsWith('public/dist/')) continue;
      if (!fs.existsSync(path.join(root, target))) missing.push(`${path.basename(file)} -> ${target}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('app_front-relative files named by the skill exist', () => {
  const missing = [];
  for (const { file, text } of skillTexts()) {
    for (const match of text.matchAll(/`((?:components|features|core|css|i18n|login|embed)\/[A-Za-z0-9_./-]+\.(?:js|scss))`/g)) {
      if (!fs.existsSync(path.join(root, 'app_front', match[1]))) missing.push(`${path.basename(file)} -> ${match[1]}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('tokens named by the skill are defined in the frontend (or are explicit anti-examples)', () => {
  const sources = [];
  const walk = (dir) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'generated'].includes(item.name)) continue;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) walk(full);
      else if (/\.(scss|css|js)$/.test(item.name)) sources.push(fs.readFileSync(full, 'utf8'));
    }
  };
  walk(path.join(root, 'app_front', 'css'));
  walk(path.join(root, 'app_front', 'core'));
  walk(path.join(root, 'app_front', 'components'));
  const haystack = sources.join('\n');
  // Named only to forbid them, or deliberately written as families/placeholders.
  const forbidden = new Set(['--cr-gap-', '--cr-input-bg', '--cr-border-control', '--cr-text-']);
  const undefinedTokens = new Set();
  for (const { text } of skillTexts()) {
    const body = text.slice(0, text.includes(CATALOG_START) ? text.indexOf(CATALOG_START) : undefined);
    for (const match of body.matchAll(/(--cr-[a-z0-9]+(?:-[a-z0-9]+)*)(-?)([*<…]?)/g)) {
      const [, token, dash, suffix] = match;
      if (suffix || dash || [...forbidden].some((f) => token === f.replace(/-$/, ''))) continue;
      if (!haystack.includes(`${token}:`) && !haystack.includes(`'${token}'`)) undefinedTokens.add(token);
    }
  }
  assert.deepEqual([...undefinedTokens].sort(), []);
});

test('webpack, service worker and server facts in pre-auth.md hold', () => {
  const common = fs.readFileSync(path.join(root, 'app_front', 'webpack.common.js'), 'utf8');
  assert.match(common, /login:\s*'\.\/login\/LoginApp\.js'/);
  assert.match(common, /name:\s*'vendor-login'/);
  assert.match(common, /'embed-widget':/);
  const sw = fs.readFileSync(path.join(root, 'public', 'sw.js'), 'utf8');
  const shell = sw.slice(sw.indexOf('const SHELL_ASSETS'), sw.indexOf(']', sw.indexOf('const SHELL_ASSETS')));
  for (const asset of ['/login.html', '/dist/app/login.css', '/dist/app/vendor-login.bundle.js', '/dist/app/login.bundle.js', '/dist/app/i18n-pl.bundle.js']) {
    assert.ok(shell.includes(`'${asset}'`), `SHELL_ASSETS lacks ${asset}`);
  }
  const auth = fs.readFileSync(path.join(root, 'lib', 'auth.js'), 'utf8');
  for (const api of ['/api/login', '/api/logout', '/api/setup', '/api/auth-status']) {
    assert.ok(auth.includes(`'${api}'`), `PUBLIC_API_PATHS lacks ${api}`);
  }
  const login = fs.readFileSync(path.join(root, 'app_front', 'login', 'LoginApp.js'), 'utf8');
  assert.match(login, /createRenderRoot\(\)\s*\{\s*return this/);
  assert.doesNotMatch(login, /components\/ui\/index\.js/);
  for (const name of ['dialog', 'bar-input', 'bar-button']) {
    assert.ok(login.includes(`../components/ui/cr-${name}.js`));
  }
  assert.equal(/components\/(?:chat|todo)\//.test(login), false, 'the pre-auth entry imports a domain component');
});

test('the pre-auth entry only reaches barrel components', () => {
  // Everything the barrel imports must stay free of the registration exceptions' domain modules.
  const barrelText = fs.readFileSync(path.join(DEFAULT_PATHS.uiDir, 'index.js'), 'utf8');
  for (const file of Object.keys(REGISTRATION_EXCEPTIONS)) assert.equal(barrelText.includes(file), false, `${file} is in the barrel`);
});

test('chat widget view folders and registry types named by the skill exist', async () => {
  const { listChatWidgetTypes } = await import('../lib/chat-widgets/registry.js');
  const types = new Set(listChatWidgetTypes());
  for (const type of ['todo', 'decision', 'usage', 'settings', 'consent', 'secret_request', 'app', 'archive', 'desktop', 'android', 'external_action']) {
    assert.ok(types.has(type), `registry lost widget type ${type}`);
  }
  const text = fs.readFileSync(path.join(referencesDir, 'chat-widgets.md'), 'utf8');
  const list = /\(for example\s+([^)]+)\)/.exec(text.replace(/\s+/g, ' '));
  assert.ok(list, 'chat-widgets.md lost its folder list');
  for (const name of [...list[1].matchAll(/`([A-Za-z]+)`/g)].map((m) => m[1])) {
    assert.ok(fs.existsSync(path.join(root, 'app_front', 'features', 'chat', 'widgets', name)), `widgets/${name} does not exist`);
  }
  assert.ok(fs.existsSync(path.join(root, 'app_front', 'features', 'chat', 'widgets', 'cr-chat-widget.js')));
});

test('SKILL.md keeps the rules that predate the split', () => {
  const entry = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
  for (const needle of [
    'var(--cr-*)', 't(\'key\')', 'cr-dialog', 'app_front/lib/modal.js', 'mdi', 'components/ui/index.js',
    '--cr-control-height', '--cr-field-*', 'no `--cr-gap-*`', 'sentence case', 'vendor chunk',
  ]) {
    assert.ok(entry.includes(needle), `SKILL.md lost: ${needle}`);
  }
});
