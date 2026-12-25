import { androidComparisonTarget } from '../../android/comparison-target.js';
import { compareAndroidRuns, compareInputSchema } from '../../android/compare.js';
/**
 * Android test-run MCP tools: start (consent-gated), inspect and stop runs of
 * the calling chat's workspace. An agent can never grant consent: without a
 * grant `android_test_run` raises a chat card and waits up to 25 s.
 */

import { getAndroidFleet } from '../../android/fleet.js';
import { msgLang } from '../../messages.js';
import { MCP_ANDROID_TEST_TOOL_NAMES as N } from '../mcp-tool-names.js';
import { getAndroidTestRunner } from '../../android/test-runner.js';
import { createAndroidPreviewService, PREVIEW_MODES, MAX_SCREEN_TIMEOUT_MS } from '../../android/preview.js';
import { saveAndroidScreenshot } from './android-tools.js';
import { mcpToolResult } from './result.js';
import { createProjectModuleService } from '../../projects/module-service.js';
import { snapshotModuleOperationTarget } from '../../projects/module-operation-target.js';
import { apkGuidance } from '../../android/apk-preflight.js';
import { guiUseEnabled } from '../../gui-use/config.js';

export const CONSENT_WAIT_MS = 25_000;

const workspaceOf = (session) => String(session?.workspaceFolder || '').trim() || undefined;
const chatOf = (session) => String(session?.chatId || '').trim();
const moduleContextForSession = async (session, moduleService = null, getChat = null) => {
  const chatId = chatOf(session);
  const chat = chatId
    ? await (getChat ? getChat(chatId) : import('../../persist/chats-persist.js').then((m) => m.getChatByIdAsync(chatId)))
    : null;
  if (!chat) throw Object.assign(new Error('chat-not-found'), { code: 'chat-not-found' });
  const context = (moduleService || createProjectModuleService()).resolveForChat({ chat: chat || undefined });
  return { ...context, scopeChat: chat };
};
/** Adds the next step for APK, consent and lease errors of the managed (GUI Use) flow. */
const guide = (value, env) => {
  const guidance = guiUseEnabled(env) ? apkGuidance(value?.error) : null;
  return guidance ? { ...value, ...guidance } : value;
};
const failure = (err, env = process.env) => {
  const code = /** @type {any} */ (err)?.code || 'android-test-failed';
  const detail = /** @type {any} */ (err)?.detail;
  const value = guide({ ok: false, error: code, ...(detail ? { detail } : {}), ...(err?.stage ? { stage: err.stage } : {}), ...(err?.checks ? { checks: err.checks } : {}), ...(/** @type {any} */ (err)?.suites ? { suites: /** @type {any} */ (err).suites } : {}) }, env);
  const text = detail ? `${code}: ${detail}` : code;
  return mcpToolResult(value.hint ? `${text} ${value.hint}` : text, value, true);
};

/** Compact device line for the agent; artifact names become absolute paths it can open. */
function deviceView(runner, run, d) {
  const dir = runner.artifactsDir(run.id, d.key);
  const abs = (name) => (name ? `${dir}/${name}` : null);
  return {
    key: d.key, deviceId: d.deviceId, serial: d.serial, name: d.name, status: d.status, reason: d.reason || null,
    sdk: d.sdk ?? null, versionName: d.versionName ?? null, versionCode: d.versionCode ?? null,
    tests: d.tests ? { summary: d.tests.summary, failed: (d.tests.testcases || []).filter((t) => t.status !== 'passed').slice(0, 50) } : null,
    flow: d.flow || null, steps: d.steps, notes: d.notes,
    crashes: (d.crashes || []).map((c) => ({ kind: c.kind, excerpt: String(c.excerpt).slice(0, 2000) })),
    anrs: (d.anrs || []).map((a) => ({ excerpt: String(a.excerpt).slice(0, 2000) })),
    logcatTail: d.logcatTail || '',
    screenshots: (d.artifacts?.screenshots || []).map(abs),
    artifacts: { result: abs(d.artifacts?.result), logcat: abs(d.artifacts?.logcat), logcatPackage: abs(d.artifacts?.logcatPackage), instrumentation: abs(d.artifacts?.instrumentation), video: abs(d.artifacts?.video) },
  };
}

const runSummary = (run) => ({ runId: run.id, suite: run.suite, status: run.status, error: run.error || null, createdAt: run.createdAt, finishedAt: run.finishedAt, summary: run.summary || {}, warnings: run.warnings || [], operationTarget: run.operationTarget || null });

/**
 * @param {{ runner?: ReturnType<typeof getAndroidTestRunner>, waitMs?: number }} [options]
 */
let sharedPreview = null;
const defaultPreview = () => (sharedPreview ||= createAndroidPreviewService({ saveScreenshot: saveAndroidScreenshot }));

const screenSchema = { type: 'object', properties: { text: { type: 'string', maxLength: 200 }, id: { type: 'string', maxLength: 200 }, focus: { type: 'string', maxLength: 200 }, timeoutMs: { type: 'integer', minimum: 1, maximum: MAX_SCREEN_TIMEOUT_MS } }, additionalProperties: false, description: 'Selector of the screen to wait for (exactly one of text, id, focus); default is the app window in focus. Timeout 15 s by default.' };
const previewProps = {
  profile: { type: 'string', maxLength: 64 },
  package: { type: 'string', maxLength: 255 },
  devices: { type: 'array', items: { type: 'string', maxLength: 128 }, minItems: 1, maxItems: 1, description: 'One device id/serial of the test pool; omit to use the shared emulator pool (reuses a running emulator, starts one only when needed).' },
  mode: { type: 'string', enum: [...PREVIEW_MODES], description: 'continue keeps app data (default); clean clears app data first; demo = clean + demo status bar + optional fictional seed flow. clean/demo only on an isolated clean emulator profile or after a human consent card.' },
  screen: screenSchema,
  avd: { type: 'string', maxLength: 64 },
  cleanProfile: { type: 'boolean', description: 'Ask the pool for an isolated clean emulator profile (needed for clean/demo without a consent card).' },
  expectSha256: { type: 'string', maxLength: 64, description: 'Fail with build-mismatch unless the verified APK has this SHA-256.' },
  expectVersionCode: { type: 'string', maxLength: 12 },
  timeoutMs: { type: 'integer', minimum: 100, maximum: 60 * 60 * 1000 },
};
const previewFailure = (result, env) => { const value = guide(result, env); return mcpToolResult(JSON.stringify(value), value, true); };

export function createAndroidTestMcpTools({ runner = null, waitMs = CONSENT_WAIT_MS, preview = null, moduleService = null, getChat = null, fleet = null, env = process.env } = {}) {
  const svc = () => runner || getAndroidTestRunner();
  const previewSvc = () => preview || defaultPreview();
  const previewTool = (kind) => ({
    name: kind === 'scenario' ? N.scenario : N.preview, readOnly: false,
    description: kind === 'scenario'
      ? 'Cretli Android scenario: run a named flow suite of .cretli/android-test.json on a pooled device (reuses the running emulator and an identical installed APK), wait for the final screen by selector and return the screenshot path, device, app version, per-stage timings and per-step results. A failure names the stage. The lease is always released and device settings restored. Never builds.'
      : 'Cretli Android preview: verify the built APK (package, SHA-256, version), get a device from the shared pool, install only when the device APK differs (proven by an on-device hash), launch, wait for the screen selector and return the screenshot path, device, app version and per-stage timings. A second request for the same build and screen starts no emulator and installs nothing. Never builds; the lease is released and settings restored afterwards.',
    inputSchema: {
      type: 'object',
      properties: kind === 'scenario' ? { ...previewProps, scenario: { type: 'string', maxLength: 64, description: 'Name of a flow suite in .cretli/android-test.json.' } } : { ...previewProps, seed: { type: 'string', maxLength: 64, description: 'demo mode only: flow suite that seeds fictional data.' } },
      required: kind === 'scenario' ? ['scenario'] : [],
      additionalProperties: false,
    },
    async handler(args, /** @type {{ session?: Record<string, any>, signal?: AbortSignal }} */ { session, signal } = {}) {
      // Consent is the human's: an agent-supplied grant or data-loss flag is refused outright.
      if (['consent', 'consentHash', 'installConsentHash', 'confirmDataLoss', 'dataLoss'].some((key) => args && Object.hasOwn(args, key))) return failure({ code: 'consent-not-allowed' });
      const workspace = workspaceOf(session), chatId = chatOf(session);
      if (!workspace) return failure({ code: 'workspace-required' });
      if (!chatId) return failure({ code: 'chat-required' });
      try {
        const context = await moduleContextForSession(session, moduleService, getChat);
        if (!context.module && context.source !== 'none') return failure({ code: context.source === 'ambiguous' ? 'module-selection-required' : 'module-target-unavailable' });
        let devices = args.devices;
        if (devices === undefined) {
          const rows = await (fleet || getAndroidFleet()).list({ workspace });
          const candidates = rows.filter(row => row.connected && (row.kind === 'emulator' || row.device?.testPool === true));
          if (candidates.length > 1) return failure({ code: 'device-selection-required' });
          if (candidates.length === 1) devices = [candidates[0].serial];
        }
        const target = context.module ? snapshotModuleOperationTarget(context, devices?.[0] || '', devices || []) : null;
        if (target && target.ok === false) return failure({ code: target.error });
        const result = await previewSvc()[kind]({ ...args, devices, workspace, chatId, signal, operationTarget: target });
        return result.ok ? mcpToolResult(JSON.stringify(result), result) : previewFailure(result, env);
      } catch (err) { return failure(err, env); }
    },
  });
  const projectTools = ['prepare', 'deploy', 'diagnose'].map((action) => ({
    name: N[action], readOnly: action === 'prepare' || action === 'diagnose',
    description: action === 'prepare' ? 'Check Android project configuration and host prerequisites (JDK, SDK, ADB, KVM, AVD and disk space).' : action === 'deploy' ? 'Build once when the verified project/profile inputs changed, then consent-gate APK installation and launch on selected test devices. Never uninstalls or clears app data.' : 'Check Android host prerequisites and return bounded, filtered device logcat diagnostics.',
    inputSchema: { type: 'object', properties: { profile: { type: 'string', maxLength: 64 }, devices: { type: 'array', items: { type: 'string', maxLength: 128 }, minItems: 1, maxItems: 32 }, package: { type: 'string', maxLength: 255 } }, additionalProperties: false },
    async handler(args, /** @type {{ session?: Record<string, any>, signal?: AbortSignal }} */ { session, signal } = {}) {
      const workspace = workspaceOf(session), chatId = chatOf(session);
      if (!workspace) return failure({ code: 'workspace-required' });
      if (['consent', 'consentHash', 'installConsentHash'].some(key => args && Object.hasOwn(args, key))) return failure({ code: 'consent-not-allowed' });
      if (action === 'deploy' && !chatId) return failure({ code: 'chat-required' });
      try {
        // Managed prepare validates the APK of the chat's module, the same folder deploy would use.
        const context = action === 'deploy' || (action === 'prepare' && chatId && guiUseEnabled(env)) ? await moduleContextForSession(session, moduleService, getChat) : null;
        if (context && !context.module && context.source !== 'none') return failure({ code: context.source === 'ambiguous' ? 'module-selection-required' : 'module-target-unavailable' });
        const target = context?.module ? snapshotModuleOperationTarget(context, Array.isArray(args.devices) && args.devices.length === 1 ? args.devices[0] : '', args.devices || []) : null;
        if (target && target.ok === false) return failure({ code: target.error });
        let result = await svc()[action]({ ...args, workspace, chatId, signal, source: 'mcp', ...(target ? { operationTarget: target } : {}) });
        if (result.status === 'consent-pending') {
          let timer;
          const outcome = await Promise.race([result.resume || result.consentOutcome, new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); })]);
          clearTimeout(timer);
          if (outcome && typeof outcome === 'object') result = outcome;
          else {
            const value = guide({ ok: false, error: outcome === 'deny' ? 'consent-denied' : 'consent-pending', consentId: result.consentId }, env);
            return mcpToolResult(msgLang('pl', 'androidTest.consentPending'), value);
          }
        }
        if (result.devices?.some(device => device.status === 'failed' || device.status === 'rejected' || device.status === 'consent-required')) result = { ...result, ok: false };
        if (result.ok === false) return previewFailure(result, env);
        return mcpToolResult(JSON.stringify(result), result);
      } catch (err) { return failure(err, env); }
    },
  }));
  return [
    ...projectTools,
    {
      name: N.compare, readOnly: false,
      description: 'Compare retained Android test screenshots in this workspace. Requires matching observed configuration and module target. Optional bounded pixel masks hide variable areas. Returns before/after/diff artifacts and changed/equal/skipped reasons for human review; never approves or replaces a baseline and never touches a device.',
      inputSchema: compareInputSchema,
      async handler(args, /** @type {{ session?: Record<string, any> }} */ { session } = {}) {
        try {
          const workspace = workspaceOf(session);
          const context = await moduleContextForSession(session, moduleService, getChat);
          const requestTarget = androidComparisonTarget(context, context.scopeChat, workspace, {
            workspaceId: session?.workspaceId,
            workspaceFile: session?.workspaceFile,
            allowUnboundChat: true,
          });
          const result = await compareAndroidRuns(svc(), { beforeId: args.beforeId, afterId: args.afterId, masks: args.masks, workspace, requestTarget });
          return mcpToolResult(JSON.stringify(result), result);
        } catch (error) { return failure(error); }
      },
    },
    previewTool('preview'),
    previewTool('scenario'),
    {
      name: N.run, readOnly: false,
      description: 'Cretli Android test runs: build this project\'s Android project once (.cretli/android-test.json) and run a named suite in parallel on test-pool devices or the given device ids/serials. The build needs human consent per config hash: without it a chat card appears and the result is consent-pending (the run starts by itself once approved). Returns runId; follow it with android_test_runs.',
      inputSchema: {
        type: 'object',
        properties: {
          suite: { type: 'string', maxLength: 64 },
          profile: { type: 'string', maxLength: 64 },
          devices: { type: 'array', items: { type: 'string', maxLength: 128 }, minItems: 1, maxItems: 32, description: 'Device registry ids or adb serials; use ["pool"] explicitly for every test-pool device and emulator; omission requires an unambiguous device.' },
          shard: { type: 'boolean' },
        },
        required: ['suite'],
        additionalProperties: false,
      },
      async handler(args, /** @type {{ session?: Record<string, any> }} */ { session } = {}) {
        // Consent is the human's: an agent-supplied grant is refused outright.
        if (args && Object.hasOwn(args, 'consent')) return failure({ code: 'consent-not-allowed' });
        const workspace = workspaceOf(session), chatId = chatOf(session);
        if (!workspace) return failure({ code: 'workspace-required' });
        if (!chatId) return failure({ code: 'chat-required' });
        const devices = args?.devices === 'pool' || (Array.isArray(args?.devices) && args.devices.length === 1 && args.devices[0] === 'pool') ? 'pool' : args?.devices;
        let started;
        try {
          const context = await moduleContextForSession(session, moduleService, getChat);
          if (!context.module && context.source !== 'none') return failure({ code: context.source === 'ambiguous' ? 'module-selection-required' : 'module-target-unavailable' });
          const ids = devices === 'pool' ? ['pool'] : (Array.isArray(devices) ? devices : []);
          const target = context.module ? snapshotModuleOperationTarget(context, ids.length === 1 ? ids[0] : '', ids) : null;
          if (target && target.ok === false) return failure({ code: target.error });
          let comparisonTarget;
          try {
            comparisonTarget = androidComparisonTarget(context, context.scopeChat, workspace, {
              workspaceId: session?.workspaceId,
              workspaceFile: session?.workspaceFile,
              allowUnboundChat: true,
            });
          } catch (err) {
            if (context.module || err?.code !== 'comparison-scope-unavailable') throw err;
          }
          started = await svc().start({ workspace, chatId, suite: args?.suite, profile: args?.profile, devices, shard: args?.shard, source: 'mcp', operationTarget: target || undefined, comparisonTarget });
        }
        catch (err) { return failure(err); }
        if (!started.ok) return failure({ code: started.error });
        if (!started.consentPending) {
          started.done?.catch(() => {});
          return mcpToolResult(`Test run ${started.run.id} started for ${started.run.operationTarget?.moduleId || 'the selected workspace target'}.`, { ok: true, runId: started.run.id, status: started.run.status, operationTarget: started.run.operationTarget || null });
        }
        let timer;
        const outcome = await Promise.race([started.consentOutcome, new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); })]);
        clearTimeout(timer);
        const run = svc().get(started.run.id, workspace) || started.run;
        if (outcome === 'once') return mcpToolResult(`Consent granted; test run ${run.id} started.`, { ok: true, runId: run.id, status: run.status });
        if (outcome === 'deny' || outcome === 'timeout') return mcpToolResult(`Test run ${run.id}: ${run.status}.`, { ok: false, error: run.status, runId: run.id }, true);
        return mcpToolResult(`Consent pending for ${run.operationTarget?.moduleId || 'the selected workspace target'}: the human must answer the chat card. The run starts by itself once approved; follow it with android_test_runs.`, { ok: false, error: 'consent-pending', runId: run.id, consentId: started.consentId, operationTarget: run.operationTarget || null });
      },
    },
    {
      name: N.runs, readOnly: true,
      description: 'Cretli Android test runs: list this project\'s test runs, or with runId the details: per-device status and reason, test results, flow steps, crashes/ANRs, logcat excerpt, screenshot and artifact file paths, warnings.',
      inputSchema: { type: 'object', properties: { runId: { type: 'string', maxLength: 64 } }, additionalProperties: false },
      async handler(args, /** @type {{ session?: Record<string, any> }} */ { session } = {}) {
        const workspace = workspaceOf(session);
        if (args?.runId) {
          const run = svc().get(String(args.runId), workspace);
          if (!run) return failure({ code: 'test-run-not-found' });
          const value = { ...guide(runSummary(run), env), configHash: run.configHash, comparisons: run.comparisons || [], apk: run.apk, build: run.build ? { failedCommand: run.build.failedCommand || null, outputTail: String(run.build.output || '').slice(-4000) } : null, devices: run.devices.map((d) => deviceView(svc(), run, d)) };
          return mcpToolResult(JSON.stringify(value), value);
        }
        const runs = svc().list(workspace).slice(0, 50).map(runSummary);
        return mcpToolResult(JSON.stringify({ runs }), { runs });
      },
    },
    {
      name: N.stop, readOnly: false,
      description: 'Cretli Android test runs: cancel a run of this project. Running device commands are stopped; device settings are restored and leases released.',
      inputSchema: { type: 'object', properties: { runId: { type: 'string', maxLength: 64 } }, required: ['runId'], additionalProperties: false },
      async handler(args, /** @type {{ session?: Record<string, any> }} */ { session } = {}) {
        try {
          const result = svc().stop(String(args?.runId || ''), workspaceOf(session));
          return mcpToolResult(`Test run ${result.run.id}: ${result.alreadyFinished ? result.run.status : 'cancelling'}.`, { ok: true, runId: result.run.id, status: result.run.status, alreadyFinished: Boolean(result.alreadyFinished) });
        } catch (err) { return failure(err); }
      },
    },
  ];
}

export const ANDROID_TEST_MCP_TOOLS = Object.freeze(createAndroidTestMcpTools());
