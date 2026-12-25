/**
 * Stable OpenRouter / bridge tool names: mcp__<runtime>__<tool>
 */

import { createHash } from 'node:crypto';
import { BUILTIN_CRETILI_SERVER_ID, toMcpRuntimeName } from './mcp-config.js';

const PREFIX = 'mcp__';

/** Harness function-name cap (e.g. OpenAI/DeepSeek ^[a-zA-Z0-9_-]{1,64}$). */
export const MCP_BUILTIN_TOOL_NAME_LIMIT = 64;

/** Bridge stdio server key exposed to DeepSeek/Codex-style harness adapters. */
export const MCP_CRETILI_BRIDGE_RUNTIME = 'cretli_bridge';

/** Outer bridge prefix before the encoded builtin-cretli tool name. */
export const MCP_CRETILI_BRIDGE_PREFIX = `${PREFIX}${MCP_CRETILI_BRIDGE_RUNTIME}__`;

/**
 * Legacy catalog names renamed to fit the harness limit without hash collisions.
 * Keys are former tool ids; values are the canonical names in CRETILI_MCP_TOOL_DEFS.
 */
export const MCP_TOOL_LEGACY_NAMES = Object.freeze({
  delegation_workflow_update: 'workflow_update',
  delegation_workflow_show: 'workflow_show',
  workspace_watcher_update: 'watcher_update',
  workspace_watcher_show: 'watcher_show',
  workspace_memory_add: 'wmem_add',
  workspace_memory_list: 'wmem_list',
  workspace_memory_delete: 'wmem_delete',
  watcher_scout_findings: 'scout_findings',
  watcher_scout_profiles: 'scout_profiles',
  watcher_recover_todo: 'watcher_recover',
  // Bridge-encoded `watcher_stale_files` was 65 chars, one over the client tool-name cap.
  watcher_stale_files: 'watcher_stale',
  browser_debugger_state: 'browser_dbg_state',
  browser_debugger_stack: 'browser_dbg_stack',
  browser_debugger_scopes: 'browser_dbg_scopes',
  browser_debugger_script_source: 'browser_dbg_src',
  browser_debugger_pause: 'browser_dbg_pause',
  browser_debugger_resume: 'browser_dbg_resume',
  browser_debugger_set_breakpoint: 'browser_dbg_set_bp',
  browser_debugger_remove_breakpoint: 'browser_dbg_del_bp',
  browser_debugger_watch: 'browser_dbg_watch',
  delegation_confirm_stop: 'delegation_stop_ok',
  lesson_propose_check: 'lesson_check_idea',
  android_emulator_start: 'android_emu_start',
  android_emulator_stop: 'android_emu_stop',
});

/**
 * Builtin tools that stay callable in Plan / Ask / Scout even though they are
 * not `readOnly`. This is a by-name exception, not a read-only mark: each tool
 * only adds one record that cannot change any other state, so a read-only run
 * may still use it. Every other mutating tool stays blocked.
 * - `cretli_feedback` creates a report in the feedback root (create-only store).
 * - `decision_request` raises a decision card for the user.
 * - `voice_reply` appends a spoken-summary entry to the calling chat's own
 *   history. The list works by name, so it covers Scout chats too.
 * - `widget_show` creates a chat-scoped interactive widget record for the
 *   calling chat without mutating todos or workspace state.
 */
export const MCP_PLAN_MODE_OPEN_TOOLS = Object.freeze(['cretli_feedback', 'decision_request', 'voice_reply', 'widget_show']);

/**
 * Agent-facing app and port tools (lib/mcp/builtin/apps-tools.js). Each name
 * must fit the bridge segment budget checked by tests/mcp-tool-names.test.js.
 */
export const MCP_APPS_TOOL_NAMES = Object.freeze({
  appList: 'app_list',
  appStatus: 'app_status',
  appStart: 'app_start',
  appStop: 'app_stop',
  portStatus: 'port_status',
  portExpose: 'port_expose',
  portClose: 'port_close',
  netEnv: 'net_env',
});

/**
 * Android test-run tools (lib/mcp/builtin/android-test-tools.js). The bridge
 * prefix takes 46 characters, so each name stays at most 18 characters.
 */
export const MCP_ANDROID_TEST_TOOL_NAMES = Object.freeze({
  run: 'android_test_run',
  runs: 'android_test_runs',
  stop: 'android_test_stop',
  prepare: 'android_prepare',
  deploy: 'android_deploy',
  diagnose: 'android_diagnose',
  preview: 'android_preview',
  scenario: 'android_scenario',
  compare: 'android_compare',
});

/** Google Play tools (lib/mcp/builtin/play-tools.js); changes run only after a chat card approval. */
export const MCP_PLAY_TOOL_NAMES = Object.freeze({
  status: 'play_status',
  request: 'play_request',
  wait: 'play_wait',
  installStats: 'play_install_stats',
  listing: 'play_listing',
});

/**
 * adb timeout of `android_install` (lib/mcp/builtin/android-tools.js). Large
 * APKs over Wi-Fi adb (160+ MB) take minutes; the bridge HTTP budget for the
 * tool (lib/remote-api-client.js) is derived from this value so the stdio
 * client never gives up before adb does.
 */
export const ANDROID_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

/** Device registry and measurement tools (lib/mcp/builtin/device-tools.js). */
export const MCP_DEVICE_TOOL_NAMES = Object.freeze({
  deviceList: 'device_list',
  deviceStatus: 'device_status',
  deviceRun: 'device_run',
  deviceRuns: 'device_runs',
});

/** Spoken-summary tool (lib/mcp/builtin/voice-tools.js). */
export const MCP_VOICE_TOOL_NAMES = Object.freeze({
  voiceReply: 'voice_reply',
});

/** APK release publishing tools. */
export const MCP_APK_TOOL_NAMES = Object.freeze({ publish: 'apk_publish', list: 'apk_list', unpublish: 'apk_unpublish', rotateFeed: 'apk_feed_rotate' });

/** @type {Readonly<Record<string, string>>} */
export const MCP_TOOL_NEW_TO_LEGACY = Object.freeze(
  Object.fromEntries(
    Object.entries(MCP_TOOL_LEGACY_NAMES).map(([legacy, canonical]) => [canonical, legacy]),
  ),
);

/**
 * @param {string} serverId
 * @param {string} toolName
 * @returns {string}
 */
export function encodeMcpToolName(serverId, toolName) {
  const runtime = toMcpRuntimeName(serverId);
  const tool = String(toolName || '').trim() || 'tool';
  return `${PREFIX}${runtime}__${tool}`;
}

/**
 * Full name as bridge harnesses list it: mcp__cretli_bridge__mcp__cretli_builtincretl__<tool>.
 *
 * @param {string} toolName Canonical builtin tool id.
 * @returns {string}
 */
export function mcpBuiltinToolBridgeEncodedName(toolName) {
  return `${MCP_CRETILI_BRIDGE_PREFIX}${encodeMcpToolName(BUILTIN_CRETILI_SERVER_ID, toolName)}`;
}

/**
 * @param {string} toolName Canonical builtin tool id.
 * @returns {number}
 */
export function mcpBuiltinToolEncodedLength(toolName) {
  return mcpBuiltinToolBridgeEncodedName(toolName).length;
}

/**
 * Simulates harness-side truncation when the encoded name exceeds the limit:
 * keep the prefix through the last `__`, shorten the final segment to head5_hash12.
 *
 * @param {string} encodedName
 * @returns {string}
 */
export function simulateHarnessTruncatedEncodedName(encodedName) {
  const full = String(encodedName || '');
  if (full.length <= MCP_BUILTIN_TOOL_NAME_LIMIT) return full;
  const lastSep = full.lastIndexOf('__');
  if (lastSep < 0) {
    const hash = createHash('sha256').update(full).digest('hex').slice(0, 12);
    return `${full.slice(0, 5)}_${hash}`;
  }
  const prefix = full.slice(0, lastSep + 2);
  const toolPart = full.slice(lastSep + 2);
  const hash = createHash('sha256').update(toolPart).digest('hex').slice(0, 12);
  return `${prefix}${toolPart.slice(0, 5)}_${hash}`;
}

/**
 * @param {unknown} encoded
 * @returns {{ runtimeName: string, toolName: string } | null}
 */
export function decodeMcpToolName(encoded) {
  const name = String(encoded || '').trim();
  if (!name.startsWith(PREFIX)) return null;
  const rest = name.slice(PREFIX.length);
  const sep = rest.indexOf('__');
  if (sep <= 0) return null;
  return {
    runtimeName: rest.slice(0, sep),
    toolName: rest.slice(sep + 2),
  };
}

/**
 * Strip MCP prefixes to a basename and map legacy ids to the current catalog name.
 * Hashed harness aliases and unknown names are returned unchanged (no fuzzy match).
 *
 * @param {unknown} name
 * @returns {string}
 */
export function resolveMcpBuiltinToolName(name) {
  const raw = String(name || '').trim();
  if (!raw) return raw;
  let basename = raw;
  if (basename.includes('__')) {
    basename = basename.split('__').pop() || basename;
  }
  const slash = basename.lastIndexOf('/');
  const dot = basename.lastIndexOf('.');
  const sep = Math.max(slash, dot);
  if (sep >= 0) basename = basename.slice(sep + 1);
  if (Object.prototype.hasOwnProperty.call(MCP_TOOL_LEGACY_NAMES, basename)) {
    return MCP_TOOL_LEGACY_NAMES[basename];
  }
  return basename;
}

/**
 * Runtime marker of the builtin Cretli server inside an encoded name, e.g.
 * `mcp__cretli_builtincretl__`. Derived, never a literal, so a rename of the
 * builtin server id cannot silently widen a gate.
 */
const BUILTIN_CRETILI_RUNTIME_MARKER = `${PREFIX}${toMcpRuntimeName(BUILTIN_CRETILI_SERVER_ID)}__`;

/**
 * Builtin Cretli server kind, mirroring `MCP_KINDS` in `mcp-config.js` without
 * importing it: the two string literals must stay equal, and any drift is
 * caught by `mcp-config.test.js`.
 */
export const MCP_BUILTIN_SERVER_KIND = 'builtin-cretli';

/**
 * Real MCP server identity supplied by the call context. `kind` is
 * authoritative; `id` is only a fallback when a caller has no normalized kind.
 * Gates accept an identity in addition to (and ahead of) the legacy name text,
 * so an external server whose runtime name happens to carry a Cretli token can
 * never be mistaken for the builtin catalog.
 *
 * @typedef {{ kind?: string, id?: string } | string | null | undefined} McpServerIdentity
 */

/**
 * True when the caller supplied a usable identity, i.e. ownership can be
 * decided from the call context instead of from parsed name text.
 *
 * @param {unknown} identity
 * @returns {boolean}
 */
export function hasMcpServerIdentity(identity) {
  if (identity == null) return false;
  if (typeof identity === 'string') return identity.trim().length > 0;
  if (typeof identity !== 'object') return false;
  const row = /** @type {Record<string, unknown>} */ (identity);
  return String(row.kind || '').trim().length > 0 || String(row.id || '').trim().length > 0;
}

/**
 * Whether a concrete server identity is the builtin Cretli catalog.
 *
 * @param {unknown} identity
 * @returns {boolean}
 */
export function isCretliBuiltinServerIdentity(identity) {
  if (identity == null) return false;
  if (typeof identity === 'string') {
    return identity.trim().toLowerCase() === MCP_BUILTIN_SERVER_KIND;
  }
  if (typeof identity !== 'object') return false;
  const row = /** @type {Record<string, unknown>} */ (identity);
  const kind = String(row.kind || '').trim().toLowerCase();
  const id = String(row.id || '').trim();
  if (kind === MCP_BUILTIN_SERVER_KIND) {
    return id === BUILTIN_CRETILI_SERVER_ID;
  }
  if (kind) return false;
  return id === BUILTIN_CRETILI_SERVER_ID;
}

/**
 * Harnesses do not only shorten the tool segment: some rewrite the middle of a
 * long name too (observed live as `mcp__cretli_bridge__mcp__cre___tincretl__…`),
 * so an exact runtime comparison would deny a legitimate builtin call. Identity
 * is therefore "this chain carries a Cretli runtime token", which still rejects
 * a foreign server (`mcp__github__todo_list`, `mcp.acme.todo_list`). Callers must
 * additionally match the resolved basename against the catalog, so an unknown
 * name is never treated as builtin.
 *
 * @param {string[]} runtimeSegments segments before the tool name
 * @returns {boolean}
 */
function isCretliRuntimeChain(runtimeSegments) {
  let sawCretli = false;
  for (const segment of runtimeSegments) {
    const normalized = segment.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!normalized || normalized === 'mcp') continue;
    // `toMcpRuntimeName` of an external server id is `cretli_<12 hex>`; the
    // builtin id never takes that shape, so a bridge-wrapped external server is
    // foreign even though it carries a Cretli token.
    if (/^cretli[0-9a-f]{12}$/.test(normalized)) return false;
    if (normalized.includes('cretli')) sawCretli = true;
  }
  return sawCretli;
}

/**
 * True only for names the builtin Cretli catalog can own: a bare tool name (no
 * MCP wrapper — some harnesses present builtins bare) or a chain whose runtime
 * segments carry a Cretli token and none resolves to an external server id.
 *
 * When the caller knows the real server (`identity`), that identity is
 * authoritative and the name text is not parsed at all: a builtin server owns
 * every name it presents (including harness-mangled ones), and any other server
 * owns none — even when its runtime slug carries a `cretli` token.
 *
 * @param {unknown} name
 * @param {McpServerIdentity} [identity]
 * @returns {boolean}
 */
export function isCretliBuiltinToolName(name, identity) {
  const raw = String(name || '').trim();
  if (!raw) return false;
  if (hasMcpServerIdentity(identity)) return isCretliBuiltinServerIdentity(identity);
  if (raw.includes(BUILTIN_CRETILI_RUNTIME_MARKER)) return true;
  if (!raw.startsWith(PREFIX)) {
    // `mcp.<server>.<tool>` and `mcp/<server>/<tool>` are foreign unless they
    // carry the builtin marker above; a plain bare name is catalog-owned.
    return !raw.includes('.') && !raw.includes('/');
  }
  const segments = raw.slice(PREFIX.length).split(/__/).filter(Boolean);
  if (segments.length < 2) return false;
  return isCretliRuntimeChain(segments.slice(0, -1));
}

/**
 * `resolveMcpBuiltinToolName` guarded by ownership: names that belong to another
 * MCP server resolve to nothing, so a gate cannot mistake their basename for a
 * builtin read tool and let it through.
 *
 * @param {unknown} name
 * @param {McpServerIdentity} [identity]
 * @returns {string | null}
 */
export function resolveCretliBuiltinToolName(name, identity) {
  if (!isCretliBuiltinToolName(name, identity)) return null;
  return resolveMcpBuiltinToolName(name);
}

/**
 * @param {string} canonicalName
 * @param {string} legacyName
 * @returns {string}
 */
export function mcpBuiltinToolDescriptionCanonicalPrefix(canonicalName, legacyName) {
  return `Canonical name: ${canonicalName} (formerly ${legacyName}). `;
}

/**
 * @param {Record<string, any>[]} servers
 * @param {string} runtimeName
 * @returns {Record<string, any> | null}
 */
export function findServerByRuntimeName(servers, runtimeName) {
  const wanted = String(runtimeName || '').trim();
  if (!wanted) return null;
  return servers.find((server) => toMcpRuntimeName(server.id) === wanted) || null;
}
