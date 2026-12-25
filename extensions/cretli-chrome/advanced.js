// Optional, fixed debugger operations for agent-owned tabs. No arbitrary CDP is exposed.
import { domainOfUrl } from './domains.js';
import { consoleCapture, perfCapture, startNetworkCapture } from './diagnostics.js';

const MAX_MS = 120_000;
const MAX_BYTES = 18 * 1024 * 1024;
// Longer than the longest wait_for (60 s), so a page keeps rendering for the whole command.
const RENDER_IDLE_MS = 90_000;
const fail = (code) => ({ error: code });
const errorCode = (error) => /^E_[A-Z_]+$/.test(error?.message || '') ? error.message : 'E_INTERNAL';

export function createAdvancedController({ chromeApi: chrome, validate, inDocument, advancedAllowed = async () => false, onUserDetach = () => {} }) {
  const attached = new Map();
  const sessions = new Map();
  let offscreenCreating;
  const send = (tabId, method, params = {}) => chrome.debugger.sendCommand({ tabId }, method, params);
  const recordMessage = async (id, action, extra = {}) => {
    const reply = await chrome.runtime.sendMessage({ target: 'cretli-recorder', id, action, ...extra });
    if (!reply?.ok) throw new Error(reply?.error || 'E_INTERNAL');
    return reply;
  };
  const persist = () => chrome.storage.session.set({ cretliDebuggerTabs: [...attached.keys()] }).catch(() => {});
  // An interrupted worker cannot recover in-memory recorders. Detach only targets it owned.
  const recovered = chrome.storage.session.get('cretliDebuggerTabs').then(async (saved) => {
    for (const tabId of saved.cretliDebuggerTabs || []) await chrome.debugger?.detach({ tabId }).catch(() => {});
    await chrome.storage.session.remove('cretliDebuggerTabs');
    if (await chrome.offscreen?.hasDocument?.()) await chrome.offscreen.closeDocument().catch(() => {});
  }).catch(() => {});

  async function access(tabId, domain, interact = false) {
    const doc = await validate(tabId, interact);
    if (doc.error) throw new Error(doc.error.error?.code || 'E_PERMISSION_DENIED');
    if (domain && doc.domain !== domain) throw new Error('E_DOMAIN_NOT_ALLOWED');
    return doc;
  }
  async function attach(tabId, interact) {
    await recovered;
    if (!(await advancedAllowed())) throw new Error('E_ADVANCED_DISABLED');
    const doc = await access(tabId, null, interact);
    if (!(await chrome.permissions.contains({ permissions: ['debugger'] }))) throw new Error('E_OPTIONAL_PERMISSION');
    let entry = attached.get(tabId);
    if (!entry) {
      await chrome.debugger.attach({ tabId }, '1.3');
      entry = { domain: doc.domain, mobile: false };
      attached.set(tabId, entry);
      await persist();
    }
    await access(tabId, entry.domain, interact);
    return entry;
  }
  async function release(tabId) {
    const entry = attached.get(tabId);
    if (!entry || entry.mobile || entry.renderTimer || [...sessions.values()].some((s) => s.tabId === tabId && s.state === 'recording')) return;
    attached.delete(tabId);
    await persist();
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }
  function stopRendering(entry) {
    clearTimeout(entry.renderTimer);
    entry.renderTimer = null;
  }
  // A background or occluded tab produces no frames, so pages that render on
  // requestAnimationFrame (dialogs, overlays) never build their content. Focus
  // emulation makes Chrome render the tab as if the user were looking at it.
  async function keepRendering(tabId, recover = false) {
    try {
      const entry = await attach(tabId, false);
      if (recover) {
        // Focus emulation alone may survive display sleep while frame delivery stops.
        await send(tabId, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
        await send(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: false });
      }
      await send(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true });
      stopRendering(entry);
      entry.renderTimer = setTimeout(() => { entry.renderTimer = null; void release(tabId); }, RENDER_IDLE_MS);
      return true;
    } catch {
      await release(tabId);
      return false;
    }
  }
  const isKeptRendering = (tabId) => !!attached.get(tabId)?.renderTimer;
  async function canKeepRendering() {
    return !!chrome.debugger && await advancedAllowed();
  }
  async function clickButton(doc, prepare, signal) {
    const { tabId } = doc;
    try {
      await attach(tabId, true);
      const current = await access(tabId, doc.domain, true);
      if (current.documentId !== doc.documentId) return fail('E_STALE_REF');
      // Attaching can resize the viewport. Hover first and measure again after layout.
      const hover = await prepare(true);
      if (hover?.error) return hover;
      if (!Number.isFinite(hover?.point?.x) || !Number.isFinite(hover?.point?.y)) return fail('E_NOT_CLICKABLE');
      if (signal?.aborted) return fail('E_CANCELLED');
      await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: hover.point.x, y: hover.point.y, buttons: 0 });
      const result = await prepare(false, hover.hoverRef);
      if (result?.error) return result;
      const { point, ...where } = result;
      if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) return fail('E_NOT_CLICKABLE');
      if (signal?.aborted) return fail('E_CANCELLED');
      const params = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
      await send(tabId, 'Input.dispatchMouseEvent', { ...params, type: 'mousePressed', buttons: 1 });
      // Always finish a dispatched press. Never replay a possibly completed action.
      await send(tabId, 'Input.dispatchMouseEvent', { ...params, type: 'mouseReleased', buttons: 0 });
      return { ...where, clicked: true };
    } catch (error) { return fail(errorCode(error)); }
    finally { await release(tabId); }
  }
  async function ensureOffscreen() {
    if (!chrome.offscreen) throw new Error('E_OPTIONAL_PERMISSION');
    if (offscreenCreating) return offscreenCreating;
    offscreenCreating = (async () => {
      if (!(await chrome.offscreen.hasDocument())) {
        await chrome.offscreen.createDocument({ url: 'recorder.html', reasons: ['BLOBS'], justification: 'Encode the user-requested agent tab recording as WebM.' });
      }
    })();
    try { await offscreenCreating; } finally { offscreenCreating = null; }
  }
  async function discard(s, code = 'E_CANCELLED') {
    if (!s || s.state === 'failed') return;
    s.state = 'failed'; s.error = code; clearTimeout(s.timer);
    if (s.kind === 'video') {
      await send(s.tabId, 'Page.stopScreencast').catch(() => {});
      await recordMessage(s.id, 'discard').catch(() => {});
      await chrome.offscreen?.closeDocument().catch(() => {});
    }
    if (s.kind === 'diagnostics') await finishDiagnostics(s).catch(() => {});
    if (s.kind === 'performance') {
      s.traceEvents = []; s.traceBytes = null; s.traceDone?.();
      if (s.traceStarted) { s.traceStarted = false; await send(s.tabId, 'Tracing.end').catch(() => {}); }
    }
    await release(s.tabId);
  }
  async function cancelTab(tabId, code) {
    const entry = attached.get(tabId);
    if (entry) { entry.mobile = false; stopRendering(entry); }
    // Mark every capture failed before awaiting encoder or debugger cleanup.
    await Promise.all([...sessions.values()].filter((s) => s.tabId === tabId).map((s) => discard(s, code)));
    // Detaching clears device metrics and touch overrides without running on a new document.
    await release(tabId);
  }
  chrome.debugger?.onDetach.addListener(({ tabId }, reason) => {
    if (!attached.has(tabId)) return;
    stopRendering(attached.get(tabId));
    attached.delete(tabId); void persist();
    void cancelTab(tabId, 'E_CANCELLED');
    if (reason === 'canceled_by_user') onUserDetach();
  });
  chrome.permissions.onRemoved?.addListener(() => { void cancelAll('E_PERMISSION_DENIED'); });
  chrome.tabs.onRemoved.addListener((tabId) => { void cancelTab(tabId, 'E_NO_TAB'); });
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    const entry = attached.get(tabId);
    if (entry && info.url && domainOfUrl(info.url) !== entry.domain) void cancelTab(tabId, 'E_DOMAIN_NOT_ALLOWED');
    for (const s of sessions.values()) {
      if (s.tabId !== tabId || s.state !== 'recording') continue;
      if (info.url && domainOfUrl(info.url) !== s.domain) { void discard(s, 'E_DOMAIN_NOT_ALLOWED'); continue; }
      if (s.kind !== 'diagnostics') continue;
      if (info.status === 'loading') s.partial = true;
      if (info.status === 'complete') {
        s.rotation = (s.rotation || Promise.resolve()).then(async () => {
          if (s.state !== 'recording') return;
          const doc = await access(s.tabId, s.domain);
          if (doc.documentId === s.doc.documentId) return;
          for (const channel of s.channels.filter((name) => name !== 'network')) {
            await collectChannel(s, channel);
            if (s.state !== 'recording') return;
            const func = channel === 'console' ? consoleCapture : perfCapture;
            await inDocument(doc, { func, args: ['start', s.id, Math.max(1000, MAX_MS - (Date.now() - s.started))], ...(channel === 'console' ? { world: 'MAIN' } : {}) });
          }
          s.doc = doc;
        }).catch((error) => discard(s, errorCode(error)));
      }
    }
  });
  chrome.debugger?.onEvent.addListener((source, method, params) => {
    if (source.sessionId || !attached.has(source.tabId)) return;
    if (method === 'Page.frameNavigated' && !params.frame?.parentId) {
      const entry = attached.get(source.tabId);
      if (entry && domainOfUrl(params.frame?.url) !== entry.domain) void cancelTab(source.tabId, 'E_DOMAIN_NOT_ALLOWED');
    }
    if (method === 'Tracing.dataCollected' || method === 'Tracing.tracingComplete') {
      const s = [...sessions.values()].find((item) => item.tabId === source.tabId && item.kind === 'performance' && item.state === 'recording');
      if (!s) return;
      if (method === 'Tracing.tracingComplete') { s.partial = params.dataLossOccurred === true; s.traceStarted = false; s.traceDone?.(); }
      else {
        const events = Array.isArray(params.value) ? params.value : [];
        s.traceSize += new TextEncoder().encode(JSON.stringify(events)).length;
        if (s.traceSize > MAX_BYTES || s.traceEvents.length + events.length > 200000) void discard(s, 'E_LIMIT');
        else for (const event of events) s.traceEvents.push(event);
      }
    }
    if (method === 'Page.screencastFrame') {
      const s = [...sessions.values()].find((item) => item.tabId === source.tabId && item.kind === 'video' && item.state === 'recording' && !item.finishing);
      if (!s) return;
      // Acknowledge only after encoding: backpressure bounds the frame queue.
      void (async () => {
        try {
          await access(s.tabId, s.domain);
          if (s.state !== 'recording') return;
          await recordMessage(s.id, 'frame', { data: params.data });
          await send(s.tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId });
        } catch (error) {
          if (errorCode(error) === 'E_INTERNAL') await send(s.tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
          else await discard(s, errorCode(error));
        }
      })();
    }
  });

  async function emulate(args, signal) {
    try {
      if (signal?.aborted) throw new Error('E_CANCELLED');
      if (!['phone', 'tablet', 'desktop'].includes(args.preset)) throw new Error('E_INVALID_ARGS');
      for (const [key, min, max] of [['width', 240, 1920], ['height', 240, 2560], ['device_scale_factor', 1, 4]]) {
        if (args[key] !== undefined && (!Number.isFinite(args[key]) || args[key] < min || args[key] > max)) throw new Error('E_INVALID_ARGS');
      }
      const entry = await attach(args.tabId, true);
      if (args.preset === 'desktop') {
        await send(args.tabId, 'Emulation.clearDeviceMetricsOverride');
        await send(args.tabId, 'Emulation.setTouchEmulationEnabled', { enabled: false });
        await send(args.tabId, 'Emulation.setUserAgentOverride', { userAgent: '' });
        entry.mobile = false; await release(args.tabId);
        return { preset: 'desktop', enabled: false };
      }
      const width = args.width || (args.preset === 'tablet' ? 768 : 390);
      const height = args.height || (args.preset === 'tablet' ? 1024 : 844);
      const deviceScaleFactor = args.device_scale_factor || 2;
      await send(args.tabId, 'Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: true,
        screenOrientation: { type: width > height ? 'landscapePrimary' : 'portraitPrimary', angle: width > height ? 90 : 0 } });
      await send(args.tabId, 'Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      const version = globalThis.navigator?.userAgent?.match(/Chrome\/([0-9.]+)/)?.[1] || '120.0.0.0';
      const phone = args.preset === 'phone';
      await send(args.tabId, 'Emulation.setUserAgentOverride', {
        userAgent: `Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}${phone ? ' Mobile' : ''} Safari/537.36`, platform: 'Android',
        userAgentMetadata: { brands: [{ brand: 'Chromium', version: version.split('.')[0] }], platform: 'Android', platformVersion: '13.0.0', architecture: 'arm', model: 'Generic', mobile: phone },
      });
      entry.mobile = true;
      if (signal?.aborted) { await cancelTab(args.tabId, 'E_CANCELLED'); throw new Error('E_CANCELLED'); }
      return { preset: args.preset, enabled: true, width, height, device_scale_factor: deviceScaleFactor, touch: true };
    } catch (error) { await release(args.tabId); return fail(errorCode(error)); }
  }

  async function collectChannel(s, channel) {
    const func = channel === 'console' ? consoleCapture : perfCapture;
    try {
      const [reply] = await inDocument(s.doc, { func, args: ['finish', s.id, 0], ...(channel === 'console' ? { world: 'MAIN' } : {}) });
      if (channel === 'console') s.data.console = { entries: [...(s.data.console?.entries || []), ...(reply?.result?.entries || [])].slice(0, 200) };
      else s.data.performance = reply?.result || { unavailable: true };
    } catch { s.partial = true; }
  }
  async function finishDiagnostics(s) {
    for (const channel of s.channels) {
      if (channel === 'network') {
        s.data.network = s.network?.result([]) || { entries: [] };
        s.network?.stop();
      } else await collectChannel(s, channel);
    }
  }
  function finish(s) {
    if (!s.finishing) s.finishing = finishOnce(s);
    return s.finishing;
  }
  async function finishOnce(s) {
    if (s.state !== 'recording') return;
    clearTimeout(s.timer);
    try {
      await s.rotation;
      if (s.state !== 'recording') return;
      await access(s.tabId, s.domain);
      if (s.kind === 'video') {
        await send(s.tabId, 'Page.stopScreencast');
        const result = await recordMessage(s.id, 'stop');
        s.size = result.size; s.frames = result.frames;
      } else if (s.kind === 'performance') {
        let timeout;
        const complete = new Promise((resolve) => { s.traceDone = resolve; });
        try {
          await send(s.tabId, 'Tracing.end');
          await Promise.race([complete, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('E_TIMEOUT')), 10000); })]);
        } finally { clearTimeout(timeout); }
        if (s.state !== 'recording') return;
        // Older Chrome traces include browser metadata; newer untrusted clients receive renderer-only traces.
        const frames = s.traceEvents.flatMap((e) => e.name === 'TracingStartedInBrowser' ? (e.args?.data?.frames || []) : []);
        const own = frames.filter((frame) => frame.frame === s.frameId);
        const frameOf = (e) => e.args?.data?.frame || e.args?.frame;
        const pids = new Set([...own.map((frame) => frame.processId), ...s.traceEvents.filter((e) => frameOf(e) === s.frameId).map((e) => e.pid)]);
        if (!pids.size || frames.some((frame) => pids.has(frame.processId) && frame.frame !== s.frameId && !frame.parent)) throw new Error('E_PERMISSION_DENIED');
        const threads = new Set(s.traceEvents.filter((e) => pids.has(e.pid) && e.name === 'thread_name' && e.args?.name === 'CrRendererMain').map((e) => `${e.pid}:${e.tid}`));
        // V8 emits chunks on its profiler helper thread; bind them to a Profile on the selected main thread.
        const profiles = new Set(s.traceEvents.filter((e) => e.name === 'Profile' && threads.has(`${e.pid}:${e.tid}`)).map((e) => `${e.pid}:${e.id}`));
        const events = s.traceEvents.filter((e) => (threads.has(`${e.pid}:${e.tid}`) || (e.name === 'ProfileChunk' && profiles.has(`${e.pid}:${e.id}`))) && (!frameOf(e) || frameOf(e) === s.frameId));
        const metadata = s.traceEvents.find((e) => e.name === 'TracingStartedInBrowser');
        if (metadata) events.unshift({ ...metadata, args: { data: { frames: own, persistentIds: true } } });
        else if (events.length) events.unshift({ name: 'TracingStartedInBrowser', cat: 'disabled-by-default-devtools.timeline', ph: 'I', s: 't',
          ts: events.find((e) => e.ts > 0)?.ts || 0, pid: 0, tid: 0,
          args: { data: { persistentIds: true, frames: [...pids].map((pid) => ({ frame: s.frameId, processId: pid, url: s.domain.includes('://') ? `${s.domain}/` : `https://${s.domain}/`, name: '' })) } } });
        s.event_count = events.length;
        if (s.event_count > 200000) throw new Error('E_LIMIT');
        s.cpu_samples = events.reduce((n, e) => n + (e.args?.data?.cpuProfile?.samples?.length || 0), 0);
        if (!threads.size || !s.cpu_samples) throw new Error('E_TYPE');
        s.traceBytes = new TextEncoder().encode(JSON.stringify({ traceEvents: events, metadata: { source: 'Cretli', scope: 'main-renderer-thread' } }));
        s.traceEvents = [];
        if (s.traceBytes.length > MAX_BYTES) throw new Error('E_LIMIT');
      } else await finishDiagnostics(s);
      if (s.state !== 'recording') return;
      s.state = 'ready';
      s.elapsed_ms = Date.now() - s.started;
      await release(s.tabId);
    } catch (error) { await discard(s, errorCode(error)); }
  }
  async function session(args, signal) {
    try {
      if (signal?.aborted) throw new Error('E_CANCELLED');
      if (!['video', 'diagnostics', 'performance'].includes(args.kind) || !['start', 'stop', 'status', 'cancel'].includes(args.action)) throw new Error('E_INVALID_ARGS');
      if (args.action === 'start') {
        for (const [key, value] of sessions) if (value.consumed || value.state === 'failed') sessions.delete(key);
        if (!Number.isInteger(args.duration_ms) || args.duration_ms < 1000 || args.duration_ms > MAX_MS) throw new Error('E_INVALID_ARGS');
        if (sessions.size >= 12) throw new Error('E_LIMIT');
        if ([...sessions.values()].some((s) => s.kind === args.kind && (s.tabId === args.tabId || ['video', 'performance'].includes(args.kind)) && s.state !== 'failed' && !s.consumed)) throw new Error('E_BUSY');
        const doc = await access(args.tabId);
        const s = { id: crypto.randomUUID(), tabId: args.tabId, domain: doc.domain, doc, chatId: args.chatId,
          kind: args.kind, channels: args.channels || [], state: 'recording', started: Date.now(), data: {} };
        sessions.set(s.id, s);
        try {
          if (s.kind === 'video') {
            await attach(s.tabId, false);
            await ensureOffscreen();
            const layout = await send(s.tabId, 'Page.getLayoutMetrics');
            const viewport = layout.cssVisualViewport || layout.visualViewport || { clientWidth: 720, clientHeight: 1280 };
            const vw = Math.max(2, Math.min(8192, viewport.clientWidth || 720));
            const vh = Math.max(2, Math.min(8192, viewport.clientHeight || 1280));
            const scale = Math.min(1, 720 / vw, 1280 / vh);
            const width = Math.max(2, Math.round(vw * scale / 2) * 2);
            const height = Math.max(2, Math.round(vh * scale / 2) * 2);
            await recordMessage(s.id, 'start', { width, height });
            await send(s.tabId, 'Page.enable');
            // Without this a background tab yields no screencast frames at all.
            await send(s.tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true });
            await send(s.tabId, 'Page.startScreencast', { format: 'jpeg', quality: 75, maxWidth: width, maxHeight: height, everyNthFrame: 1 });
          } else if (s.kind === 'performance') {
            await attach(s.tabId, false);
            await send(s.tabId, 'Page.enable');
            s.frameId = (await send(s.tabId, 'Page.getFrameTree')).frameTree?.frame?.id;
            if (!s.frameId) throw new Error('E_INTERNAL');
            s.traceEvents = []; s.traceSize = 0;
            await send(s.tabId, 'Tracing.start', {
              transferMode: 'ReportEvents',
              traceConfig: { recordMode: 'recordAsMuchAsPossible', enableSampling: true,
                includedCategories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame', 'disabled-by-default-v8.cpu_profiler', 'blink.user_timing', 'loading', 'v8'] },
            });
            s.traceStarted = true;
            if (s.state !== 'recording') { s.traceStarted = false; await send(s.tabId, 'Tracing.end').catch(() => {}); }
          } else {
            for (const channel of s.channels) {
              if (channel === 'network') {
                if (!(await chrome.permissions.contains({ permissions: ['webRequest'] }))) throw new Error('E_OPTIONAL_PERMISSION');
                // The tab is checked against its original approved host before every command.
                s.network = startNetworkCapture(chrome.webRequest, s.tabId, { documentId: doc.documentId,
                  allowNavigation: (url) => domainOfUrl(url) === s.domain,
                  onInvalidated: () => { void discard(s, 'E_DOMAIN_NOT_ALLOWED'); } });
              } else {
                const func = channel === 'console' ? consoleCapture : perfCapture;
                await inDocument(doc, { func, args: ['start', s.id, args.duration_ms], ...(channel === 'console' ? { world: 'MAIN' } : {}) });
              }
            }
          }
          if (s.state !== 'recording') throw new Error(s.error || 'E_INTERNAL');
          if (signal?.aborted) { await discard(s); throw new Error('E_CANCELLED'); }
          s.timer = setTimeout(() => { void finish(s); }, Math.min(MAX_MS, args.duration_ms));
        } catch (error) { await discard(s, errorCode(error)); throw error; }
        return { session_id: s.id, state: s.state, kind: s.kind };
      }
      const s = sessions.get(args.session_id);
      if (!s || s.chatId !== args.chatId || s.tabId !== args.tabId || s.kind !== args.kind) throw new Error('E_NO_SESSION');
      if (args.action === 'cancel') { await discard(s); sessions.delete(s.id); return { session_id: s.id, state: 'cancelled' }; }
      if (s.state !== 'failed') {
        try { await access(s.tabId, s.domain); } catch (error) { await discard(s, errorCode(error)); }
      }
      if (args.action === 'stop') await finish(s);
      if (s.state === 'failed') return fail(s.error);
      if (args.action === 'stop' && s.state === 'ready') {
        if (s.kind === 'video') {
          if (s.consumed) throw new Error('E_NO_SESSION');
          if (!Number.isInteger(s.size) || s.size <= 0 || s.size > MAX_BYTES) throw new Error('E_LIMIT');
          const bytes = new Uint8Array(s.size);
          for (let offset = 0; offset < s.size; offset += 192 * 1024) {
            const chunk = await recordMessage(s.id, 'chunk', { offset });
            bytes.set(Uint8Array.from(atob(chunk.data), (char) => char.charCodeAt(0)), offset);
          }
          await recordMessage(s.id, 'discard');
          await chrome.offscreen.closeDocument();
          s.consumed = true;
          return { session_id: s.id, state: 'ready', kind: s.kind, frames: s.frames, elapsed_ms: s.elapsed_ms,
            file: { bytes, mime: 'video/webm', name: `recording-${s.id}.webm`, sourceHost: s.domain } };
        }
        if (s.consumed) throw new Error('E_NO_SESSION');
        s.consumed = true;
        if (s.kind === 'performance') {
          const bytes = s.traceBytes; s.traceBytes = null;
          return { session_id: s.id, state: 'ready', kind: s.kind, elapsed_ms: s.elapsed_ms, partial: s.partial === true,
            event_count: s.event_count, cpu_samples: s.cpu_samples,
            file: { bytes, mime: 'application/json', name: `performance-${s.id}.json`, sourceHost: s.domain } };
        }
        return { session_id: s.id, state: 'ready', kind: s.kind, elapsed_ms: s.elapsed_ms, partial: s.partial === true, ...s.data };
      }
      return { session_id: s.id, state: s.state, kind: s.kind, elapsed_ms: Date.now() - s.started };
    } catch (error) { return fail(errorCode(error)); }
  }
  async function cancelAll(code = 'E_CANCELLED') {
    for (const tabId of attached.keys()) await cancelTab(tabId, code);
    for (const s of sessions.values()) await discard(s, code);
    sessions.clear();
  }
  return { clickButton, emulate, session, keepRendering, isKeptRendering, canKeepRendering, busy: () => attached.size > 0 || [...sessions.values()].some((s) => !s.consumed && s.state !== 'failed'), cancelAll };
}
