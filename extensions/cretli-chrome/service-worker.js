import { createAdvancedController } from './advanced.js';
// Cretli extension service worker: keeps the WebSocket to the Cretli server,
// executes the fixed command set (open_url, list_tabs, focus_tab, close_tab,
// page_state, page_read, list_documents, list_elements, fill, click, type_text,
// scroll, wait_for, upload_files, upload_begin, upload_chunk, upload_commit,
// upload_abort, download, cancel) and streams document bytes back as binary
// frames. No code or command derived from page content is ever executed.
// The user can stop the agent (popup, glow badge, trusted Esc): the stop is kept in
// chrome.storage.session and rejects commands until the user resumes in the popup.
import { consoleCapture, perfCapture, resourceSizes, startNetworkCapture } from './diagnostics.js';
import { fillHumanLogin } from './human-login.js';
import { ALL_HTTPS_ORIGIN, domainOfUrl, getSelfOrigin, normalizeSelfOrigin, isSelfScope, originsFor, setSelfOrigin } from './domains.js';
import { COMMAND_TYPE, DEFAULT_URL, STATUS_EVENT } from './messaging.js';
import { fetchDocument } from './fetch-document.js';
import { abortAll, awaitAbortable, bindSocketLifecycle } from './lifecycle.js';
import { checkExtensionUpdate, shouldSelfReload, UPDATE_ALARM, UPDATE_PERIOD_MINUTES } from './updates.js';
import { createGlowController, GLOW_COLOR, paintGlow } from './glow.js';
import { AGENT_CURSOR_LABELS, AGENT_CURSOR_MOVE_MS, paintAgentCursor } from './agent-cursor.js';
import { createAgentTabRegistry } from './agent-tabs.js';
import { installBlobDownloadHook } from './blob-hook.js';
import { BLOB_CHUNK_BYTES, BLOB_MAX_BYTES, BLOB_MAX_COUNT, BLOB_PAGE_ERRORS, createBlobReceiver, normalizeDownloadTimeout, validateCapturedDocument } from './click-download.js';

const FRAME = 256 * 1024;
const MAX_TEXT_FRAME_BYTES = 1024 * 1024;
const MAX_LIST_TABS = 50;
const MAX_SCREENSHOT_BYTES = 700 * 1024;
const MAX_SCREENSHOT_WIDTH = 1280;
const CAPTURE_INTERVAL_MS = 1000;
const CAPTURE_GESTURE_PREFIX = 'cretliCaptureGesture:';
const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(str) {
  if (utf8Encoder) return utf8Encoder.encode(str).length;
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}
/** Reads only the main frame's own URL, to learn its documentId before validating it. */
function readDocumentUrl() {
  return String(globalThis.location?.href || '');
}

/** Reads the current main-frame documentId and URL, or null mid-navigation/on error pages. */
async function readTopDocument(tabId, signal) {
  let results;
  try {
    results = await awaitAbortable(chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] }, func: readDocumentUrl,
    }), signal, isConnected);
  } catch (err) {
    if (signal?.aborted || !isConnected()) throw err;
    return null; // mid-navigation or an error page
  }
  const identity = Array.isArray(results) ? results[0] : null;
  const documentId = typeof identity?.documentId === 'string' ? identity.documentId : '';
  const href = typeof identity?.result === 'string' ? identity.result : '';
  return documentId && href ? { tabId, documentId, href, domain: domainOfUrl(href) } : null;
}

/** Runs chrome.scripting.executeScript pinned strictly to one validated main-frame document. */
async function inDoc(doc, details, signal) {
  throwIfCancelled(signal);
  if (!Number.isInteger(doc?.tabId) || !doc?.documentId) throw new Error('Validated document identity is required.');
  const results = await awaitAbortable(chrome.scripting.executeScript({
    ...details,
    target: { tabId: doc.tabId, documentIds: [doc.documentId] },
  }), signal, isConnected);
  throwIfCancelled(signal);
  const entry = Array.isArray(results) ? results[0] : null;
  if (!entry || entry.documentId !== doc.documentId) {
    throw new Error('Document changed during command.');
  }
  return results;
}

// Green frame on the tab the agent is driving; only ever painted on approved, granted tabs.
// The content script comes first so the trusted-Esc stop works on every glowing agent tab.
// Script injection, painting and removal are all pinned to the validated main-frame documentId
// (fail closed on unapproved hosts or errors; if the document changed before glow-off, Chrome
// refuses and the stale record is dropped without touching the new document).
// A successful interaction may finish navigating before the next wait command arrives.
// Keep its baseline for at most a minute; a successful navigation wait consumes it.
const interactionNavigations = new Map();
const INTERACTION_NAVIGATION_MS = 60_000;
const glowDocs = new Map(); // tabId -> documentId where glow was painted
const glow = createGlowController({
  execute: async (tabId, on) => {
    if (!on) {
      const documentId = glowDocs.get(tabId);
      glowDocs.delete(tabId);
      if (!documentId) return null;
      return chrome.scripting.executeScript({
        target: { tabId, documentIds: [documentId] },
        func: paintGlow,
        args: [false, GLOW_COLOR],
      }).catch(() => null);
    }
    const doc = await validatedDocument(tabId, undefined, { glow: false });
    if (doc.error) return null;
    await ensureContentScript(doc);
    const painted = await inDoc(doc, { func: paintGlow, args: [true, GLOW_COLOR] });
    glowDocs.set(tabId, doc.documentId);
    return painted;
  },
});
const agentTabs = createAgentTabRegistry({
  chromeApi: chrome,
  storage: chrome.storage?.session || null,
});
chrome.tabs?.onCreated?.addListener((tab) => { void agentTabs.handleCreated(tab); });
chrome.tabs?.onRemoved?.addListener((tabId) => {
  interactionNavigations.delete(tabId);
  glowDocs.delete(tabId);
  void glow.clear(tabId);
  void agentTabs.handleRemoved(tabId);
  void clearCaptureGesture(tabId);
});
chrome.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
  if (typeof changeInfo?.url === 'string') void clearCaptureGesture(tabId);
  const recent = interactionNavigations.get(tabId);
  if (recent && (changeInfo?.status === 'loading' || typeof changeInfo?.url === 'string')) recent.observed = true;
});
chrome.tabs?.onReplaced?.addListener((addedTabId, removedTabId) => {
  interactionNavigations.delete(removedTabId);
  glowDocs.delete(removedTabId);
  void glow.clear(removedTabId);
  void clearCaptureGesture(removedTabId);
  void agentTabs.handleReplaced(addedTabId, removedTabId);
});
const advanced = typeof createAdvancedController === 'function' ? createAdvancedController({
  chromeApi: chrome,
  validate: (tabId, requireInteract = false) => validatedDocument(tabId, undefined, { requireInteract }),
  advancedAllowed: async () => (await chrome.storage.local.get('advancedEnabled')).advancedEnabled === true,
  inDocument: (doc, details) => inDoc(doc, details),
  onUserDetach: () => { void stopAgent('popup'); },
}) : null;

const BACKOFF = [1000, 2000, 5000, 15000, 30000, 60000];

let ws = null;
let attempt = 0;
let reconnectTimer = null;
let authed = false;
let allowed = [];
let interact = [];
// Loaded before any server message is handled, so a worker restart cannot widen or lose the scope.
const selfOriginReady = Promise.resolve(chrome.storage.local.get('selfOrigin'))
  .then((saved) => setSelfOrigin(saved?.selfOrigin)).catch(() => {});
const isApproved = (scope) => isSelfScope(scope) || allowed.includes(scope);
const canInteract = (scope) => isSelfScope(scope) || interact.includes(scope);
const SELF_RESTRICTED_MESSAGE = 'Only navigation is allowed on the Cretli page.';
let pending = [];
let pairing = false;
let connectionError = '';
let pairAttempt = null;
let connectionGeneration = 0;
let lastCaptureAt = 0;
const captureEpochs = new Map();
const activationSequences = new Map();
const captureQueues = new Map();

function gestureKey(tabId) { return `${CAPTURE_GESTURE_PREFIX}${tabId}`; }
function captureEpoch(tabId) { return captureEpochs.get(tabId) || 0; }
function enqueueCaptureMutation(tabId, operation) {
  const previous = captureQueues.get(tabId) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  captureQueues.set(tabId, current);
  return current.finally(() => { if (captureQueues.get(tabId) === current) captureQueues.delete(tabId); });
}

async function clearCaptureGesture(tabId) {
  captureEpochs.set(tabId, captureEpoch(tabId) + 1);
  return enqueueCaptureMutation(tabId, async () => {
    await chrome.storage.session.remove(gestureKey(tabId));
  });
}

async function grantCaptureGesture(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) return;
  const epoch = captureEpoch(tabId);
  return enqueueCaptureMutation(tabId, async () => {
    if (captureEpoch(tabId) !== epoch) return;
    await chrome.storage.session.set({ [gestureKey(tabId)]: { at: Date.now(), epoch } });
  });
}
chrome.commands?.onCommand?.addListener((command, tab) => {
  if (command !== 'capture-allow') return;
  // Never transfer a shortcut to a different window if focus changed.
  void grantCaptureGesture(tab?.id).catch(() => {});
});
chrome.tabs?.onActivated?.addListener(({ windowId }) => {
  activationSequences.set(windowId, (activationSequences.get(windowId) || 0) + 1);
});

function finishPairing(error = '') {
  pairing = false;
  connectionError = error;
  const pendingAttempt = pairAttempt;
  pairAttempt = null;
  if (pendingAttempt) {
    clearTimeout(pendingAttempt.timer);
    pendingAttempt.resolve(status());
  }
}

function closeMessage(event, serverUrl = DEFAULT_URL) {
  if (event.code === 4403 && event.reason === 'pairing failed') {
    return 'Pairing code expired or was rejected. Turn off the Cretli kill switch and generate a new code.';
  }
  if (event.code === 4403) return 'Cretli rejected the connection. Generate a new pairing code in Cretli.';
  if (event.code === 4401) return 'Cretli did not receive the pairing request in time. Try again with a new code.';
  if (String(serverUrl || '').startsWith('ws://')) {
    return 'Cannot connect to Cretli. Make sure Cretli is running locally and allow local network access, then try again.';
  }
  return 'Cannot connect to Cretli. Open the server HTTPS address in Chrome, check its certificate and allow local network access, then try again.';
}
const running = new Map(); // command id -> AbortController

// --- User stop (docs section 5, "Stop agent" vs kill switch) ---
// Unlike the kill switch, stop keeps pairing, the token and the connection. The flag
// lives in chrome.storage.session (trusted extension contexts only, survives worker
// restarts, cleared when Chrome restarts) and only the popup can clear it.
//
// Persistence is fail closed, in two independent layers:
// - Extension: a stop is kept in memory at once and written to chrome.storage.session
//   (one retry), else to a chrome.storage.local fallback key (which then also outlives
//   a Chrome restart on purpose). Every storage call is bounded by
//   STORAGE_TIMEOUT_MS; a timeout counts as a failure. On start the worker counts as
//   stopped if either area says so or a read fails or times out.
// - Server: Cretli keeps the reported stop per paired installation and refuses
//   commands until it receives `agent.resumed`, which this worker sends only from the
//   popup's effective resume. A later `agent.state { stopped: false }` (for example
//   after a worker restart that lost an unsaved stop) never clears it, and the
//   `authed` frame carries the server's stop back, so the worker adopts it again.
// - Resume clears both areas (a key that reads as absent counts as cleared); only
//   then does the worker run again. If the server was not reachable, the resume
//   notice is sent on the next `authed` frame of this worker.
// - Transitions run one at a time on a queue, and every stop bumps a generation, so a
//   slower resume that started before a newer stop never overwrites it: memory and
//   storage always end with the user's LAST action.
const AGENT_STOP_KEY = 'cretliAgentStopped';
const AGENT_STOP_FALLBACK_KEY = 'cretliAgentStoppedFallback';
const STORAGE_TIMEOUT_MS = 3000;
const STOP_REASON = 'cretli-stopped-by-user';
const STOPPED_MESSAGE = 'The user stopped the agent. Do not retry without the user\'s consent.';
const STOP_SAVE_WARNING = 'Zatrzymanie zapisano tylko w zapasowym miejscu przeglądarki. Agent pozostaje zatrzymany do kliknięcia „Wznów”.';
const STOP_UNSAVED_WARNING = 'Nie udało się zapisać zatrzymania w przeglądarce: tu blokada działa tylko, dopóki działa worker rozszerzenia. Cretli nadal odrzuca polecenia agenta, dopóki nie klikniesz „Wznów”.';
const RESUME_FAILED_WARNING = 'Nie udało się wznowić agenta (błąd zapisu). Agent pozostaje zatrzymany; spróbuj ponownie.';
let agentStopped = null; // null until read from storage
let stopGeneration = 0; // bumped synchronously by every stop
let stopQueue = Promise.resolve();
let stopPersistError = '';
let resumeNoticePending = false; // popup resume not yet delivered to Cretli

function enqueueStopTransition(operation) {
  const next = stopQueue.catch(() => {}).then(operation);
  stopQueue = next.catch(() => {});
  return next;
}

/** Runs one storage call; a call that neither resolves nor rejects in time fails. */
function boundedStorage(call) {
  let timer;
  return Promise.race([
    Promise.resolve().then(call),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('storage timeout')), STORAGE_TIMEOUT_MS); }),
  ]).finally(() => clearTimeout(timer));
}

async function readStopFlag(area, key) {
  const stored = await boundedStorage(() => area.get(key));
  return !!stored?.[key];
}

async function isAgentStopped() {
  if (agentStopped !== null) return agentStopped;
  // Fail closed: an unreadable flag in either area counts as stopped until the user resumes.
  const [inSession, inLocal] = await Promise.all([
    readStopFlag(chrome.storage.session, AGENT_STOP_KEY).catch(() => true),
    readStopFlag(chrome.storage.local, AGENT_STOP_FALLBACK_KEY).catch(() => true),
  ]);
  if (agentStopped === null) agentStopped = inSession || inLocal;
  return agentStopped;
}

/** @returns {Promise<'session'|'fallback'|'none'>} where the stop was saved */
async function persistStop(record) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await boundedStorage(() => chrome.storage.session.set({ [AGENT_STOP_KEY]: record }));
      return 'session';
    } catch { /* retried once, then the local fallback below */ }
  }
  try {
    await boundedStorage(() => chrome.storage.local.set({ [AGENT_STOP_FALLBACK_KEY]: record }));
    return 'fallback';
  } catch {
    // Both areas refused: here the stop holds only while this worker lives; Cretli's
    // own stop (see above) keeps refusing commands until the popup resumes.
    return 'none';
  }
}

/** Clears one stop key; a failed removal still counts when a read shows the key absent. */
async function clearStopKey(area, key) {
  try {
    await boundedStorage(() => area.remove(key));
    return;
  } catch (error) {
    if (await readStopFlag(area, key).catch(() => true)) throw error;
  }
}

async function stopAgent(source) {
  void advanced?.cancelAll('E_STOPPED_BY_USER');
  stopGeneration += 1;
  agentStopped = true;
  resumeNoticePending = false;
  // Same path as `cancel`: aborting the controller ends every await of the command,
  // and the leaf-3 download hooks are torn down in its finally block.
  for (const controller of running.values()) controller.abort(STOP_REASON);
  sendJson({ type: 'agent.state', stopped: true });
  const record = { at: Date.now(), source: ['esc', 'badge', 'server'].includes(source) ? source : 'popup' };
  await enqueueStopTransition(async () => {
    const saved = await persistStop(record);
    stopPersistError = saved === 'session' ? '' : saved === 'fallback' ? STOP_SAVE_WARNING : STOP_UNSAVED_WARNING;
    // A stop always wins in memory, whatever ran on the queue before it.
    agentStopped = true;
  });
  void broadcastStatus();
}

/** The only sender of `agent.resumed`: called from the popup's effective resume. */
function sendResumeNotice() {
  if (ws && ws.readyState === WebSocket.OPEN && authed) {
    sendJson({ type: 'agent.resumed' });
    resumeNoticePending = false;
  } else {
    resumeNoticePending = true;
  }
}

async function resumeAgent() {
  const generation = stopGeneration;
  await enqueueStopTransition(async () => {
    // A stop issued after this resume was requested wins.
    if (generation !== stopGeneration) return;
    try {
      await clearStopKey(chrome.storage.session, AGENT_STOP_KEY);
      await clearStopKey(chrome.storage.local, AGENT_STOP_FALLBACK_KEY);
    } catch {
      stopPersistError = RESUME_FAILED_WARNING;
      return;
    }
    if (generation !== stopGeneration) return;
    agentStopped = false;
    stopPersistError = '';
    sendResumeNotice();
  });
  void broadcastStatus();
}

/** `authed` from Cretli: reconcile the extension's stop with the server's sticky stop. */
async function reconcileStopWithServer(serverStopped) {
  const stopped = await isAgentStopped();
  if (serverStopped === true && !stopped) {
    // A popup resume made while Cretli was unreachable is delivered now; otherwise the
    // server remembers a stop this worker lost (for example an unsaved stop before a
    // worker restart), and the worker adopts it again.
    if (resumeNoticePending) sendResumeNotice();
    else await stopAgent('server');
    return;
  }
  resumeNoticePending = false;
  sendJson({ type: 'agent.state', stopped });
}

/** Only the extension's own popup page may resume the agent (never a tab, page or content script). */
function isPopupSender(sender) {
  if (!sender || sender.tab || sender.id !== chrome.runtime.id) return false;
  const popupUrl = typeof chrome.runtime.getURL === 'function' ? chrome.runtime.getURL('popup.html') : '';
  return !!popupUrl && typeof sender.url === 'string' && sender.url.split(/[?#]/)[0] === popupUrl;
}

/** Stop is accepted from the popup or from the main frame of an agent tab (badge button, trusted Esc). */
async function mayStopAgent(sender) {
  if (isPopupSender(sender)) return true;
  if (!sender || sender.id !== chrome.runtime.id || !Number.isInteger(sender.tab?.id) || sender.frameId !== 0) return false;
  // Bounded registry read; if it cannot answer in time, the stop is still honoured
  // (stopping is the safe direction, and only our own main-frame scripts get here).
  return boundedStorage(() => agentTabs.has(sender.tab.id)).catch(() => true);
}

const store = {
  get: (keys) => chrome.storage.local.get(keys),
  set: (values) => chrome.storage.local.set(values),
};

function sendJson(message) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const serialized = JSON.stringify(message);
  if (utf8ByteLength(serialized) > MAX_TEXT_FRAME_BYTES) {
    if (message?.type === 'result' && typeof message.id === 'string') {
      ws.send(JSON.stringify({
        type: 'result',
        id: message.id,
        ...fail('E_LIMIT', 'Result exceeds frame size limit.'),
      }));
    }
    return;
  }
  ws.send(serialized);
}

/** Maps a thrown error to a fixed, value-free reason tag the server may forward to the agent. */
function internalReason(err) {
  const text = String(err?.message || err);
  if (/Document changed during command/i.test(text)) return 'document_changed';
  if (/Validated document identity/i.test(text)) return 'document_unavailable';
  if (/No tab with id|Cannot access|frame with id.*was removed|Frame.*removed/i.test(text)) return 'page_unavailable';
  return 'unexpected';
}

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } };
}

async function hasHostAccess(domain) {
  if (await chrome.permissions.contains({ origins: originsFor(domain) })) return true;
  return chrome.permissions.contains({ origins: [ALL_HTTPS_ORIGIN] });
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw new DOMException('Cancelled.', 'AbortError');
  if (!ws || ws.readyState !== WebSocket.OPEN) throw new DOMException('Disconnected.', 'AbortError');
}

async function checkDomain(domain, signal) {
  throwIfCancelled(signal);
  if (!domain || !isApproved(domain)) return fail('E_DOMAIN_NOT_ALLOWED', 'Domain is not on the allowed list.');
  const hasAccess = await awaitAbortable(hasHostAccess(domain), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  throwIfCancelled(signal);
  if (!hasAccess) return fail('E_PERMISSION_DENIED', 'Chrome host permission not granted. Open the Cretli popup and grant access.');
  return null;
}

async function ensureContentScript(doc, signal) {
  throwIfCancelled(signal);
  await inDoc(doc, { files: ['page-read.js', 'content-script.js'] }, signal);
  throwIfCancelled(signal);
}

function waitForLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    function done() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    }
    function onUpdated(id, info) { if (id === tabId && info.status === 'complete') done(); }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((tab) => { if (tab.status === 'complete') done(); }).catch(done);
  });
}

async function openUrl({ url, reuseTab }, signal) {
  throwIfCancelled(signal);
  const denied = await checkDomain(domainOfUrl(url), signal);
  if (denied) return denied;
  const { cretliTabId } = await awaitAbortable(store.get('cretliTabId'), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  throwIfCancelled(signal);
  let tab = null;
  // Only reuse a saved tab id when it is still an active agent tab in this browser session.
  if (reuseTab && Number.isInteger(cretliTabId)
    && (await awaitAbortable(agentTabs.has(cretliTabId), signal, () => !!ws && ws.readyState === WebSocket.OPEN))) {
    throwIfCancelled(signal);
    tab = await awaitAbortable(chrome.tabs.update(cretliTabId, { url }).catch(() => null), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
    throwIfCancelled(signal);
    if (!tab) await agentTabs.remove(cretliTabId);
  }
  if (!tab) {
    throwIfCancelled(signal);
    tab = await awaitAbortable(chrome.tabs.create({ url, active: false }), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
    // Register immediately before waiting for load so child tabs spawned during load inherit lineage.
    await agentTabs.registerOpened(tab);
  }
  throwIfCancelled(signal);
  interactionNavigations.delete(tab.id);
  await awaitAbortable(store.set({ cretliTabId: tab.id }), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  throwIfCancelled(signal);
  await awaitAbortable(waitForLoad(tab.id, 20000), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  throwIfCancelled(signal);
  const done = await awaitAbortable(chrome.tabs.get(tab.id).catch(() => null), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  throwIfCancelled(signal);
  if (!done) {
    await agentTabs.remove(tab.id);
    return fail('E_NO_TAB', 'Tab not found.');
  }
  // Without a grant Chrome can omit the final URL. Do not claim the requested URL
  // is the destination: a redirect may have left that approved host.
  if (!done.url) return fail('E_PERMISSION_DENIED', 'The destination URL is unavailable without a Chrome host grant.');
  // The bridge requests exact-host consent for redirects; glow only where the agent may act.
  if (!(await checkDomain(domainOfUrl(done.url || ''), signal))) void glow.touch(done.id);
  return { ok: true, data: { tabId: done.id, url: done.url || url, title: (done.title || '').slice(0, 200) } };
}

async function tabAccess(tabId, signal, { glow: touchGlow = true } = {}) {
  throwIfCancelled(signal);
  if (!Number.isInteger(tabId) || tabId <= 0) return { error: fail('E_NO_TAB', 'Tab not found.') };
  const tracked = await awaitAbortable(agentTabs.has(tabId), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  throwIfCancelled(signal);
  if (!tracked) return { error: fail('E_NO_TAB', 'Tab not found.') };
  const tab = await awaitAbortable(chrome.tabs.get(tabId).catch(() => null), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  throwIfCancelled(signal);
  if (!tab) {
    await agentTabs.remove(tabId);
    return { error: fail('E_NO_TAB', 'Tab not found.') };
  }
  // Re-verify registry membership after chrome.tabs.get in case the tab closed concurrently.
  if (!(await awaitAbortable(agentTabs.has(tabId), signal, () => !!ws && ws.readyState === WebSocket.OPEN))) {
    return { error: fail('E_NO_TAB', 'Tab not found.') };
  }
  const domain = domainOfUrl(tab.url || '');
  const denied = await checkDomain(domain, signal);
  if (denied) return { error: denied };
  if (touchGlow) void glow.touch(tab.id);
  return { tab, domain };
}

/**
 * Validates that `tabId` is an agent tab whose current main-frame document is on an
 * approved (and optionally interactive) host, returning `{ tab, tabId, domain, documentId }`.
 * Fails closed on unapproved/ungranted hosts or when the document identity is unavailable.
 */
async function validatedDocument(tabId, signal, { glow: touchGlow = true, requireInteract = false } = {}) {
  const access = await tabAccess(tabId, signal, { glow: false });
  if (access.error) return access;
  if (requireInteract && !canInteract(access.domain)) {
    return { error: fail('E_INTERACT_NOT_ALLOWED', 'Interactive form access is not enabled for this host.') };
  }
  const doc = await readTopDocument(tabId, signal);
  throwIfCancelled(signal);
  if (!doc) {
    return { error: fail('E_INTERNAL', 'The page is navigating or unavailable; retry once loaded.', { reason: 'page_unavailable' }) };
  }
  const denied = await checkDomain(doc.domain, signal);
  if (denied) return { error: denied };
  if (requireInteract && !canInteract(doc.domain)) {
    return { error: fail('E_INTERACT_NOT_ALLOWED', 'Interactive form access is not enabled for this host.') };
  }
  if (doc.domain !== access.domain) {
    return { error: fail('E_INTERNAL', 'The page navigated to another host; retry once loaded.', { reason: 'host_changed' }) };
  }
  if (touchGlow) void glow.touch(tabId);
  return { tab: access.tab, tabId, domain: doc.domain, documentId: doc.documentId };
}

async function listTabs(signal) {
  throwIfCancelled(signal);
  const entries = await awaitAbortable(agentTabs.list(), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  throwIfCancelled(signal);
  const tabs = [];
  const missing = [];
  let truncated = false;
  for (const entry of entries) {
    throwIfCancelled(signal);
    const tab = await awaitAbortable(chrome.tabs.get(entry.tabId).catch(() => null), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
    throwIfCancelled(signal);
    if (!tab) {
      missing.push(entry.tabId);
      continue;
    }
    // Re-check membership in case onRemoved fired while awaiting chrome.tabs.get.
    if (!(await awaitAbortable(agentTabs.has(entry.tabId), signal, () => !!ws && ws.readyState === WebSocket.OPEN))) {
      continue;
    }
    if (tabs.length >= MAX_LIST_TABS) {
      truncated = true;
      break;
    }
    // Without the `tabs` permission, Chrome only populates url/title when host
    // permission is granted; also require the domain to be on the allowed list.
    const rawUrl = typeof tab.url === 'string' ? tab.url : '';
    const domain = domainOfUrl(rawUrl);
    let hasPermission = false;
    if (rawUrl && domain && isApproved(domain)) {
      hasPermission = await awaitAbortable(hasHostAccess(domain), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
      throwIfCancelled(signal);
    }
    const openerTabId = Number.isInteger(entry.openerTabId) && entry.openerTabId > 0 ? entry.openerTabId : null;
    tabs.push({
      tabId: tab.id,
      url: hasPermission ? rawUrl : null,
      title: hasPermission ? String(tab.title || '').slice(0, 200) : null,
      active: tab.active === true,
      openerTabId,
      host_permission: hasPermission,
    });
  }
  if (missing.length) await agentTabs.removeMany(missing);
  return { ok: true, data: { tabs, truncated } };
}

async function focusTab({ tabId }, signal) {
  throwIfCancelled(signal);
  if (!Number.isInteger(tabId) || tabId <= 0) return fail('E_NO_TAB', 'Tab not found.');
  const tracked = await awaitAbortable(agentTabs.has(tabId), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  throwIfCancelled(signal);
  if (!tracked) return fail('E_NO_TAB', 'Tab not found.');
  const tab = await awaitAbortable(chrome.tabs.get(tabId).catch(() => null), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  throwIfCancelled(signal);
  if (!tab) {
    await agentTabs.remove(tabId);
    return fail('E_NO_TAB', 'Tab not found.');
  }
  if (!(await awaitAbortable(agentTabs.has(tabId), signal, () => !!ws && ws.readyState === WebSocket.OPEN))) {
    return fail('E_NO_TAB', 'Tab not found.');
  }
  if (Number.isInteger(tab.windowId) && chrome.windows?.update) {
    try {
      await awaitAbortable(chrome.windows.update(tab.windowId, { focused: true }), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
    } catch (err) {
      if (signal?.aborted || !ws || ws.readyState !== WebSocket.OPEN) throw err;
      const stillThere = await chrome.tabs.get(tabId).catch(() => null);
      if (!stillThere) {
        await agentTabs.remove(tabId);
        return fail('E_NO_TAB', 'Tab not found.');
      }
      throw err;
    }
  }
  throwIfCancelled(signal);
  if (!(await awaitAbortable(agentTabs.has(tabId), signal, () => !!ws && ws.readyState === WebSocket.OPEN))) {
    return fail('E_NO_TAB', 'Tab not found.');
  }
  const updated = await awaitAbortable(
    chrome.tabs.update(tabId, { active: true }).catch(() => null),
    signal,
    () => !!ws && ws.readyState === WebSocket.OPEN,
  );
  throwIfCancelled(signal);
  if (!updated) {
    await agentTabs.remove(tabId);
    return fail('E_NO_TAB', 'Tab not found.');
  }
  return {
    ok: true,
    data: {
      focused: true,
      tabId: Number.isInteger(updated.id) ? updated.id : tabId,
      windowId: Number.isInteger(updated.windowId) ? updated.windowId : (Number.isInteger(tab.windowId) ? tab.windowId : null),
    },
  };
}

async function closeTab({ tabId }, signal) {
  throwIfCancelled(signal);
  if (!Number.isInteger(tabId) || tabId <= 0) return fail('E_NO_TAB', 'Tab not found.');
  const tracked = await awaitAbortable(agentTabs.has(tabId), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  throwIfCancelled(signal);
  if (!tracked) return fail('E_NO_TAB', 'Tab not found.');
  const tab = await awaitAbortable(chrome.tabs.get(tabId).catch(() => null), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  throwIfCancelled(signal);
  if (!tab) {
    await agentTabs.remove(tabId);
    return fail('E_NO_TAB', 'Tab not found.');
  }
  // Re-verify registry membership right before closing the tab.
  if (!(await awaitAbortable(agentTabs.has(tabId), signal, () => !!ws && ws.readyState === WebSocket.OPEN))) {
    return fail('E_NO_TAB', 'Tab not found.');
  }
  try {
    await awaitAbortable(chrome.tabs.remove(tabId), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  } catch (err) {
    if (signal?.aborted || !ws || ws.readyState !== WebSocket.OPEN) throw err;
    await agentTabs.remove(tabId);
    return fail('E_NO_TAB', 'Tab not found.');
  }
  await agentTabs.remove(tabId);
  glowDocs.delete(tabId);
  void glow.clear(tabId);
  return { ok: true, data: { closed: true, tabId } };
}

async function listDocuments({ tabId, selector, match, limit }, signal) {
  const doc = await validatedDocument(tabId, signal);
  if (doc.error) return doc.error;
  if (isSelfScope(doc.domain)) return fail('E_SELF_RESTRICTED', SELF_RESTRICTED_MESSAGE);
  await ensureContentScript(doc, signal);
  const [{ result }] = await inDoc(doc, {
    func: (opts) => globalThis.__cretliExt.list(opts), args: [{ selector, match, limit }],
  }, signal);
  return { ok: true, data: result };
}

async function sha256Hex(buffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function idBytes(id) {
  const hex = id.replace(/-/g, '');
  return Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16)));
}

async function downloadOne(id, item, doc, signal) {
  let href = item.href;
  if (!href && item.selector) {
    const [{ result }] = await inDoc(doc, {
      func: (sel) => globalThis.__cretliExt.resolve(sel), args: [item.selector],
    }, signal);
    if (result?.error) return fail(result.error, 'Selector did not match exactly one link.');
    href = result.href;
  }
  // Every host is checked against the current server-approved list and Chrome grant.
  const fetched = await fetchDocument(href || '', {
    signal,
    isHostAllowed: async (host) => !(await checkDomain(host, signal)),
  });
  if (!fetched.ok) return fetched;
  const { bytes, mime, finalHost, name } = fetched;
  return streamFile(id, { bytes, mime, name, sourceHost: finalHost }, signal);
}

/** Streams one validated file to Cretli as download.begin / binary frames / download.end (docs section 3). */
async function streamFile(id, { bytes, mime, name, sourceHost }, signal) {
  if (signal.aborted || !ws || ws.readyState !== WebSocket.OPEN) return fail('E_CANCELLED', 'Cancelled.');
  sendJson({ type: 'download.begin', requestId: id, mime, size: bytes.length, name, sourceHost });
  const prefix = idBytes(id);
  for (let at = 0; at < bytes.length; at += FRAME) {
    if (signal.aborted || !ws || ws.readyState !== WebSocket.OPEN) return fail('E_CANCELLED', 'Cancelled.');
    const part = bytes.subarray(at, at + FRAME);
    const frame = new Uint8Array(16 + part.length);
    frame.set(prefix, 0);
    frame.set(part, 16);
    ws.send(frame);
  }
  sendJson({ type: 'download.end', requestId: id, sha256: await sha256Hex(bytes) });
  return null;
}

async function download(id, { tabId, items }, signal) {
  const doc = await validatedDocument(tabId, signal);
  if (doc.error) return doc.error;
  if (isSelfScope(doc.domain)) return fail('E_SELF_RESTRICTED', SELF_RESTRICTED_MESSAGE);
  await ensureContentScript(doc, signal);
  for (const item of items) {
    throwIfCancelled(signal);
    const problem = await downloadOne(id, item, doc, signal);
    if (problem) return problem;
  }
  return { ok: true, data: {} };
}

async function pageState({ tabId }, signal) {
  const access = await tabAccess(tabId, signal);
  if (access.error) return access.error;
  return { ok: true, data: { tabId: access.tab.id, url: access.tab.url || '', title: (access.tab.title || '').slice(0, 200) } };
}

async function pageRead({ tabId, mode, selector, viewport_only, offset, max_chars, max_nodes }, signal) {
  const doc = await validatedDocument(tabId, signal);
  if (doc.error) return doc.error;
  await ensureContentScript(doc, signal);
  const rendering = await ensureRendering(doc, signal);
  const [{ result }] = await inDoc(doc, {
    func: async (opts) => {
      const ext = globalThis.__cretliExt;
      let read = ext.pageRead(opts);
      // A virtual grid may mount its rows after the page shell has rendered.
      for (const delay of [150, 350, 700]) {
        if (!read.tables_pending) break;
        await new Promise((resolve) => setTimeout(resolve, delay));
        read = ext.pageRead(opts);
      }
      return read;
    },
    args: [{ mode, selector, viewport_only, offset, max_chars, max_nodes }],
  }, signal);
  if (result?.error) return fail(result.error, 'Page read failed.');
  if (rendering === false && result) result.rendering_stalled = true;
  return { ok: true, data: result || {} };
}

async function captureTab({ tabId, quality = 60 }, signal) {
  if (!Number.isInteger(tabId) || tabId <= 0) return fail('E_NO_TAB', 'Tab not found.');
  const access = await tabAccess(tabId, signal);
  if (access.error) return access.error;
  if (!access.tab.active) return fail('E_TAB_NOT_ACTIVE', 'Use chrome_ext_focus to activate this agent tab.');
  const gesture = await awaitAbortable(chrome.storage.session.get(gestureKey(tabId)), signal, () => !!ws && ws.readyState === WebSocket.OPEN);
  const gestureRecord = gesture?.[gestureKey(tabId)];
  if (!gestureRecord) return fail('E_CAPTURE_NEEDS_GESTURE', 'Ask the user to click the Cretli icon on this tab, then retry.');
  if (!Number.isInteger(quality) || quality < 30 || quality > 90) return fail('E_INVALID_ARGS', 'quality must be an integer from 30 to 90.');
  if (Date.now() - lastCaptureAt < CAPTURE_INTERVAL_MS) return fail('E_LIMIT', 'Wait at least one second between screenshots.');
  lastCaptureAt = Date.now();
  const initialUrl = access.tab.url;
  const windowId = access.tab.windowId;
  const sameActiveTab = async () => {
    const [current, active, isAgentTab] = await Promise.all([
      chrome.tabs.get(tabId).catch(() => null),
      chrome.tabs.query({ active: true, windowId }).then((rows) => rows[0] || null),
      agentTabs.has(tabId),
    ]);
    return isAgentTab && current?.id === tabId && current.active === true && current.windowId === windowId
      && current.url === initialUrl && active?.id === tabId;
  };
  if (!(await sameActiveTab())) return fail('E_TAB_NOT_ACTIVE', 'Use chrome_ext_focus to activate this agent tab.');
  const doc = await validatedDocument(tabId, signal, { glow: false });
  if (doc.error) return doc.error;
  // The agent cursor and its label never appear in a screenshot.
  await hideAgentCursor(doc, signal);
  throwIfCancelled(signal);
  const epochAtStart = captureEpoch(tabId);
  const activationAtStart = activationSequences.get(windowId) || 0;
  let url;
  try { url = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 90 }); }
  catch (error) {
    const message = String(error?.message || error);
    if (/permission|activeTab|active tab/i.test(message)) return fail('E_CAPTURE_NEEDS_GESTURE', 'Ask the user to click the Cretli icon on this tab, then retry.');
    if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|rate limit/i.test(message)) return fail('E_LIMIT', 'Wait at least one second between screenshots.');
    return fail('E_INTERNAL', 'Screenshot capture failed.');
  }
  if ((activationSequences.get(windowId) || 0) !== activationAtStart || !(await sameActiveTab())) return fail('E_TAB_NOT_ACTIVE', 'Use chrome_ext_focus to activate this agent tab.');
  const currentGesture = await chrome.storage.session.get(gestureKey(tabId));
  if (captureEpoch(tabId) !== epochAtStart || !currentGesture?.[gestureKey(tabId)]) {
    return fail('E_CAPTURE_NEEDS_GESTURE', 'Ask the user to click the Cretli icon on this tab, then retry.');
  }
  throwIfCancelled(signal);
  const captureBlob = await (await fetch(url)).blob();
  const bitmap = await createImageBitmap(captureBlob);
  let width = Math.min(bitmap.width, MAX_SCREENSHOT_WIDTH);
  let height = Math.max(1, Math.round(bitmap.height * width / bitmap.width));
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  try {
    for (let scalePass = 0; scalePass < 8; scalePass += 1) {
      canvas.width = width;
      canvas.height = height;
      context.drawImage(bitmap, 0, 0, width, height);
      const qualities = [];
      for (let q = quality; q > 30; q -= 10) qualities.push(q);
      qualities.push(30);
      for (const q of qualities) {
        const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: q / 100 });
        if (blob.size <= MAX_SCREENSHOT_BYTES) {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          let binary = '';
          for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return { ok: true, data: { data: btoa(binary), mimeType: 'image/jpeg', width, height, size: blob.size } };
        }
      }
      width = Math.floor(width * 0.8);
      height = Math.max(1, Math.round(bitmap.height * width / bitmap.width));
    }
    return fail('E_LIMIT', 'Screenshot could not be reduced below the size limit.');
  } finally {
    bitmap.close();
  }
}

// --- Agent cursor (docs section 5): visible pointer, outline and label before an action ---
const CURSOR_ACTIONS = Object.freeze({ click: 'click', fill: 'fill', typeText: 'type', uploadFiles: 'upload' });

/**
 * Glides the agent cursor to the target and waits for it (at most 1000 ms) before the
 * action runs. Pinned to the validated document so a navigation fails the command
 * without painting into another host, and a stop or cancel aborts before the action.
 */
async function showAgentCursor(doc, action, target, signal) {
  const [probe] = await inDoc(doc, { func: (opts) => globalThis.__cretliExt?.targetRect?.(opts) || null, args: [target] }, signal);
  const found = probe?.result;
  // An unresolvable target ends in the action's own error; nothing is painted for it.
  if (!found || found.error) return;
  await inDoc(doc, {
    func: paintAgentCursor,
    args: [{ action: 'show', rect: found.rect || null, label: AGENT_CURSOR_LABELS[action] || '', rgb: GLOW_COLOR, moveMs: AGENT_CURSOR_MOVE_MS, click: action === 'click', motion: 'full' }],
  }, signal);
  return found;
}

/** Removes the cursor and its label from the validated document, e.g. before a screenshot. */
async function hideAgentCursor(doc, signal) {
  await inDoc(doc, { func: paintAgentCursor, args: [{ action: 'hide' }] }, signal);
}

/** Runs in the page: false when it produces no animation frames (background or covered window). */
function probeFrames(resuming = false, timeout = 500) {
  if (!resuming && document.visibilityState !== 'visible') return false;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeout);
    const ready = () => { clearTimeout(timer); resolve(true); };
    // A resumed dialog can schedule its controls during the first frame.
    requestAnimationFrame(() => resuming ? requestAnimationFrame(ready) : ready());
  });
}

async function framesReady(doc, signal, resuming, timeout = 500) {
  const [probe] = await inDoc(doc, { func: probeFrames, args: [resuming, timeout] }, signal);
  return probe?.result === true;
}

// Recheck even a retained debugger session after the display goes to sleep.
async function ensureRendering(doc, signal) {
  if (!(await advanced?.canKeepRendering?.())) return;
  const { tabId } = doc;
  const kept = advanced.isKeptRendering(tabId);
  if (!kept && await framesReady(doc, signal, false)) return true;
  if (await advanced.keepRendering(tabId) && await framesReady(doc, signal, !kept, kept ? 1200 : 500)) return true;
  return recoverFrames(doc, signal);
}

async function recoverFrames(doc, signal) {
  throwIfCancelled(signal);
  return await advanced.keepRendering(doc.tabId, true) && await framesReady(doc, signal, true, 2300);
}

let clickSequence = 0;
async function interactCommand(tabId, method, payload, signal) {
  const doc = await validatedDocument(tabId, signal, { requireInteract: true });
  if (doc.error) return doc.error;
  const navOnly = isSelfScope(doc.domain);
  if (navOnly && ['fill', 'typeText', 'uploadFiles'].includes(method)) return fail('E_SELF_RESTRICTED', SELF_RESTRICTED_MESSAGE);
  await ensureContentScript(doc, signal);
  const rendering = await ensureRendering(doc, signal);
  if (method === 'click' && rendering === false) {
    return fail('E_NOT_CLICKABLE', 'Page rendering stalled.', { reason: 'rendering_stalled' });
  }
  let cursorTarget;
  if (CURSOR_ACTIONS[method]) {
    cursorTarget = await showAgentCursor(doc, CURSOR_ACTIONS[method], { selector: payload.selector, ref: payload.ref }, signal);
  }
  const recent = CURSOR_ACTIONS[method] ? { at: Date.now(), url: doc.tab.url || '', observed: false } : null;
  if (recent) interactionNavigations.set(tabId, recent);
  try {
    const checkId = method === 'click' && !navOnly ? ++clickSequence : null;
    const nativeButton = !!(checkId && cursorTarget?.button && await advanced?.canKeepRendering?.());
    const options = { ...payload, navOnly };
    if (method === 'click') Object.assign(options, { checkId, nativeButton });
    const perform = async (hoverOnly = false, hoverRef) => {
      if (nativeButton) {
        // A retained tab may only render once per second. It already resumed above.
        const kept = advanced.isKeptRendering(tabId);
        if (!await framesReady(doc, signal, !kept, kept ? 1200 : 500) && !await recoverFrames(doc, signal)) {
          return { error: 'E_NOT_CLICKABLE', reason: 'rendering_stalled' };
        }
        Object.assign(options, { hoverOnly, hoverRef });
      }
      const [{ result }] = await inDoc(doc, {
        func: (m, opts) => globalThis.__cretliExt[m](opts),
        args: [method, options],
      }, signal);
      return result;
    };
    const result = nativeButton ? await advanced.clickButton(doc, perform, signal) : await perform();
    if (result?.error) {
      if (recent && interactionNavigations.get(tabId) === recent) interactionNavigations.delete(tabId);
      return fail(result.error, 'Element interaction failed.', { reason: result.reason, hit_tag: result.hit_tag });
    }
    if (checkId && result?.observing) {
      delete result.observing;
      result.input = nativeButton ? 'debugger' : 'synthetic';
      await awaitAbortable(new Promise((resolve) => setTimeout(resolve, 300)), signal, isConnected);
      try {
        const [check] = await inDoc(doc, { func: (id) => globalThis.__cretliExt.clickEffect(id), args: [checkId] }, signal);
        if (check.result?.effect) Object.assign(result, check.result);
        else result.effect = check.result || 'unknown';
      } catch {
        throwIfCancelled(signal);
        result.effect = recent.observed ? 'navigation' : 'unknown';
      }
    }
    return { ok: true, data: result || {} };
  } catch (err) {
    if (recent && interactionNavigations.get(tabId) === recent) interactionNavigations.delete(tabId);
    throw err;
  }
}

async function runUploadAndVerify(doc, tabId, method, payload, signal) {
  await showAgentCursor(doc, 'upload', { selector: payload.selector }, signal);
  const recent = { at: Date.now(), url: doc.tab.url || '', observed: false };
  interactionNavigations.set(tabId, recent);
  const verify = payload.verify !== false;
  let swNetworkSeen = false;
  let onBeforeRequest = null;
  if (verify && chrome.webRequest?.onBeforeRequest) {
    const granted = await chrome.permissions?.contains?.({ permissions: ['webRequest'] }).catch(() => false);
    if (granted) {
      onBeforeRequest = () => { swNetworkSeen = true; };
      try {
        chrome.webRequest.onBeforeRequest.addListener(onBeforeRequest, { urls: ['<all_urls>'], tabId });
      } catch {
        onBeforeRequest = null;
      }
    }
  }
  try {
    const [{ result }] = await inDoc(doc, {
      func: (m, opts) => globalThis.__cretliExt[m](opts),
      args: [method, payload],
    }, signal);
    if (result?.error) {
      if (interactionNavigations.get(tabId) === recent) interactionNavigations.delete(tabId);
      return fail(result.error, 'Element interaction failed.', result.error === 'E_INTERNAL' ? { reason: 'upload_session_lost' } : {});
    }
    if (!verify) {
      return {
        ok: true,
        data: {
          uploaded: result?.uploaded || 0,
          selector: result?.selector || payload.selector || '',
          ...(result?.dropSelector ? { dropSelector: result.dropSelector } : {}),
          observed: false,
        },
      };
    }
    const net = Boolean(result?.networkSeen || swNetworkSeen);
    const dom = Boolean(result?.domChanged);
    if (!net && !dom) {
      if (interactionNavigations.get(tabId) === recent) interactionNavigations.delete(tabId);
      return fail('E_UPLOAD_NOT_OBSERVED', 'No network or DOM reaction was observed after uploading the file.');
    }
    return {
      ok: true,
      data: {
        uploaded: result?.uploaded || 0,
        selector: result?.selector || payload.selector || '',
        ...(result?.dropSelector ? { dropSelector: result.dropSelector } : {}),
        observed: true,
        observedBy: net && dom ? 'both' : net ? 'network' : 'dom',
      },
    };
  } catch (err) {
    if (interactionNavigations.get(tabId) === recent) interactionNavigations.delete(tabId);
    throw err;
  } finally {
    if (onBeforeRequest) {
      try { chrome.webRequest.onBeforeRequest.removeListener(onBeforeRequest); } catch { /* ignore */ }
    }
  }
}

/** Play-like consoles create the file input only after the "Upload" button is clicked: poll briefly for it. */
const UPLOAD_INPUT_WAIT_MS = 4000;
const UPLOAD_INPUT_POLL_MS = 400;

async function withLateInput(doc, signal, attempt) {
  const deadline = Date.now() + UPLOAD_INPUT_WAIT_MS;
  for (;;) {
    const outcome = await attempt();
    const missing = outcome?.ok === false && outcome.error?.code === 'E_SELECTOR';
    if (!missing || Date.now() >= deadline) return outcome;
    await awaitAbortable(new Promise((resolve) => setTimeout(resolve, UPLOAD_INPUT_POLL_MS)), signal, isConnected);
    throwIfCancelled(signal);
  }
}

async function uploadFilesCommand(args, signal) {
  const doc = await validatedDocument(args.tabId, signal, { requireInteract: true });
  if (doc.error) return doc.error;
  if (isSelfScope(doc.domain)) return fail('E_SELF_RESTRICTED', SELF_RESTRICTED_MESSAGE);
  await ensureContentScript(doc, signal);
  return withLateInput(doc, signal, () => runUploadAndVerify(doc, args.tabId, 'uploadFiles', args, signal));
}

async function uploadBeginCommand(args, signal) {
  const doc = await validatedDocument(args.tabId, signal, { requireInteract: true });
  if (doc.error) return doc.error;
  if (isSelfScope(doc.domain)) return fail('E_SELF_RESTRICTED', SELF_RESTRICTED_MESSAGE);
  await ensureContentScript(doc, signal);
  return withLateInput(doc, signal, async () => {
    const [{ result }] = await inDoc(doc, {
      func: (opts) => globalThis.__cretliExt.uploadBegin(opts),
      args: [args],
    }, signal);
    if (result?.error) return fail(result.error, 'Upload initialization failed.', result.error === 'E_INTERNAL' ? { reason: 'upload_session_lost' } : {});
    return { ok: true, data: result || {} };
  });
}

async function uploadChunkCommand(args, signal) {
  const doc = await validatedDocument(args.tabId, signal, { requireInteract: true });
  if (doc.error) return doc.error;
  if (isSelfScope(doc.domain)) return fail('E_SELF_RESTRICTED', SELF_RESTRICTED_MESSAGE);
  const [{ result }] = await inDoc(doc, {
    func: (opts) => (globalThis.__cretliExt?.uploadChunk ? globalThis.__cretliExt.uploadChunk(opts) : { error: 'E_INTERNAL' }),
    args: [args],
  }, signal);
  if (result?.error) return fail(result.error, 'Upload chunk failed.', result.error === 'E_INTERNAL' ? { reason: 'upload_session_lost' } : {});
  return { ok: true, data: result || {} };
}

async function uploadCommitCommand(args, signal) {
  const doc = await validatedDocument(args.tabId, signal, { requireInteract: true });
  if (doc.error) return doc.error;
  if (isSelfScope(doc.domain)) return fail('E_SELF_RESTRICTED', SELF_RESTRICTED_MESSAGE);
  return runUploadAndVerify(doc, args.tabId, 'uploadCommit', args, signal);
}

async function uploadAbortCommand(args, signal) {
  const doc = await validatedDocument(args.tabId, signal, { requireInteract: true });
  if (doc.error) return { ok: true, data: { aborted: false } };
  if (isSelfScope(doc.domain)) return fail('E_SELF_RESTRICTED', SELF_RESTRICTED_MESSAGE);
  const [{ result }] = await inDoc(doc, {
    func: (opts) => (globalThis.__cretliExt?.uploadAbort ? globalThis.__cretliExt.uploadAbort(opts) : { aborted: false }),
    args: [args],
  }, signal);
  return { ok: true, data: result || { aborted: false } };
}

// --- wait_for (docs section 4): selector/text appears or disappears, or the tab finishes navigating ---
// The worker polls instead of leaving an observer in the page: every wait is a short
// executeScript check, so a cancel or user stop ends it at the next await; the poll and
// deadline timers and the tabs.onUpdated listener are removed in the finally block.
// Needs an approved domain only.
//
// Every selector/text round is pinned to one main-frame document (see waitRound): the
// document's own URL is validated against the approved list before anything runs in it,
// the check and any content-script re-injection target that documentId only, and the
// result counts only when it comes from that document and a post-probe check confirms
// the tab is still on that approved host and the top frame still has the same documentId.
// A tab that moved to a host that is not approved ends the command with that host's error
// (fail closed), never with a result; a move to another document on the same approved host
// discards the stale probe and continues polling within timeout_ms.
const WAIT_DEFAULT_MS = 10_000;
const WAIT_MIN_MS = 1_000;
const WAIT_MAX_MS = 60_000;
const WAIT_POLL_MS = 250;
const WAIT_GLOW_REFRESH_MS = 3_000;
const WAIT_TIMED_OUT = Symbol('wait-timed-out');
const WAIT_PENDING = Object.freeze({ pending: true });

/** One wait_for check: `{ result, documentId }`, `{ error }` (a fail()) or WAIT_PENDING (undecided, poll again). */
async function waitRound(tabId, condition, signal) {
  const before = await tabAccess(tabId, signal, { glow: false });
  if (before.error) return { error: before.error };
  const doc = await readTopDocument(tabId, signal);
  if (!doc) return WAIT_PENDING;
  // The document that would be read must itself be on an approved host.
  const denied = await checkDomain(doc.domain, signal);
  if (denied) return { error: denied };
  if (doc.domain !== before.domain) return WAIT_PENDING; // another approved host: validate it next round
  const check = (opts) => (globalThis.__cretliExt?.waitCheck ? globalThis.__cretliExt.waitCheck(opts) : { missing: true });
  let probe;
  try {
    await ensureRendering(doc, signal);
    [probe] = await inDoc(doc, { func: check, args: [condition] }, signal);
    if (probe?.result?.missing) {
      // A fresh document after a navigation: inject into the validated document only.
      await inDoc(doc, { files: ['page-read.js', 'content-script.js'] }, signal);
      [probe] = await inDoc(doc, { func: check, args: [condition] }, signal);
    }
  } catch (err) {
    if (signal?.aborted || !isConnected()) throw err;
    return WAIT_PENDING; // the validated document is gone (navigation): Chrome refused to run in another one
  }
  if (probe?.documentId !== doc.documentId) return WAIT_PENDING;
  const after = await tabAccess(tabId, signal, { glow: false });
  if (after.error) return { error: after.error };
  if (after.domain !== doc.domain) return WAIT_PENDING;
  // Confirm the top frame is still the probed document on an approved host so a
  // same-host navigation cannot let a stale positive result pass.
  const current = await readTopDocument(tabId, signal);
  if (!current) return WAIT_PENDING;
  const afterDenied = await checkDomain(current.domain, signal);
  if (afterDenied) return { error: afterDenied };
  if (current.documentId !== doc.documentId || current.domain !== doc.domain) return WAIT_PENDING;
  return { result: probe?.result || null, documentId: doc.documentId };
}

async function waitFor(args, signal) {
  const { tabId, selector, text, navigation } = args;
  const gone = args.gone === true;
  const timeoutMs = args.timeout_ms === undefined ? WAIT_DEFAULT_MS : args.timeout_ms;
  if (!Number.isInteger(timeoutMs) || timeoutMs < WAIT_MIN_MS || timeoutMs > WAIT_MAX_MS) {
    return fail('E_INVALID_ARGS', 'timeout_ms must be an integer from 1000 to 60000.');
  }
  const conditions = [typeof selector === 'string' && selector.trim() ? 'selector' : '', typeof text === 'string' && text.trim() ? 'text' : '', navigation === true ? 'navigation' : ''].filter(Boolean);
  if (conditions.length !== 1 || (gone && conditions[0] === 'navigation')) return fail('E_INVALID_ARGS', 'Pass exactly one of selector, text or navigation.');
  const condition = conditions[0];
  const access = await tabAccess(tabId, signal);
  if (access.error) return access.error;
  const started = Date.now();
  const deadline = started + timeoutMs;
  let lastGlowAt = started;
  let lastGlowDocId = '';
  const timedOut = () => fail('E_TIMEOUT', 'The wait condition was not met before timeout_ms.');
  let deadlineTimer = null;
  let pauseTimer = null;
  const deadlineReached = new Promise((resolve) => { deadlineTimer = setTimeout(() => resolve(WAIT_TIMED_OUT), timeoutMs); });
  // Every await is bounded by the deadline, so a slow probe never outlives timeout_ms.
  const bounded = (promise) => awaitAbortable(Promise.race([promise, deadlineReached]), signal, isConnected);
  // Also recognize navigation since the last successful interaction (up to 60 s).
  // Unrelated completed page loads never satisfy a fresh wait.
  const recent = interactionNavigations.get(tabId);
  const baseline = recent && started - recent.at <= INTERACTION_NAVIGATION_MS ? recent : null;
  if (recent && !baseline) interactionNavigations.delete(tabId);
  const startUrl = baseline?.url || access.tab.url || '';
  let navigationStarted = access.tab.status === 'loading' || baseline?.observed === true
    || Boolean(baseline && access.tab.url && access.tab.url !== startUrl);
  const onUpdated = (id, info) => {
    if (id === tabId && (info?.status === 'loading' || typeof info?.url === 'string')) navigationStarted = true;
  };
  if (condition === 'navigation') chrome.tabs.onUpdated.addListener(onUpdated);
  try {
    for (;;) {
      throwIfCancelled(signal);
      if (Date.now() >= deadline) return timedOut();
      if (condition === 'navigation') {
        const tab = await bounded(chrome.tabs.get(tabId).catch(() => null));
        throwIfCancelled(signal);
        if (tab === WAIT_TIMED_OUT) return timedOut();
        if (!tab) {
          await agentTabs.remove(tabId);
          return fail('E_NO_TAB', 'Tab not found.');
        }
        if (tab.status === 'loading' || (tab.url && tab.url !== startUrl)) navigationStarted = true;
        if (navigationStarted && tab.status === 'complete') {
          // The page it landed on must still be an approved host.
          const after = await bounded(tabAccess(tabId, signal));
          throwIfCancelled(signal);
          if (after === WAIT_TIMED_OUT || Date.now() > deadline) return timedOut();
          if (after.error) return after.error;
          if (interactionNavigations.get(tabId) === recent) interactionNavigations.delete(tabId);
          return { ok: true, data: { met: true, condition, navigated: true, elapsed_ms: Date.now() - started, url: after.tab.url || '', title: (after.tab.title || '').slice(0, 200) } };
        }
      } else {
        const round = await bounded(waitRound(tabId, condition === 'selector' ? { selector } : { text }, signal));
        throwIfCancelled(signal);
        if (round === WAIT_TIMED_OUT || Date.now() > deadline) return timedOut();
        if (round.error) return round.error;
        const result = round.result;
        if (result?.error) return fail(result.error, 'Wait condition failed.');
        if (typeof result?.present === 'boolean' && result.present !== gone) {
          return { ok: true, data: { met: true, condition, gone, elapsed_ms: Date.now() - started, ...(condition === 'selector' ? { matches: result.matches } : {}) } };
        }
        if (round.documentId) {
          const now = Date.now();
          if ((lastGlowDocId && round.documentId !== lastGlowDocId) || now - lastGlowAt >= WAIT_GLOW_REFRESH_MS) {
            lastGlowAt = now;
            void glow.touch(tabId);
          }
          lastGlowDocId = round.documentId;
        }
      }
      const left = deadline - Date.now();
      if (left <= 0) return timedOut();
      await awaitAbortable(new Promise((resolve) => { pauseTimer = setTimeout(resolve, Math.min(WAIT_POLL_MS, left)); }), signal, isConnected);
    }
  } finally {
    clearTimeout(deadlineTimer);
    clearTimeout(pauseTimer);
    if (condition === 'navigation') chrome.tabs.onUpdated.removeListener(onUpdated);
  }
}

// --- click with expect_download: true (blob: capture in the agent tab, docs sections 3 and 5) ---
// Never uses Chrome's download manager API: the page's own synthetic `<a download href="blob:">`
// activation is held back in the agent tab's main frame and its bytes are relayed
// by the content script; downloads in any other tab are never seen.
const blobCaptures = new Map(); // one-time token -> capture state
const DISARM_WAIT_MS = 2000;

function randomHex(size = 24) {
  return [...crypto.getRandomValues(new Uint8Array(size))].map((value) => value.toString(16).padStart(2, '0')).join('');
}

function isConnected() { return !!ws && ws.readyState === WebSocket.OPEN; }

function settleCapture(capture, outcome) {
  if (capture.outcome) return;
  capture.outcome = outcome;
  clearTimeout(capture.timer);
  capture.resolve(outcome);
}

/** The timeout covers the wait for the capture and every gap between transfer messages. */
function restartCaptureTimer(capture) {
  clearTimeout(capture.timer);
  if (!capture.outcome && capture.clicked) capture.timer = setTimeout(() => settleCapture(capture, { error: 'E_TIMEOUT' }), capture.timeoutMs);
}

const CAPTURE_MESSAGES = {
  E_DOWNLOAD_AMBIGUOUS: 'User interaction was detected in the agent tab; the download was left to Chrome.',
  E_TIMEOUT: 'No blob download was captured before the timeout.',
  E_TYPE: 'Only PDF and CSV documents are supported.',
  E_LIMIT: 'File or command size limit exceeded.',
};

async function disarmCapture(tabId, token, documentId) {
  if (!documentId) return;
  // The ISOLATED disarm also stops the MAIN hook through the private channel; the
  // MAIN hook keeps no global handle. Pinned to the armed documentId: if the tab
  // navigated away, Chrome refuses without touching the new document and both sides
  // have their own expiry timers.
  const steps = [
    () => chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] },
      func: (key) => globalThis.__cretliExt?.disarmDownload(key),
      args: [token],
    }),
  ].map((step) => Promise.resolve().then(step).catch(() => null));
  let timer;
  await Promise.race([Promise.all(steps), new Promise((resolve) => { timer = setTimeout(resolve, DISARM_WAIT_MS); })]);
  clearTimeout(timer);
}

async function clickDownload(id, args, signal) {
  const tabId = args.tabId;
  const timeoutMs = normalizeDownloadTimeout(args.download_timeout_ms);
  if (timeoutMs === null) return fail('E_INVALID_ARGS', 'download_timeout_ms must be an integer from 1000 to 60000.');
  const target = typeof args.ref === 'string' && args.ref ? { ref: args.ref } : { selector: args.selector };
  const doc = await validatedDocument(tabId, signal, { requireInteract: true });
  if (doc.error) return doc.error;
  if (isSelfScope(doc.domain)) return fail('E_SELF_RESTRICTED', SELF_RESTRICTED_MESSAGE);
  await ensureContentScript(doc, signal);
  if (await ensureRendering(doc, signal) === false) {
    return fail('E_NOT_CLICKABLE', 'Page rendering stalled.', { reason: 'rendering_stalled' });
  }
  // The cursor is shown before arming, so its own timing never overlaps the capture window.
  await showAgentCursor(doc, 'click', target, signal);
  const token = randomHex();
  // Only the MAIN hook and the ISOLATED link step ever see this name; the token stays
  // between the worker and the ISOLATED world (chrome.runtime messages).
  const handoffEvent = `cretli-handoff-${randomHex()}`;
  let resolve;
  const settled = new Promise((done) => { resolve = done; });
  const capture = {
    tabId, token, documentId: doc.documentId, receiver: createBlobReceiver(), outcome: null, resolve,
    timer: null, timeoutMs, clicked: false,
  };
  blobCaptures.set(token, capture);
  const failed = (code, extra) => fail(code, CAPTURE_MESSAGES[code] || 'Blob download capture failed.', extra);
  try {
    // ISOLATED first: trusted-event listeners are live before the MAIN hook exists.
    const [isolated] = await inDoc(doc, {
      func: (opts) => globalThis.__cretliExt.armDownload(opts),
      args: [{ token, maxBytes: BLOB_MAX_BYTES, chunkBytes: BLOB_CHUNK_BYTES, expireMs: timeoutMs + 5000 }],
    }, signal);
    if (isolated?.result?.armed !== true) return fail('E_INTERNAL', 'Could not arm the download capture.');
    const [main] = await inDoc(doc, {
      world: 'MAIN', func: installBlobDownloadHook,
      args: [{ handoffEvent, maxBlobs: BLOB_MAX_COUNT, maxBytes: BLOB_MAX_BYTES, expireMs: timeoutMs + 5000 }],
    }, signal);
    if (main?.result?.ok !== true) return fail('E_INTERNAL', 'Could not arm the download capture.');
    const [link] = await inDoc(doc, { func: (opts) => globalThis.__cretliExt.linkDownload(opts), args: [{ token, handoffEvent }] }, signal);
    if (link?.result?.linked !== true) return fail('E_INTERNAL', 'Could not arm the download capture.');
    // Re-validate after the awaits: still an agent tab on the same approved, interactive host.
    const armed = await tabAccess(tabId, signal);
    if (armed.error) return armed.error;
    if (armed.domain !== doc.domain || !canInteract(armed.domain)) return fail('E_DOMAIN_NOT_ALLOWED', 'The agent tab left the approved host.');
    if (capture.outcome) return failed(capture.outcome.error || 'E_INTERNAL');
    // Transfer messages may overtake the executeScript reply, so accept them from here on.
    capture.clicked = true;
    const [clickResult] = await inDoc(doc, { func: (opts) => globalThis.__cretliExt.downloadClick(opts), args: [{ token, ...target }] }, signal);
    const clicked = clickResult?.result;
    if (clicked?.error) return fail(clicked.error, 'Element interaction failed.', { reason: clicked.reason });
    if (clicked?.clicked !== true) return fail('E_INTERNAL', 'Element interaction failed.');
    restartCaptureTimer(capture);
    const outcome = await awaitAbortable(settled, signal, isConnected);
    throwIfCancelled(signal);
    if (outcome.error) return failed(outcome.error, { clicked: true });
    const { bytes, mime, filename } = outcome.file;
    const invalid = validateCapturedDocument(bytes, mime);
    if (invalid) return failed(invalid, { clicked: true });
    const after = await tabAccess(tabId, signal);
    if (after.error) return after.error;
    if (after.domain !== doc.domain) return fail('E_DOMAIN_NOT_ALLOWED', 'The agent tab left the approved host.', { clicked: true });
    // sourceHost is the approved host of the agent tab (the Blob has no network origin).
    const problem = await streamFile(id, { bytes, mime, name: filename, sourceHost: doc.domain }, signal);
    if (problem) return problem;
    return { ok: true, data: { ...clicked, clicked: true } };
  } finally {
    blobCaptures.delete(token);
    settleCapture(capture, { error: 'E_CANCELLED' });
    await disarmCapture(tabId, token, doc.documentId);
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (typeof message?.type !== 'string' || !message.type.startsWith('cretli.blob.')) return false;
  const capture = typeof message.token === 'string' ? blobCaptures.get(message.token) : null;
  // Only the main frame of the armed document in the agent tab may feed a capture.
  if (!capture || capture.outcome || sender?.id !== chrome.runtime.id || sender?.tab?.id !== capture.tabId
    || sender?.frameId !== 0 || (capture.documentId && sender?.documentId !== capture.documentId)) {
    reply({ ok: false });
    return false;
  }
  let step;
  if (message.type === 'cretli.blob.error') step = { ok: false, code: BLOB_PAGE_ERRORS.includes(message.code) ? message.code : 'E_INTERNAL' };
  else if (!capture.clicked) {
    // Bytes before the agent click cannot belong to it; ignore them without ending the command.
    reply({ ok: false });
    return false;
  } else if (message.type === 'cretli.blob.begin') step = capture.receiver.begin(message);
  else if (message.type === 'cretli.blob.chunk') step = capture.receiver.chunk(message);
  else if (message.type === 'cretli.blob.end') step = capture.receiver.end();
  else step = { ok: false, code: 'E_INTERNAL' };
  if (!step.ok) settleCapture(capture, { error: step.code });
  else if (step.file) settleCapture(capture, { file: step.file });
  else restartCaptureTimer(capture);
  reply({ ok: step.ok });
  return false;
});

async function captureDiagnostics(name, { tabId, duration_ms = 5000 }, signal) {
  if (!Number.isInteger(duration_ms) || duration_ms < 1000 || duration_ms > 30000) return fail('E_INVALID_ARGS', 'Invalid duration.');
  const doc = await validatedDocument(tabId, signal);
  if (doc.error) return doc.error;
  if (name === 'network_capture' && !(await awaitAbortable(chrome.permissions.contains({ permissions: ['webRequest'] }), signal, isConnected))) {
    return fail('E_OPTIONAL_PERMISSION', 'Grant webRequest in the extension popup.');
  }
  throwIfCancelled(signal);
  const token = crypto.randomUUID();
  const func = name === 'console_capture' ? consoleCapture : perfCapture;
  const details = (action) => ({ func, args: [action, token, duration_ms], ...(name === 'console_capture' ? { world: 'MAIN' } : {}) });
  let network;
  let timer;
  let navigation = false;
  let wake;
  const interrupted = new Promise((resolve) => { wake = resolve; });
  const invalidate = () => { navigation = true; network?.stop(); wake(); };
  const onUpdated = (id, change) => { if (id === tabId && (change.url || change.status === 'loading')) invalidate(); };
  const onAbort = () => { network?.stop(); };
  const windowStart = Date.now();
  let windowEnd;
  signal?.addEventListener('abort', onAbort, { once: true });
  chrome.tabs.onUpdated.addListener(onUpdated);
  try {
    if (name === 'network_capture') network = startNetworkCapture(chrome.webRequest, tabId, { documentId: doc.documentId, onInvalidated: invalidate });
    // Await installation before observing cancellation, so cleanup cannot overtake the hook.
    else await inDoc(doc, details('start'));
    throwIfCancelled(signal);
    await awaitAbortable(Promise.race([interrupted, new Promise((resolve) => { timer = setTimeout(() => { windowEnd = Date.now(); network?.stop(); resolve(); }, duration_ms); })]), signal, isConnected);
    const current = await validatedDocument(tabId, signal);
    if (current.error) return current.error;
    if (navigation || current.documentId !== doc.documentId) return fail('E_NO_TAB', 'Document changed during diagnostics.');
    if (network) {
      network.stop();
      const [{ result: sizes }] = await inDoc(doc, { func: resourceSizes, args: [network.requests(), windowStart, windowEnd] }, signal);
      return { ok: true, data: network.result(sizes) };
    }
    const [{ result }] = await inDoc(doc, details('finish'), signal);
    if (!result) return fail('E_INTERNAL', 'Measurement unavailable.');
    return { ok: true, data: result };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    network?.stop();
    if (!network && name !== 'network_capture') {
      // Stop/error cleanup targets the original validated document even after navigation.
      await inDoc(doc, details('finish')).catch(() => {});
    }
  }
}

async function runCommand(message) {
  const controller = new AbortController();
  running.set(message.id, controller);
  let outcome;
  try {
    if (message.name !== 'cancel' && (await isAgentStopped())) outcome = fail('E_STOPPED_BY_USER', STOPPED_MESSAGE);
    else if (message.name === 'human_login') {
      const { tabId, origin, username, password } = message.args;
      const doc = await validatedDocument(tabId, controller.signal, { requireInteract: true });
      if (doc.error || !doc.tab.active || isSelfScope(doc.domain) || new URL(doc.tab.url).origin !== origin) {
        outcome = fail('E_PERMISSION_DENIED', 'Login tab changed.');
      } else {
        const [entry] = await inDoc(doc, { world: 'ISOLATED', func: fillHumanLogin,
          args: [{ origin, username, password }] }, controller.signal);
        outcome = { ok: true, data: { filled: entry.result === true } };
      }
    }
    else if (message.name === 'open_url') outcome = await openUrl(message.args || {}, controller.signal);
    else if (message.name === 'list_tabs') outcome = await listTabs(controller.signal);
    else if (message.name === 'focus_tab') outcome = await focusTab(message.args || {}, controller.signal);
    else if (message.name === 'close_tab') outcome = await closeTab(message.args || {}, controller.signal);
    else if (message.name === 'page_state') outcome = await pageState(message.args || {}, controller.signal);
    else if (message.name === 'page_read') outcome = await pageRead(message.args || {}, controller.signal);
    else if (message.name === 'capture_tab') outcome = await captureTab(message.args || {}, controller.signal);
    else if (message.name === 'list_documents') outcome = await listDocuments(message.args || {}, controller.signal);
    else if (message.name === 'list_elements') outcome = await interactCommand(message.args?.tabId, 'listElements', message.args || {}, controller.signal);
    else if (message.name === 'fill') outcome = await interactCommand(message.args?.tabId, 'fill', message.args || {}, controller.signal);
    else if (message.name === 'click' && message.args?.expect_download === true) outcome = await clickDownload(message.id, message.args, controller.signal);
    else if (message.name === 'click') outcome = await interactCommand(message.args?.tabId, 'click', message.args || {}, controller.signal);
    else if (message.name === 'type_text') outcome = await interactCommand(message.args?.tabId, 'typeText', message.args || {}, controller.signal);
    else if (message.name === 'scroll') outcome = await interactCommand(message.args?.tabId, 'scrollPage', message.args || {}, controller.signal);
    else if (message.name === 'emulate_device') {
      const result = await advanced?.emulate(message.args || {}, controller.signal);
      outcome = result?.error ? fail(result.error, 'Device emulation failed.') : { ok: true, data: result || {} };
    }
    else if (message.name === 'record_session' || message.name === 'diagnostics_session' || message.name === 'profile_session') {
      const result = await advanced?.session(message.args || {}, controller.signal);
      if (result?.error) outcome = fail(result.error, 'Background session failed.');
      else if (result?.file) {
        const problem = await streamFile(message.id, result.file, controller.signal);
        const { file: _file, ...data } = result;
        outcome = problem || { ok: true, data };
      } else outcome = { ok: true, data: result || {} };
    }
    else if (['console_capture', 'network_capture', 'perf_metrics'].includes(message.name)) outcome = await captureDiagnostics(message.name, message.args || {}, controller.signal);
    else if (message.name === 'wait_for') outcome = await waitFor(message.args || {}, controller.signal);
    else if (message.name === 'upload_files') outcome = await uploadFilesCommand(message.args || {}, controller.signal);
    else if (message.name === 'upload_begin') outcome = await uploadBeginCommand(message.args || {}, controller.signal);
    else if (message.name === 'upload_chunk') outcome = await uploadChunkCommand(message.args || {}, controller.signal);
    else if (message.name === 'upload_commit') outcome = await uploadCommitCommand(message.args || {}, controller.signal);
    else if (message.name === 'upload_abort') outcome = await uploadAbortCommand(message.args || {}, controller.signal);
    else if (message.name === 'download') outcome = await download(message.id, message.args || {}, controller.signal);
    else if (message.name === 'cancel') {
      running.get(message.args?.targetId)?.abort();
      outcome = { ok: true, data: {} };
    } else outcome = fail('E_INTERNAL', 'Unknown command.');
  } catch (err) {
    outcome = controller.signal.aborted ? fail('E_CANCELLED', 'Cancelled.') : fail('E_INTERNAL', String(err?.message || err).slice(0, 200), { reason: internalReason(err) });
  } finally {
    // A user stop wins over whatever the aborted command returned or threw.
    if (controller.signal.aborted && controller.signal.reason === STOP_REASON) outcome = fail('E_STOPPED_BY_USER', STOPPED_MESSAGE);
    // Whatever the outcome, end the request before the controller leaves `running`.
    controller.abort();
    running.delete(message.id);
  }
  sendJson({ type: 'result', id: message.id, ...outcome });
}

// A chat grant is bound to the authenticated socket and never written to storage.
let sessionOrigin = '';
let suggestedOrigin = '';
function clearChatOrigin() {
  if (sessionOrigin && getSelfOrigin() === sessionOrigin) setSelfOrigin('');
  sessionOrigin = '';
  suggestedOrigin = '';
}

async function applyChatOrigin(origin, socket) {
  if (!authed || !socket || !origin || normalizeSelfOrigin(origin) !== origin || getSelfOrigin()) return;
  const granted = await hasHostAccess(origin).catch(() => false);
  if (await isAgentStopped() || ws !== socket || !authed || getSelfOrigin()) return;
  if (granted) {
    setSelfOrigin(origin);
    sessionOrigin = origin;
    suggestedOrigin = '';
  } else {
    // Only the popup can request additional Chrome permissions.
    suggestedOrigin = origin;
  }
}

async function onMessage(event) {
  const socket = ws;
  if (typeof event.data !== 'string') return;
  let message;
  try { message = JSON.parse(event.data); } catch { return; }
  await selfOriginReady;
  if (message.type === 'chat.selfOrigin') {
    await applyChatOrigin(message.origin, socket);
  } else if (message.type === 'diagnostics' && message.enabled !== true) {
    await advanced?.cancelAll('E_DEBUG_DISABLED');
  } else if (message.type === 'paired') {
    await store.set({ installId: message.installId, token: message.token });
  } else if (message.type === 'authed' || message.type === 'domains') {
    // A fresh connection is a cheap moment to look for a release (at most every 10 minutes).
    if (message.type === 'authed' && Date.now() - lastUpdateCheck > 10 * 60_000) refreshUpdate().catch(() => {});
    if (advanced && (message.diagnosticsEnabled !== true || (message.allowed && (allowed.some((host) => !message.allowed.includes(host)) || interact.some((host) => !(message.interact || []).includes(host)))))) void advanced.cancelAll('E_PERMISSION_DENIED');
    authed = true;
    attempt = 0;
    allowed = message.allowed || [];
    interact = message.interact || [];
    pending = (message.pending || []).map((item) => item.domain);
    await store.set({ allowed, interact, pending });
    finishPairing();
    // Report the user stop without holding up the inbound message queue.
    if (message.type === 'authed') void reconcileStopWithServer(message.stopped === true).catch(() => {});
  } else if (message.type === 'cmd') {
    runCommand(message);
  }
  broadcastStatus();
}

async function connect(firstMessage) {
  if (pairing && !firstMessage) return;
  clearTimeout(reconnectTimer);
  if (ws && ws.readyState <= WebSocket.OPEN) return;
  const generation = connectionGeneration;
  const { serverUrl, installId, token, killed } = await store.get(['serverUrl', 'installId', 'token', 'killed']);
  // Storage reads yield: a newer pairing or keepalive may already own a socket.
  if (generation !== connectionGeneration || (ws && ws.readyState <= WebSocket.OPEN)) return;
  if (killed) return;
  const hello = firstMessage || (installId && token ? { type: 'auth', installId, token } : null);
  if (!hello) return;
  const url = serverUrl || DEFAULT_URL;
  const socket = new WebSocket(url);
  clearChatOrigin();
  ws = socket;
  authed = false;
  socket.onopen = () => { if (ws === socket) sendJson(hello); };
  // Save the pairing token before processing the following authenticated frame.
  let inbound = Promise.resolve();
  socket.onmessage = (event) => {
    inbound = inbound.then(() => { if (ws === socket) return onMessage(event); }).catch(() => {
      if (ws !== socket) return;
      disconnect('Cannot save the pairing state. Reload the extension and try again.');
      broadcastStatus();
    });
    return inbound;
  };
  bindSocketLifecycle(socket, { running, onClosed: (event) => {
    if (ws !== socket) return;
    void advanced?.cancelAll('E_DISCONNECTED');
    clearChatOrigin();
    ws = null;
    authed = false;
    finishPairing(closeMessage(event, url));
    broadcastStatus();
    // Pairing codes are single-use. A failed attempt requires a fresh user action.
    if (hello.type === 'pair') return;
    const delay = event.code === 4403 ? 60000 : BACKOFF[Math.min(attempt, BACKOFF.length - 1)];
    attempt += 1;
    reconnectTimer = setTimeout(() => connect(), delay);
  } });
}

function disconnect(pairingError = 'Pairing cancelled.') {
  clearChatOrigin();
  void advanced?.cancelAll('E_DISCONNECTED');
  connectionGeneration += 1;
  clearTimeout(reconnectTimer);
  abortAll(running);
  if (ws) {
    ws.onclose = null;
    ws.onerror = null;
    ws.onmessage = null;
    ws.close(1000);
    ws = null;
  }
  authed = false;
  if (pairAttempt) finishPairing(pairingError);
}

const STATE_READ_WARNING = 'Nie udało się odczytać stanu rozszerzenia z pamięci przeglądarki; pokazany stan może być nieaktualny.';
let lastLocalStatus = null; // last successful read, used when a later read times out

async function status() {
  // Every browser call here is bounded, so a hanging storage read never blocks the
  // popup reply or a status broadcast; the stop flag comes from isAgentStopped(),
  // which fails closed (unknown counts as stopped).
  let stateWarning = '';
  let local;
  try {
    local = await boundedStorage(() => store.get(['installId', 'killed', 'serverUrl', 'extensionUpdate', 'advancedEnabled']));
    lastLocalStatus = local;
  } catch {
    local = lastLocalStatus || {};
    stateWarning = STATE_READ_WARNING;
  }
  const { installId, killed, serverUrl, extensionUpdate } = local || {};
  // Which approved hosts Chrome already granted, so the popup only offers the grant where it is missing.
  const permissions = await boundedStorage(() => chrome.permissions.getAll()).catch(() => null);
  const origins = permissions?.origins || [];
  const webRequest = permissions ? (permissions.permissions || []).includes('webRequest') : null;
  const debuggerGranted = permissions ? (permissions.permissions || []).includes('debugger') : false;
  const allHostsGranted = origins.includes(ALL_HTTPS_ORIGIN);
  const granted = allHostsGranted
    ? [...allowed]
    : allowed.filter((domain) => originsFor(domain).every((origin) => origins.includes(origin)));
  const stopped = await isAgentStopped();
  return { paired: !!installId, connected: authed, killed: !!killed, stopped, stopWarning: stopPersistError, stateWarning, serverUrl: serverUrl || DEFAULT_URL, selfOrigin: getSelfOrigin(), suggestedOrigin, allowed, pending, granted, allHostsGranted,
    webRequest, debugger: debuggerGranted, advancedEnabled: local?.advancedEnabled === true, version: chrome.runtime.getManifest().version, update: extensionUpdate || null, pairing, connectionError };
}

async function broadcastStatus() {
  const socket = ws;
  const snapshot = await status();
  if (socket !== ws) return;
  sendJson({ type: 'extension.status', chatOriginSupported: true, suggestedOrigin, webRequest: snapshot.webRequest, debugger: snapshot.debugger, advancedEnabled: snapshot.advancedEnabled, version: snapshot.version, update: snapshot.update, selfOrigin: getSelfOrigin() });
  chrome.runtime.sendMessage({ type: STATUS_EVENT, status: snapshot }).catch(() => {});
}

chrome.runtime.onMessage.addListener((request, sender, reply) => {
  if (request?.type === COMMAND_TYPE && (request.command === 'stop-agent' || request.command === 'resume-agent')) {
    (async () => {
      if (request.command === 'stop-agent') {
        if (await mayStopAgent(sender)) await stopAgent(isPopupSender(sender) ? 'popup' : request.source);
      } else if (isPopupSender(sender)) {
        await resumeAgent();
      }
      return status();
    })().then(reply, () => reply({ connectionError: 'Extension operation failed.' }));
    return true;
  }
  if (request?.type === COMMAND_TYPE && request.command === 'capture-gesture') {
    if (!isPopupSender(sender) || !Number.isInteger(request.tabId)) return false;
    const operation = grantCaptureGesture(request.tabId);
    operation.then(() => reply?.({ ok: true })).catch(() => reply?.({ ok: false }));
    return true;
  }
  if (request?.type !== COMMAND_TYPE || !['status', 'pair', 'check-update', 'kill', 'resume', 'grant', 'save-url', 'advanced-enable', 'advanced-disable', 'set-self-origin'].includes(request.command)) return false;
  const message = { ...request, type: request.command };
  (async () => {
    if (message.type === 'status') return status();
    if (message.type === 'set-self-origin') {
      // Only the popup can change the persistent grant.
      if (!isPopupSender(sender)) return null;
      await selfOriginReady;
      await advanced?.cancelAll('E_PERMISSION_DENIED');
      clearChatOrigin();
      setSelfOrigin(message.origin);
      await store.set({ selfOrigin: getSelfOrigin() });
      await broadcastStatus();
      return status();
    }
    if (message.type === 'advanced-enable' || message.type === 'advanced-disable') {
      if (!isPopupSender(sender)) return null;
      await store.set({ advancedEnabled: message.type === 'advanced-enable' });
      if (message.type === 'advanced-disable') await advanced?.cancelAll('E_ADVANCED_DISABLED');
      return status();
    }
    if (message.type === 'check-update') {
      await refreshUpdate();
      return status();
    }
    if (message.type === 'pair') {
      disconnect();
      pairing = true;
      connectionError = '';
      const serverUrl = message.serverUrl || DEFAULT_URL;
      const previous = await store.get('serverUrl');
      if (previous.serverUrl && previous.serverUrl !== serverUrl) await chrome.storage.local.remove(['installId', 'token']);
      await store.set({ serverUrl, killed: false });
      const result = new Promise((resolve) => {
        pairAttempt = { resolve, timer: setTimeout(() => {
          const timeoutMsg = String(serverUrl || '').startsWith('ws://')
            ? 'Pairing timed out. Make sure Cretli is running locally and allow local network access, then generate a new code.'
            : 'Pairing timed out. Open the server in Chrome, check its certificate and local network access, then generate a new code.';
          disconnect(timeoutMsg);
          broadcastStatus();
        }, 15000) };
      });
      broadcastStatus();
      connect({ type: 'pair', code: String(message.code || '').trim(), extensionId: chrome.runtime.id, label: 'Chrome' })
        .catch(() => { disconnect('Cannot open the Cretli connection. Check the server URL.'); broadcastStatus(); });
      return result;
    }
    if (message.type === 'kill') {
      // Local kill switch: disconnect and forget the token. Pair again to resume.
      disconnect();
      await agentTabs.clear();
      await chrome.storage.local.remove(['installId', 'token']);
      await store.set({ killed: true });
      return status();
    }
    if (message.type === 'resume') { await store.set({ killed: false }); return status(); }
    if (message.type === 'grant') {
      // Runs from a popup click, which Chrome accepts as the required user gesture.
      await chrome.permissions.request({ origins: originsFor(String(message.domain)) });
      return status();
    }
    if (message.type === 'save-url') { await store.set({ serverUrl: message.serverUrl }); return status(); }
    return null;
  })().then(reply, () => {
    finishPairing('Extension operation failed. Check the server URL and try again.');
    reply({ connectionError });
  });
  return true;
});

// A grant or revoke made anywhere (popup, chrome://extensions) refreshes an open popup.
chrome.permissions?.onAdded?.addListener(() => { void broadcastStatus(); });
chrome.permissions?.onRemoved?.addListener(() => { void broadcastStatus(); });

chrome.alarms.create('cretli-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: UPDATE_PERIOD_MINUTES });
let lastUpdateCheck = 0;
async function refreshUpdate() {
  lastUpdateCheck = Date.now();
  const { serverUrl, selfReloadFor } = await store.get(['serverUrl', 'selfReloadFor']);
  const update = await checkExtensionUpdate(chrome, serverUrl || DEFAULT_URL);
  await broadcastStatus();
  if (shouldSelfReload(update, { running: running.size + (advanced?.busy?.() ? 1 : 0), lastReloadFor: selfReloadFor })) {
    // The server already wrote the new files into this unpacked folder; a reload loads them
    // and keeps pairing and Chrome permissions.
    await store.set({ selfReloadFor: update.latestVersion });
    chrome.runtime.reload();
  }
}
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === UPDATE_ALARM) { refreshUpdate().catch(() => {}); return; }
  if (ws && ws.readyState === WebSocket.OPEN) sendJson({ type: 'ping' });
  else connect();
});
chrome.runtime.onStartup.addListener(() => { connect(); refreshUpdate().catch(() => {}); });
chrome.runtime.onInstalled.addListener(() => { connect(); refreshUpdate().catch(() => {}); });
connect();
