import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SETTINGS_WIDGET_SECTIONS, describeNetworkSettingsLine, describeSettingsWidgetSections, describeWatcherSettingsLine, readSettingsWidgetProps,
} from '../lib/chat-widgets/types/settings.js';
import { listChatWidgetTypes, validateChatWidget } from '../lib/chat-widgets/registry.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

// Props schema: a listed section, an optional tab of that section, no other keys.
assert.ok(listChatWidgetTypes().includes('settings'));
assert.equal(validateChatWidget('settings', { section: 'connection-network' }).ok, true);
assert.equal(validateChatWidget('settings', { section: 'connection-network', tab: 'policy' }).ok, true);
assert.equal(validateChatWidget('settings', { section: 'connection-network', tab: 'nope' }).ok, false);
assert.equal(validateChatWidget('settings', { section: 'connection-network', tab: 3 }).ok, false);
assert.equal(validateChatWidget('settings', { section: 'account' }).ok, false);
assert.equal(validateChatWidget('settings', { section: '__proto__' }).ok, false);
assert.equal(validateChatWidget('settings', {}).ok, false);
assert.equal(validateChatWidget('settings', { section: 'connection-network', extra: 1 }).ok, false);
assert.deepEqual(readSettingsWidgetProps({ section: ' connection-network ' }), { section: 'connection-network', tab: 'status', supported: true });
assert.equal(readSettingsWidgetProps({ section: 'connection-network', tab: 'diagnostics' }).tab, 'diagnostics');
assert.match(describeSettingsWidgetSections(), /^connection-network \(tab: status\|exposures\|diagnostics\|policy\); watcher \(tab: status\)$/);
assert.equal(validateChatWidget('settings', { section: 'watcher' }).ok, true);
assert.equal(validateChatWidget('settings', { section: 'watcher', tab: 'policy' }).ok, false);
assert.deepEqual(readSettingsWidgetProps({ section: 'watcher' }), { section: 'watcher', tab: 'status', supported: true });

// Every listed section has a label in both languages.
for (const spec of Object.values(SETTINGS_WIDGET_SECTIONS)) {
  const [group, key] = spec.labelKey.split('.');
  assert.ok(en[group][key] && pl[group][key], spec.labelKey);
}
for (const dict of [en, pl]) {
  for (const key of ['title', 'open', 'unsupported', 'watcherLoadError', 'watcherActionError']) assert.ok(dict.chatWidgets.settingsWidget[key], key);
  // The prefs page strings under chatWidgets.settings stay intact.
  assert.ok(dict.chatWidgets.settings.title);
}

// Fallback line: helper state, findings and open exposures.
{
  const report = { platform: 'wsl2', helper: { state: 'ready', installed: true }, issues: [{ code: 'loopback-only' }, { code: 'lan-profile-public' }] };
  const exposures = [{ port: 4173, state: 'active' }, { port: 3000, state: 'closed' }];
  assert.equal(describeNetworkSettingsLine(report, exposures, 'status'),
    'Settings > Network (tab status); Windows helper: ready; findings: lan-profile-public; exposures: 4173 active');
  assert.equal(describeNetworkSettingsLine({ platform: 'wsl2', helper: { state: 'helper_missing', installed: false }, issues: [] }, [], 'status'),
    'Settings > Network (tab status); Windows helper: helper_missing (not installed); no findings; no open exposures');
  assert.equal(describeNetworkSettingsLine({ platform: 'linux', issues: [] }, null, 'policy'), 'Settings > Network (tab policy); no findings');
  assert.equal(describeNetworkSettingsLine(null, null, 'status'), 'Settings > Network (tab status); network report unavailable');
}

// Watcher fallback line: mode, pause, stop reason, live cycles (legacy slot 0 too), ready count.
{
  assert.equal(describeWatcherSettingsLine(null), 'Settings > Workspace Watcher; watcher state unavailable');
  assert.equal(describeWatcherSettingsLine({ watcher: { mode: 'observe' }, snapshot: { readyTodoCount: 2 } }),
    'Settings > Workspace Watcher; mode observe; no active cycle; ready todos: 2');
  assert.equal(describeWatcherSettingsLine({
    watcher: { mode: 'autopilot', paused: true, stopReason: 'manual', activeCycles: [{ todoIds: ['abcdef0123456'] }, { todoIds: [] }] },
  }), 'Settings > Workspace Watcher; mode autopilot; paused; stopped: manual; active cycles: abcdef01, ?');
  assert.equal(describeWatcherSettingsLine({ watcher: { mode: 'autopilot', activeCycle: { todoIds: ['12345678ab'] } } }),
    'Settings > Workspace Watcher; mode autopilot; active cycles: 12345678');
}

// widget_show for `settings` only reads: the cached report and the exposure list, nothing else.
{
  const handler = WIDGET_MCP_TOOLS.find((tool) => tool.name === 'widget_show').handler;
  assert.match(WIDGET_MCP_TOOLS[0].description, /settings \{ section, tab\? \}/);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-settings-widget-'));
  const reads = [];
  const portExposureService = new Proxy({}, {
    get(_target, name) {
      if (name === 'list') return async () => { reads.push('list'); return { exposures: [{ port: 4173, state: 'active' }] }; };
      if (name === 'then') return undefined;
      return () => { throw new Error(`widget_show must not call ${String(name)}`); };
    },
  });
  const netEnvReport = async (opts) => { reads.push(`report:${JSON.stringify(opts)}`); return { platform: 'wsl2', helper: { state: 'ready', installed: true }, issues: [] }; };
  setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: createChatWidgetStore({ dataDir }), netEnvReport, portExposureService });
  const session = { chatId: 'chat-1', workspaceFolder: dataDir };
  const result = await handler({ type: 'settings', props: { section: 'connection-network', tab: 'status' } }, { session });
  const text = result.content[0].text;
  assert.match(text, /^Chat widget settings \(live\)/);
  assert.match(text, /Windows helper: ready; no findings; exposures: 4173 active/);
  assert.match(text, /cretli-widget id=[A-Za-z0-9-]+$/);
  assert.deepEqual(reads.sort(), ['list', 'report:{"stale":true}']);

  // Unknown sections and tabs are refused before an instance is stored.
  await assert.rejects(handler({ type: 'settings', props: { section: 'account' } }, { session }), /unknown section or tab\. Available: connection-network/);
  await assert.rejects(handler({ type: 'settings', props: { section: 'connection-network', tab: 'x' } }, { session }), /unknown section or tab/);
  assert.equal(createChatWidgetStore({ dataDir }).list('chat-1').length, 1);

  // A failed read degrades the fallback, never the tool.
  setBuiltinMcpRuntimeDeps({ netEnvReport: async () => { throw new Error('down'); }, portExposureService: { async list() { throw new Error('down'); } } });
  const degraded = await handler({ type: 'settings', props: { section: 'connection-network' } }, { session });
  assert.match(degraded.content[0].text, /network report unavailable/);
  setBuiltinMcpRuntimeDeps({ netEnvReport: undefined, portExposureService: undefined });

  // Section `watcher` reads the calling chat's workspace Watcher view and nothing else.
  const watcherReads = [];
  const client = new Proxy({}, {
    get(_target, name) {
      if (name === 'workspaceWatcherShow') return async (input) => { watcherReads.push(input); return { watcher: { mode: 'observe' }, snapshot: { readyTodoCount: 0 } }; };
      if (name === 'then') return undefined;
      return () => { throw new Error(`widget_show must not call client.${String(name)}`); };
    },
  });
  const shown = await handler({ type: 'settings', props: { section: 'watcher' } }, { session, client });
  assert.match(shown.content[0].text, /Settings > Workspace Watcher; mode observe; no active cycle; ready todos: 0/);
  assert.equal(watcherReads.length, 1);
  assert.equal(watcherReads[0].workspaceFolder, dataDir);
  assert.match(WIDGET_MCP_TOOLS[0].description, /section watcher/);
}

// The section module mounts into a chat card next to the Settings page.
{
  const source = fs.readFileSync(new URL('../app_front/features/settings/networkSettings.js', import.meta.url), 'utf8');
  assert.match(source, /export function mountNetworkSettingsEmbed\(/);
  // Page roots exclude embeds, so the page paint never takes over a chat card.
  assert.match(source, /\.network-settings-root:not\(\[data-network-embed\]\)/);
  const mounts = fs.readFileSync(new URL('../app_front/features/chat/widgets/settings/cr-settings-widget-section.js', import.meta.url), 'utf8');
  for (const section of Object.keys(SETTINGS_WIDGET_SECTIONS)) assert.ok(mounts.includes(`'${section}':`), `front mount for ${section}`);
  // The Watcher card scopes every request to the chat that shows it, never to the header workspace.
  const watcherEmbed = fs.readFileSync(new URL('../app_front/features/watcher/watcherChatEmbed.js', import.meta.url), 'utf8');
  assert.match(watcherEmbed, /export function mountWatcherSettingsEmbed\(/);
  assert.match(watcherEmbed, /chatId=\$\{encodeURIComponent\(chatId\)\}/);
  assert.doesNotMatch(watcherEmbed, /getWatcherWorkspaceFolder/);
}

console.log('chat-widget-settings: ok');
