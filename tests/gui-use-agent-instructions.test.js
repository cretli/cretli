// GUI Use agent instructions: the examples must fit the real tool schemas and
// the skills must reach every supported harness.
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Ajv from 'ajv';
import { buildGuiItems } from '../lib/android/gui-view.js';
import { inspectWindows } from '../lib/android/gui-window.js';
import { parseUiTree } from '../lib/android/test-flow.js';
import { VALID_TRANSPORTS } from '../lib/agent-transport.js';
import { ANDROID_TEST_MCP_TOOLS } from '../lib/mcp/builtin/android-test-tools.js';
import { createAndroidMcpTools } from '../lib/mcp/builtin/android-tools.js';
import { createAndroidWaitTools } from '../lib/mcp/builtin/android-wait-tools.js';
import { CHROME_EXT_GUI_MCP_TOOLS } from '../lib/mcp/builtin/chrome-ext-gui-tools.js';
import { CHROME_EXT_MCP_TOOLS } from '../lib/mcp/builtin/chrome-ext-tools.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { ensureCursorShare } from '../lib/sdk/cursor-share.ts';
import { applyHarnessOutboundPrompt, applySdkHarnessOutboundPrompt } from '../lib/sdk/harness-plan-prompt.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const ANDROID_SKILL = '.agents/skills/cretli-android/SKILL.md';
const CHROME_SKILL = '.agents/skills/cretli-chrome-ext/SKILL.md';
const SHARED_RULES = 'docs/gui-use-agents.md';
const FILES = [ANDROID_SKILL, CHROME_SKILL, SHARED_RULES];

const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** The GUI Use variants: with the flag on `android_tap` also takes a ref. */
const env = { CRETLI_GUI_USE_ENABLED: '1' };
const tools = new Map([
  ...createAndroidMcpTools({ env }),
  ...createAndroidWaitTools({ env }),
  ...ANDROID_TEST_MCP_TOOLS,
  ...CHROME_EXT_MCP_TOOLS,
  ...CHROME_EXT_GUI_MCP_TOOLS,
  ...WIDGET_MCP_TOOLS,
].map((tool) => [tool.name, tool]));

/** Every ```json block of a file is a list of `{ tool, arguments }` calls. */
const examplesOf = (file) => [...read(file).matchAll(/^```json\n([\s\S]*?)^```$/gm)].flatMap((block) => JSON.parse(block[1]));

test('every example call fits the schema of a real tool', () => {
  const ajv = new Ajv({ strict: false, allErrors: true });
  for (const file of [ANDROID_SKILL, CHROME_SKILL]) assert.ok(examplesOf(file).length >= 5, `${file} lost its examples`);
  for (const file of FILES) {
    for (const call of examplesOf(file)) {
      const tool = tools.get(call.tool);
      assert.ok(tool, `${file}: unknown tool ${call.tool}`);
      const validate = ajv.compile(tool.inputSchema);
      assert.ok(validate(call.arguments), `${file}: ${call.tool} ${ajv.errorsText(validate.errors)}`);
    }
  }
});

test('examples respect the rules the schemas cannot express', () => {
  for (const { tool, arguments: args } of FILES.flatMap(examplesOf)) {
    if (tool === 'android_wait_dev') assert.equal(Number('serial' in args) + Number('id' in args), 1);
    if (tool === 'android_fill') assert.match(args.text, /^[\x20-\x7e]+$/, 'Android text is ASCII only');
    if (['android_read', 'android_find', 'android_fill', 'android_wait', 'android_scroll'].includes(tool)) {
      assert.ok(args.serial && args.package, `${tool} needs serial and package`);
    }
    if (tool === 'android_tap' && args.ref) assert.ok(args.package, 'a ref tap needs the package');
    if (/^chrome_(gui_(click|fill)|ext_open)$/.test(tool)) assert.equal(args.confirm, true);
    // The stdio bridge cuts a request after 30 s.
    if (args.timeout_ms !== undefined) assert.ok(args.timeout_ms < 30_000, `${tool} waits longer than the bridge`);
  }
});

test('every tool named in the instructions exists', () => {
  const known = new Set(tools.keys());
  for (const file of FILES) {
    for (const [name] of read(file).matchAll(/\b(?:android|chrome_ext|chrome_gui)_[a-z_]*[a-z]\b/g)) {
      assert.ok(known.has(name), `${file} names a missing tool: ${name}`);
    }
  }
});

test('the two skills and the shared rules link each other', () => {
  assert.match(read(ANDROID_SKILL), /`docs\/gui-use-agents\.md`/);
  assert.match(read(CHROME_SKILL), /\(\.\.\/cretli-android\/SKILL\.md\)/);
  assert.match(read(CHROME_SKILL), /`docs\/gui-use-agents\.md`/);
  assert.match(read(SHARED_RULES), /cretli-android\/SKILL\.md/);
  assert.match(read(SHARED_RULES), /cretli-chrome-ext\/SKILL\.md/);
});

/** Markdown with line wrapping removed, so a sentence can be matched. */
const prose = (file) => read(file).replace(/\s+/g, ' ');

// The end-to-end half ("nothing is typed") is `fill does not take unexplained
// text for a hint` in android-gui-actions.test.js.
test('a placeholder without a hint counts as a value, as the instructions say', () => {
  const PKG = 'com.example.app';
  const valueLength = (extra) => {
    const xml = `<hierarchy rotation="0"><node class="android.widget.EditText" package="${PKG}" text="you@host"${extra} enabled="true" bounds="[0,0][100,100]" /></hierarchy>`;
    return buildGuiItems(parseUiTree(xml), { package: PKG }).items[0].valueLength;
  };
  assert.equal(valueLength(''), 'you@host'.length);
  assert.equal(valueLength(' hint="you@host"'), 0);
  for (const file of [ANDROID_SKILL, SHARED_RULES]) {
    assert.match(prose(file), /placeholder as text without a `hint`/, file);
    assert.match(prose(file), /the text stays, and nothing is typed \(`status: "unknown"`, `code: "action-unavailable"`\)/, file);
  }
});

test('a shown keyboard does not block a read, as the instructions say', () => {
  const PKG = 'com.example.app';
  const windowOf = (index, hash, title, pkg, type, frame) => [`  Window #${index} Window{${hash} u0 ${title}}:`,
    `    mAttrs={(0,0)(fillxfill) ty=${type}} package=${pkg}`, `    mFrame=${frame} mGivenContentInsets=[0,0][0,0]`].join('\n');
  const dumpsys = [
    windowOf(0, 'f00d', 'InputMethod', 'com.example.keyboard', 'INPUT_METHOD', '[0,1500][1080,2400]'),
    windowOf(1, 'abc1', `${PKG}/${PKG}.Main`, PKG, 'BASE_APPLICATION', '[0,0][1080,2400]'),
    '',
    `  mCurrentFocus=Window{abc1 u0 ${PKG}/${PKG}.Main}`,
  ].join('\n');
  assert.equal(inspectWindows(dumpsys, PKG).imeTop, 1500);
  assert.match(prose(ANDROID_SKILL), /A shown keyboard does not block `android_read`/);
  assert.match(prose(SHARED_RULES), /A shown keyboard does not block a read/);
});

test('every supported harness lists both skills and loads them when named', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-gui-skills-'));
  try {
    for (const transport of VALID_TRANSPORTS) {
      const decorate = transport === 'sdk' ? applySdkHarnessOutboundPrompt : applyHarnessOutboundPrompt;
      const input = {
        cwd: ROOT,
        transport,
        mode: 'agent',
        skipPlanHint: true,
        skillOptions: { additionalDirs: [], appRoot: ROOT, homeDir: home },
        sharedDirs: [],
      };
      const plain = decorate('open the app', input);
      for (const file of [ANDROID_SKILL, CHROME_SKILL]) {
        assert.ok(plain.includes(path.join(ROOT, file)), `${transport}: catalog misses ${file}`);
      }
      assert.doesNotMatch(plain, /\[SKILL: cretli-android\]/, `${transport}: loaded without being named`);
      const named = decorate('Use @cretli-android and @cretli-chrome-ext.', {
        ...input,
        selection: { skillIds: [], parseMentions: true },
      });
      assert.match(named, /\[SKILL: cretli-android\]/, `${transport}: android skill not loaded`);
      assert.match(named, /\[SKILL: cretli-chrome-ext\]/, `${transport}: chrome skill not loaded`);
      assert.match(named, /Never drive the screen with raw `adb`/, `${transport}: body missing`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the shared Cursor skill root carries the new skill', () => {
  const share = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-gui-share-'));
  try {
    ensureCursorShare(ROOT, share);
    const mirrored = path.join(share, '.cursor', 'skills', 'cretli-android', 'SKILL.md');
    assert.equal(fs.readFileSync(mirrored, 'utf8'), read(ANDROID_SKILL));
  } finally {
    fs.rmSync(share, { recursive: true, force: true });
  }
});
