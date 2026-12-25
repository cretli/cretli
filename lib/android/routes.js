import { androidComparisonTarget } from './comparison-target.js';
import { compareAndroidRuns } from './compare.js';
import { requireAuth, verifyCsrfToken, getSessionIdFromRequest, isBrowserOwnerSessionActive } from '../auth.js';
import { getRequestClientIp } from '../http-request.js';
import { loadSettings } from '../persist/settings.js';
import { workspaceScopeMiddleware } from '../workspace-scope.js';
import { createAndroidService, androidError, EMULATOR_SERIAL } from './adb.js';
import { getDeviceLeaseManager } from './device-lease.js';
import { createAndroidLiveService } from './live.js';
import { getAndroidEmulatorService } from './emulator.js';
import { getAndroidEmulatorPool } from './pool.js';
import { getAndroidGradleQueue } from './gradle-queue.js';
import { getAndroidDiagnostics } from './diagnostics.js';
import { getAndroidFleet } from './fleet.js';
import { readHelperApk } from './helper-apk.js';
import { getHelperKey } from './helper-key.js';
import { getAndroidPairingService } from './pairing.js';
import { getDevicesService } from '../devices/service.js';
import { getAndroidTestRunner } from './test-runner.js';
import { getAndroidTestConsent } from './test-consent.js';
import { getAndroidDeviceAccessConsent } from './device-access-consent.js';
import { getAndroidAvdAssignConsent } from './avd-assign-consent.js';
import { deviceProjects, deviceVisible, projectsPatch, sameProjects } from '../devices/scope.js';
import { getAndroidDeviceAdoptConsent } from './device-adopt-consent.js';
import { getAndroidDeviceRemoveConsent } from './device-remove-consent.js';
import { loadTestConfig } from './test-config.js';
import { createProjectModuleService } from '../projects/module-service.js';
import { snapshotModuleOperationTarget } from '../projects/module-operation-target.js';
import { getChatByIdAsync } from '../persist/chats-persist.js';
import { isChatInWorkspace } from '../mcp/builtin/tool-context.js';

const FLEET_FIELDS = ['formFactor', 'testPool', 'personal', 'usedByMe', 'keepAwake', 'autoTcpip', 'projects', 'expectedProjects'];

/** Session-only host ADB access, scoped like Tasks; no screenshots are persisted. */
export function registerAndroidRoutes(app, { service = createAndroidService(), emulatorService = null, pool = null, readSettings = loadSettings, liveService = createAndroidLiveService(), fleet = null, pairing = null, devices = null, testRunner = null, testConsent = null, accessConsent = null, removeConsent = null, adoptConsent = null, avdConsent = null, loadConfig = loadTestConfig, getChat = getChatByIdAsync, moduleService = null, scopeDeps = undefined, helperKey = null, helperApk = readHelperApk } = {}) {
  const emulatorSvc = () => emulatorService || getAndroidEmulatorService();
  const poolSvc = () => pool || getAndroidEmulatorPool();
  if (!emulatorService) poolSvc();
  const fleetSvc = () => fleet || getAndroidFleet();
  const pairingSvc = () => pairing || getAndroidPairingService();
  const runnerSvc = () => testRunner || getAndroidTestRunner();
  const consentSvc = () => testConsent || getAndroidTestConsent();
  const accessConsentSvc = () => accessConsent || getAndroidDeviceAccessConsent();
  const removeConsentSvc = () => removeConsent || getAndroidDeviceRemoveConsent();
  const adoptConsentSvc = () => adoptConsent || getAndroidDeviceAdoptConsent();
  const avdConsentSvc = () => avdConsent || getAndroidAvdAssignConsent();
  // Attached at boot: the chat card of a prompt raised before a restart needs its registry.
  avdConsentSvc();
  const devicesSvc = () => devices || getDevicesService();
  const projectModules = () => moduleService || createProjectModuleService();
  const access = [requireAuth, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'forbidden' });
    if (req.method !== 'GET' && !verifyCsrfToken(req)) return res.status(403).json({ ok: false, error: 'csrf-required' });
    next();
  }, workspaceScopeMiddleware({ loadSettings: readSettings, deps: scopeDeps || { getChat } })];
  const handle = (fn) => async (req, res) => {
    try { await fn(req, res); }
    catch (err) { res.status(err.status || 502).json({ ok: false, error: err.code || 'android-failed' }); }
  };
  const liveAccess = [...access, (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!isBrowserOwnerSessionActive(getSessionIdFromRequest(req))) return res.status(403).json({ ok: false, error: 'forbidden' });
    next();
  }];
  const scopeOf = (req) => String(req.requestScope?.folder || '').trim() || undefined;
  const resolveRunChat = async (req, res) => {
    const chatId = String(req.body?.chatId || '').trim();
    if (!chatId) { res.status(400).json({ ok: false, error: 'chat-required' }); return null; }
    const chat = await getChat(chatId);
    if (!chat) { res.status(404).json({ ok: false, error: 'chat-not-found' }); return null; }
    const sameId = Boolean(req.requestScope?.workspaceId && String(chat.workspaceId || '').trim() === req.requestScope.workspaceId);
    if (!sameId && !isChatInWorkspace(chat, scopeOf(req) || '', String(req.requestScope?.workspaceFile || ''))) {
      res.status(403).json({ ok: false, error: 'chat-out-of-scope' }); return null;
    }
    return chat;
  };
  const live = (name, fn) => app.post(`/api/devices/android/live/${name}`, ...liveAccess, handle((req, res) => fn(req, res, getSessionIdFromRequest(req))));
  live('start', async (req, res, owner) => res.json({ ok: true, ...await liveService.start(owner, req.body?.serial, req.body?.quality, req.body?.mode ?? 'control', { workspace: scopeOf(req) }) }));
  live('frame', async (req, res, owner) => {
    const frame = await liveService.frame(owner, req.body?.id, { workspace: scopeOf(req) });
    res.setHeader('X-Android-Width', String(frame.width));
    res.setHeader('X-Android-Height', String(frame.height));
    res.setHeader('X-Android-Orientation', frame.orientation);
    if (!frame.jpeg) return res.status(204).end();
    res.type('jpeg').send(frame.jpeg);
  });
  live('control', async (req, res, owner) => { await liveService.control(owner, req.body?.id, req.body?.enabled, { workspace: scopeOf(req) }); res.json({ ok: true }); });
  live('input', async (req, res, owner) => { await liveService.input(owner, req.body?.id, req.body?.event, { workspace: scopeOf(req) }); res.json({ ok: true }); });
  live('events', async (req, res, owner) => {
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const events = await liveService.events(owner, req.body?.id, req.body?.after, { workspace: scopeOf(req), signal: gone.signal });
    if (!gone.signal.aborted) res.json({ ok: true, events });
  });
  live('stop', (req, res, owner) => { liveService.stop(owner, req.body?.id, { workspace: scopeOf(req) }); res.json({ ok: true }); });
  app.get('/api/devices/android/emulator/status', ...access, handle(async (req, res) => {
    const workspace = scopeOf(req);
    const data = await emulatorSvc().status({ workspace });
    const queue = poolSvc().getQueueStatus?.({ workspace });
    const poolCfg = poolSvc().poolConfig?.() || {};
    const leaseMgr = getDeviceLeaseManager();
    const adbStats = {
      ...(leaseMgr.stats?.() || { active: 0, queued: 0, running: [] }),
      ...(leaseMgr.limits?.() || { maxTotal: 8, maxQueue: 64 }),
    };
    const gradleStats = getAndroidGradleQueue().stats?.() || { active: 0, queued: 0, maxConcurrency: 1, maxQueue: 8 };
    const avdStats = {
      active: data.occupied || 0,
      starting: data.starting || 0,
      queued: queue?.queueLength || 0,
      maxConcurrency: data.maxEmulators || poolCfg.maxEmulators || 2,
      maxQueue: poolCfg.maxAvdQueue || 16,
    };
    const allowedSerials = new Set((data.running || []).map(row => row.serial));
    const processes = (emulatorSvc().sampleManagedProcesses?.({ workspace }) || []).filter(row => allowedSerials.has(row.serial));
    const diagnostics = getAndroidDiagnostics().snapshot({
      memoryPressurePercent: poolCfg.memoryPressurePercent ?? 85,
      queues: { avd: avdStats, gradle: gradleStats, adb: adbStats },
      processes,
    });
    res.json({
      ok: true,
      ...data,
      running: (data.running || []).map(device => ({ ...device, lease: getDeviceLeaseManager().get(device.serial) })),
      idleShutdownMs: poolCfg.idleShutdownMs,
      poolSettings: poolCfg,
      diagnostics,
      ...(queue ? { queue: { ...queue, queueLength: queue.queued.length } } : {}),
    });
  }));
  app.post('/api/devices/android/emulator/start', ...access, handle(async (req, res) => res.status(202).json({
    ok: true,
    ...await emulatorSvc().start(req.body?.avd, {
      project: scopeOf(req),
      moduleId: req.body?.moduleId || null,
      poolManaged: true,
      cleanProfile: req.body?.cleanProfile === true,
    }),
  })));
  // Owner-only unblock of an AVD without a project assignment. `liveAccess` keeps widgets, MCP,
  // agent and browser-preview sessions out; an agent can only ask through the chat card below.
  app.post('/api/devices/android/emulator/approve', ...liveAccess, handle(async (req, res) => res.json({
    ok: true,
    ...await emulatorSvc().approveAvd(req.body?.avd, { mode: req.body?.mode, project: scopeOf(req) }),
  })));
  // Stop runs under the shared device lease: a serial held by a test run, MCP chat or live session is device-busy.
  app.post('/api/devices/android/emulator/stop', ...access, handle(async (req, res) => {
    const serial = req.body?.serial;
    if (typeof serial !== 'string' || !EMULATOR_SERIAL.test(serial)) throw androidError('invalid-serial', 400);
    const workspace = scopeOf(req);
    emulatorSvc().assertAccessible?.(serial, { workspace });
    const sessionId = getSessionIdFromRequest(req);
    const owner = `live:${String(sessionId || 'owner').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64) || 'owner'}`;
    res.json({ ok: true, ...await getDeviceLeaseManager().withLease(serial, owner, () => emulatorSvc().stop(serial, { workspace })) });
  }));
  app.post('/api/devices/android/emulator/rotate', ...liveAccess, handle(async (req, res) => {
    const serial = req.body?.serial;
    const workspace = scopeOf(req);
    emulatorSvc().assertAccessible?.(serial, { workspace });
    res.json({ ok: true, ...await emulatorSvc().rotate(serial, { workspace }) });
  }));
  app.post('/api/devices/android/emulator/pin', ...liveAccess, handle(async (req, res) => {
    const serial = req.body?.serial;
    const workspace = scopeOf(req);
    res.json({ ok: true, ...emulatorSvc().pin(serial, req.body?.pinned, { workspace }) });
  }));
  // Fleet: registry profile edits, human-release window, reconnect and facts.
  // Owner browser session + CSRF + workspace scope; the registry filter uses that workspace.
  app.get('/api/devices/android/fleet', ...access, handle(async (req, res) => res.json({
    ok: true,
    // Lets a chat card that only knows its chatId address later calls to the same workspace.
    workspace: scopeOf(req) || '',
    devices: await fleetSvc().list({ workspace: scopeOf(req), classifyUse: req.query?.classify === '1', clientIp: getRequestClientIp(req) }),
  })));
  app.patch('/api/devices/android/fleet/:id', ...liveAccess, handle(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const extra = Object.keys(body).filter((key) => !FLEET_FIELDS.includes(key));
    if (extra.length) return res.status(400).json({ ok: false, error: 'invalid-device', message: `Unsupported fields: ${extra.join(', ')}` });
    const current = devicesSvc().store.get(String(req.params.id));
    const ws = scopeOf(req);
    if (!current || current.platform !== 'android' || !deviceVisible(current, ws)) return res.status(404).json({ ok: false, error: 'device-not-found' });
    const { projects, expectedProjects, ...fields } = body;
    const scope = projects === undefined ? {} : projectsPatch(current, projects);
    if (!scope) return res.status(400).json({ ok: false, error: 'invalid-projects', message: 'projects must be "all" or a non-empty list of project folders' });
    // The list replaces the current one, so a view opened before another change must not undo it.
    if (projects !== undefined && !sameProjects(current, expectedProjects)) return res.status(409).json({ ok: false, error: 'projects-changed', message: 'expectedProjects does not match the current projects of the device; read them again' });
    const result = devicesSvc().update(current.id, { ...fields, ...scope });
    if (!result.ok) return res.status(result.status || 400).json({ ok: false, error: result.error, message: result.message });
    res.json({ ok: true, device: { ...result.device, projects: deviceProjects(result.device) } });
  }));
  // Device helper (docs/android-device-helper.md): what the phone-side installer needs.
  app.get('/api/devices/android/helper/public-key', ...liveAccess, handle(async (req, res) => res.json({
    ok: true, algorithm: 'ecdsa-p256-sha256', publicKey: (helperKey || getHelperKey()).publicKey(),
  })));
  app.get('/api/devices/android/helper/apk-info', ...liveAccess, handle(async (req, res) => {
    const { size, sha256 } = helperApk();
    res.json({ ok: true, packageName: 'com.cretli.devicehelper', size, sha256 });
  }));
  app.get('/api/devices/android/helper/apk', ...liveAccess, handle(async (req, res) => {
    const { data, sha256 } = helperApk();
    res.set({ 'Content-Type': 'application/vnd.android.package-archive', 'Content-Disposition': 'attachment; filename="cretli-device-helper.apk"', 'X-Checksum-SHA256': sha256 });
    res.send(data);
  }));
  app.post('/api/devices/android/fleet/:id/helper', ...liveAccess, handle(async (req, res) => res.json({
    ok: true, ...fleetSvc().setHelper(String(req.params.id), { enabled: req.body?.enabled, serial: req.body?.serial }, { workspace: scopeOf(req) }),
  })));
  app.post('/api/devices/android/fleet/adopt', ...liveAccess, handle(async (req, res) => res.json({ ok: true, ...await fleetSvc().adopt(String(req.body?.serial || ''), { workspace: scopeOf(req) }) })));
  app.post('/api/devices/android/fleet/register-tcpip', ...liveAccess, handle(async (req, res) => res.json({
    ok: true,
    ...await fleetSvc().registerTcpip(
      { host: req.body?.host, port: req.body?.port, name: req.body?.name, serialno: req.body?.serialno },
      { workspace: scopeOf(req) },
    ),
  })));
  app.post('/api/devices/android/fleet/:id/rebind', ...liveAccess, handle(async (req, res) => res.json({ ok: true, ...await fleetSvc().rebind(String(req.params.id), String(req.body?.serial || ''), { workspace: scopeOf(req) }) })));
  app.delete('/api/devices/android/fleet/:id', ...liveAccess, handle(async (req, res) => res.json({ ok: true, ...fleetSvc().remove(String(req.params.id), { workspace: scopeOf(req) }) })));
  app.post('/api/devices/android/fleet/reconnect',...liveAccess, handle(async (req, res) => res.json({ ok: true, results: await fleetSvc().reconnect({ workspace: scopeOf(req), owner: true }) })));
  app.post('/api/devices/android/fleet/:id/merge', ...liveAccess, handle(async (req, res) => res.json({ ok: true, ...await fleetSvc().merge(String(req.params.id), String(req.body?.otherId || ''), { workspace: scopeOf(req) }) })));
  app.post('/api/devices/android/fleet/:id/connect', ...liveAccess, handle(async (req, res) => res.json({ ok: true, results: [await fleetSvc().connect(String(req.params.id), { workspace: scopeOf(req), owner: true })] })));
  app.post('/api/devices/android/fleet/:id/tcpip', ...liveAccess, handle(async (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ ok: false, error: 'invalid-input' });
    res.json({ ok: true, ...await fleetSvc().setTcpip(String(req.params.id), req.body.enabled, { workspace: scopeOf(req) }) });
  }));
  app.post('/api/devices/android/fleet/:id/endpoints', ...liveAccess, handle(async (req, res) => res.json({ ok: true, ...await fleetSvc().addEndpoint(String(req.params.id), { host: req.body?.host, port: req.body?.port }, { workspace: scopeOf(req) }) })));
  app.delete('/api/devices/android/fleet/:id/endpoints/:host', ...liveAccess, handle(async (req, res) => res.json({ ok: true, ...fleetSvc().removeEndpoint(String(req.params.id), String(req.params.host), { workspace: scopeOf(req) }) })));
  app.post('/api/devices/android/fleet/:id/release', ...liveAccess, handle(async (req, res) => {
    const opts = { workspace: scopeOf(req) };
    if (req.body?.revoke === true) return res.json({ ok: true, ...fleetSvc().closeRelease(String(req.params.id), opts) });
    if (req.body?.permanent === true) return res.json({ ok: true, ...fleetSvc().openRelease(String(req.params.id), { permanent: true }, opts) });
    res.json({ ok: true, ...fleetSvc().openRelease(String(req.params.id), req.body?.minutes, opts) });
  }));
  app.post('/api/devices/android/fleet/:id/facts', ...liveAccess, handle(async (req, res) => res.json({ ok: true, device: await fleetSvc().refreshFacts(String(req.params.id), { workspace: scopeOf(req) }) })));
  // Wireless pairing: owner browser session + workspace scope + no-store (+ CSRF for POST/DELETE).
  // No MCP tool exposes pairing; secrets never enter argv, logs, GET responses, or disk.
  app.post('/api/devices/android/pairing', ...liveAccess, handle(async (req, res) => {
    const result = await pairingSvc().create({ mode: req.body?.mode, workspace: scopeOf(req) });
    res.json({ ok: true, ...result });
  }));
  app.get('/api/devices/android/pairing/:id', ...liveAccess, handle(async (req, res) => {
    res.json({ ok: true, session: pairingSvc().get(String(req.params.id), { workspace: scopeOf(req) }) });
  }));
  app.post('/api/devices/android/pairing/:id/pair', ...liveAccess, handle(async (req, res) => {
    const session = await pairingSvc().pair(String(req.params.id), req.body, { workspace: scopeOf(req) });
    res.json({ ok: true, session });
  }));
  app.post('/api/devices/android/pairing/:id/connect', ...liveAccess, handle(async (req, res) => {
    const session = await pairingSvc().connect(String(req.params.id), req.body, { workspace: scopeOf(req) });
    res.json({ ok: true, session });
  }));
  app.delete('/api/devices/android/pairing/:id', ...liveAccess, handle(async (req, res) => {
    pairingSvc().cancel(String(req.params.id), { workspace: scopeOf(req) });
    res.json({ ok: true });
  }));
  // Test runs. Starting, cancelling and consent answers need the owner browser session + CSRF;
  // widget and MCP integration callers are refused by `access`, so only a human can grant consent.
  const errorBody = (err) => ({ ok: false, error: err.code || 'android-failed', ...(err.detail ? { detail: err.detail } : {}), ...(err.suites ? { suites: err.suites } : {}) });
  const handleRun = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) { res.status(err.status || 502).json(errorBody(err)); }
  };
  app.get('/api/devices/android/module-context', ...access, handleRun(async (req, res) => {
    const chatId = String(req.query?.chatId || '').trim();
    if (!chatId) return res.status(400).json({ ok: false, error: 'chat-required' });
    const chat = await getChat(chatId);
    if (!chat) return res.status(404).json({ ok: false, error: 'chat-not-found' });
    if (!isChatInWorkspace(chat, scopeOf(req) || '', String(req.requestScope?.workspaceFile || ''))) return res.status(403).json({ ok: false, error: 'chat-out-of-scope' });
    const context = projectModules().resolveForChat({
      chat,
    });
    res.json(context);
  }));
  app.post('/api/devices/android/test-runs', ...liveAccess, handleRun(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const consentHash = body.consent && typeof body.consent === 'object' && typeof body.consent.hash === 'string' ? body.consent.hash : undefined;
    if (!String(body.chatId || '').trim()) return res.status(400).json({ ok: false, error: 'chat-required' });
    const chat = await resolveRunChat({ ...req, body }, res);
    if (!chat) return;
    const moduleContext = projectModules().resolveForChat({ chat });
    if (!moduleContext.module) return res.status(409).json({ ok: false, error: moduleContext.source === 'ambiguous' ? 'module-selection-required' : 'module-target-unavailable' });
    const operationTarget = snapshotModuleOperationTarget(moduleContext, Array.isArray(body.devices) && body.devices.length === 1 ? body.devices[0] : '', body.devices);
    if (operationTarget.ok === false) return res.status(409).json({ ok: false, error: operationTarget.error });
    const started = await runnerSvc().start({ workspace: scopeOf(req), chatId: chat.id, devices: body.devices, suite: body.suite, profile: body.profile, shard: body.shard, source: 'rest', consentHash, operationTarget, comparisonTarget: androidComparisonTarget(moduleContext, chat, scopeOf(req), { workspaceId: req.requestScope?.workspaceId, workspaceFile: req.requestScope?.workspaceFile }) });
    if (!started.ok) return res.status(started.status || 409).json({ ok: false, error: started.error, consent: started.consent });
    started.done?.catch(() => {});
    res.status(202).json({ ok: true, run: started.run });
  }));
  // Suite picker of the UI: names and types only; reading the config never builds or runs anything.
  app.get('/api/devices/android/test-suites', ...access, handleRun(async (req, res) => {
    const loaded = await loadConfig(scopeOf(req));
    res.json({ ok: true, configPath: loaded.relativePath, profiles: Object.keys(loaded.config.profiles || {}), suites: Object.entries(loaded.config.suites).map(([name, suite]) => ({ name, type: suite.type })) });
  }));
  app.post('/api/devices/android/compare', ...access, handleRun(async (req, res) => {
    const chat = await resolveRunChat(req, res);
    if (!chat) return;
    if (req.requestScope?.workspaceId && req.requestScope.workspaceId !== chat.workspaceId) return res.status(403).json({ ok: false, error: 'chat-out-of-scope' });
    const requestTarget = androidComparisonTarget(projectModules().resolveForChat({ chat }), chat, scopeOf(req), { workspaceId: req.requestScope?.workspaceId, workspaceFile: req.requestScope?.workspaceFile });
    const { beforeId, afterId, masks } = req.body || {};
    res.json(await compareAndroidRuns(runnerSvc(), { beforeId, afterId, masks, workspace: scopeOf(req), requestTarget }));
  }));
  app.get('/api/devices/android/test-runs', ...access, handleRun(async (req, res) => res.json({ ok: true, runs: runnerSvc().list(scopeOf(req)) })));
  app.get('/api/devices/android/test-runs/:runId', ...access, handleRun(async (req, res) => {
    const run = runnerSvc().get(String(req.params.runId), scopeOf(req));
    if (!run) return res.status(404).json({ ok: false, error: 'test-run-not-found' });
    res.json({ ok: true, run });
  }));
  app.post('/api/devices/android/test-runs/:runId/cancel', ...liveAccess, handleRun(async (req, res) => {
    const result = runnerSvc().stop(String(req.params.runId), scopeOf(req));
    result.done?.catch?.(() => {});
    res.json({ ok: true, run: result.run, alreadyFinished: Boolean(result.alreadyFinished) });
  }));
  app.get(/^\/api\/devices\/android\/test-runs\/([a-f0-9-]{36})\/artifacts\/([A-Za-z0-9._-]{1,128})\/(.+)$/, ...access, (req, res) => {
    const file = runnerSvc().artifactPath(req.params[0], req.params[1], req.params[2], scopeOf(req));
    if (!file) return res.status(404).json({ ok: false, error: 'artifact-not-found' });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const ext = file.slice(file.lastIndexOf('.'));
    res.type(ext === '.png' ? 'png' : ext === '.mp4' ? 'video/mp4' : ext === '.json' ? 'json' : 'text/plain');
    res.sendFile(file);
  });
  // Chat card answer of the `android_test_run` consent kind. The prompt is bound to its chat (the
  // registry compares `chatId`), so no workspace scope is resolved here; the human gate is the same.
  const consentAccess = [access[0], access[1], liveAccess[liveAccess.length - 1]];
  app.post('/api/devices/android/test-consents/:consentId', ...consentAccess, handleRun(async (req, res) => {
    const chatId = String(req.body?.chatId || '');
    if (!chatId) return res.status(400).json({ ok: false, error: 'chat-required' });
    const result = consentSvc().resolve(String(req.params.consentId), req.body?.decision, { chatId });
    if (!result.ok) return res.status(result.status || 400).json({ ok: false, error: result.error });
    res.json({ ok: true });
  }));
  // Chat card answer of the `android_device_access` consent kind. Bound to its chat and gated
  // by the owner browser session + CSRF so only a human can open a release window.
  app.post('/api/devices/android/access-consents/:consentId', ...consentAccess, handleRun(async (req, res) => {
    const chatId = String(req.body?.chatId || '');
    if (!chatId) return res.status(400).json({ ok: false, error: 'chat-required' });
    const result = accessConsentSvc().resolve(String(req.params.consentId), req.body?.decision, { chatId });
    if (!result.ok) return res.status(result.status || 400).json({ ok: false, error: result.error });
    res.json({ ok: true, ...(result.minutes ? { minutes: result.minutes } : {}) });
  }));
  // Chat card answer of the `android_device_remove` consent kind (agent asked to delete a fleet
  // entry). Same human gate; `approve` runs `fleet.remove` for the workspace recorded on the card,
  // which re-checks every lease at this moment.
  app.post('/api/devices/android/remove-consents/:consentId', ...consentAccess, handleRun(async (req, res) => {
    const chatId = String(req.body?.chatId || '');
    if (!chatId) return res.status(400).json({ ok: false, error: 'chat-required' });
    const result = removeConsentSvc().resolve(String(req.params.consentId), req.body?.decision, { chatId });
    if (!result.ok) return res.status(result.status || 400).json({ ok: false, error: result.error });
    res.json({ ok: true, ...(result.removed ? { removed: true } : {}) });
  }));
  // Chat card answer of the `android_device_adopt` consent kind (agent hit a device registered in
  // another project). Same human gate; `approve` runs `fleet.adopt` for the workspace recorded on
  // the card, which shares the entry with that project; `approve_all` with every project.
  app.post('/api/devices/android/adopt-consents/:consentId', ...consentAccess, handleRun(async (req, res) => {
    const chatId = String(req.body?.chatId || '');
    if (!chatId) return res.status(400).json({ ok: false, error: 'chat-required' });
    const result = await adoptConsentSvc().resolve(String(req.params.consentId), req.body?.decision, { chatId });
    if (!result.ok) return res.status(result.status || 400).json({ ok: false, error: result.error });
    res.json({ ok: true, ...(result.adopted ? { adopted: true } : {}) });
  }));
  // Chat card answer of the `android_avd_assign` consent kind (agent needs an AVD without a
  // project). Same human gate; the AVD and the workspace come from the card, never the request.
  app.post('/api/devices/android/avd-consents/:consentId', ...consentAccess, handleRun(async (req, res) => {
    const chatId = String(req.body?.chatId || '');
    if (!chatId) return res.status(400).json({ ok: false, error: 'chat-required' });
    const result = await avdConsentSvc().resolve(String(req.params.consentId), req.body?.decision, { chatId });
    if (!result.ok) return res.status(result.status || 400).json({ ok: false, error: result.error });
    res.json({ ok: true, ...(result.assigned ? { assigned: true } : {}) });
  }));
  app.get('/api/devices/android/active', ...access, handle(async (req, res) => {
    const workspace = scopeOf(req);
    const found = await service.list();
    const devicesList = found.filter((d) => emulatorSvc().checkProjectAccess?.(d.serial, { workspace })?.allowed !== false);
    res.json({ ok: true, devices: devicesList });
  }));
  app.post('/api/devices/android/screenshot', ...access, handle(async (req, res) => {
    const serial = req.body?.serial;
    const workspace = scopeOf(req);
    emulatorSvc().assertAccessible?.(serial, { workspace });
    const bytes = await (emulatorSvc().trackActivity
      ? emulatorSvc().trackActivity(serial, () => service.screenshot(serial))
      : service.screenshot(serial));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type('png').send(bytes);
  }));
}
