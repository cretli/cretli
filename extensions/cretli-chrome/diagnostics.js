/** Fixed page functions: serialized by executeScript, never derived from page data. */
export function consoleCapture(action, token, duration) {
  // Keep this self-contained helper in sync with the server sanitizer.
  function redactConsoleSecrets(value) {
    let text = String(value ?? '');
    // Fail closed rather than truncate a credential or scan unbounded page input.
    if (text.length > 16384) return '[redacted: oversized console text]';
    text = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]').replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, (value) => {
      try { const url = new URL(value); url.search = ''; url.hash = ''; url.username = ''; url.password = ''; return url.href; } catch { return '[URL]'; }
    }).replace(/[^\s<>"']+/g, (value) => value.split(/[?#]/, 1)[0]);
    const sensitive = /password|passwd|pwd|pass|token|secret|api[_-]?key|authorization|auth|cookie|session|sid|credential|private[_-]?key/i;
    const keys = /[A-Za-z_][A-Za-z0-9_-]*/g;
    const nextKey = /[A-Za-z_][A-Za-z0-9_-]*["'`]?[ \t]*[:=]/y;
    // Index unescaped quotes once, so missing closers never cause repeated suffix scans.
    const quotes = { '"': [], "'": [], '`': [] };
    const cursors = { '"': 0, "'": 0, '`': 0 };
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
      if (escaped) { escaped = false; continue; }
      if (text[i] === '\\') { escaped = true; continue; }
      quotes[text[i]]?.push(i);
    }
    const pieces = [];
    let copied = 0;
    let match;
    while ((match = keys.exec(text))) {
      if (!sensitive.test(match[0])) continue;
      let start = keys.lastIndex;
      if ('"\'`'.includes(text[start] || '\u0000')) start++;
      const afterKey = start;
      while (text[start] === ' ' || text[start] === '\t') start++;
      if (text[start] === ':' || text[start] === '=') {
        start++;
        while (text[start] === ' ' || text[start] === '\t') start++;
      } else if (start === afterKey) continue;
      if (start >= text.length || /[\r\n&;,}\])]/.test(text[start])) continue;
      const quote = '"\'`'.includes(text[start]) ? text[start] : '';
      let end = start + (quote ? 1 : 0);
      let closed = false;
      if (quote) {
        while (cursors[quote] < quotes[quote].length && quotes[quote][cursors[quote]] <= start) cursors[quote]++;
        const closing = quotes[quote][cursors[quote]];
        if (closing !== undefined) { end = closing + 1; closed = true; }
      }
      // Each consumed value is skipped by the outer scanner. No regex retries on suffixes.
      while (!closed && end < text.length && text[end] !== '\n' && text[end] !== '\r') {
        if (!quote && text.startsWith('[redacted]', end)) { end += 10; continue; }
        if (quote) {
          if (text[end] === quote) { end++; closed = true; break; }
          if (text[end] === '\\' && end + 1 < text.length && text[end + 1] !== '\n' && text[end + 1] !== '\r') { end += 2; continue; }
        } else {
          if ('&;,}])'.includes(text[end])) break;
          if (text[end] === ' ' || text[end] === '\t') {
            const space = end;
            while (text[end] === ' ' || text[end] === '\t') end++;
            nextKey.lastIndex = end;
            if (nextKey.test(text)) { end = space; break; }
            continue;
          }
        }
        end++;
      }
      pieces.push(text.slice(copied, start), quote + '[redacted]' + (closed ? quote : ''));
      copied = end;
      keys.lastIndex = end;
    }
    pieces.push(text.slice(copied));
    return pieces.join('')
      .replace(/[A-Za-z0-9_.-]+/g, (run) => /^eyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+/.test(run) ? '[redacted]' : run)
      .replace(/\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
      .replace(/[A-Za-z0-9_+/-]+={0,2}/g, (run) =>
        /^[A-Fa-f0-9]{32,}$/.test(run) || run.length >= 40 ? '[redacted]' : run);
  }
  const key = '__cretliConsoleCapture';
  if (action === 'finish') return globalThis[key]?.token === token ? globalThis[key].finish() : { entries: [] };
  globalThis[key]?.finish();
  const entries = [];
  const originals = new Map();
  const listeners = [];
  let timer;
  let finished = false;
  const clean = (text) => redactConsoleSecrets(text).slice(0, 500);
  const record = (level, args) => {
    if (finished || entries.length >= 200) return;
    // Avoid object traversal/getters and their side effects in the page world.
    let redactNext = false;
    const text = args.map((value) => {
      if (redactNext) { redactNext = false; return '[redacted]'; }
      if (typeof value === 'string') {
        const key = value.trim().replace(/[:=]$/, '').trim();
        redactNext = /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)
          && /password|passwd|pwd|pass|token|secret|api[_-]?key|authorization|auth|cookie|session|sid|credential|private[_-]?key/i.test(key);
      }
      try { return value instanceof Error ? `${value.message}\n${value.stack || ''}` : (typeof value === 'object' && value !== null ? '[object]' : String(value)); }
      catch { return '[unavailable]'; }
    }).join(' ');
    entries.push({ level, time: Date.now(), text: clean(text) });
  };
  const finish = (preserve = false) => {
    if (finished) {
      if (!preserve && globalThis[key]?.token === token) delete globalThis[key];
      return { entries };
    }
    finished = true;
    clearTimeout(timer);
    for (const [level, original] of originals) console[level] = original;
    for (const [type, listener] of listeners) globalThis.removeEventListener(type, listener);
    if (!preserve && globalThis[key]?.token === token) delete globalThis[key];
    return { entries };
  };
  globalThis[key] = { token, finish };
  try {
    for (const level of ['error', 'warn', 'info', 'log']) {
      const original = console[level];
      originals.set(level, original);
      console[level] = function (...args) { record(level, args); return Reflect.apply(original, this, args); };
    }
    for (const [type, listener] of [
      ['error', (event) => record('error', [event.error || event.message])],
      ['unhandledrejection', (event) => record('error', [event.reason])],
    ]) {
      globalThis.addEventListener(type, listener);
      listeners.push([type, listener]);
    }
    // The timer is also a fallback if the worker/socket disappears before cleanup.
    timer = setTimeout(() => finish(true), duration);
    return { started: true };
  } catch (error) { finish(); throw error; }
}

/** Collect buffered browser timing entries with a bounded lifetime and no resource URLs. */
export function perfCapture(action, token, duration) {
  const key = '__cretliPerfCapture';
  if (action === 'finish') return globalThis[key]?.token === token ? globalThis[key].finish() : null;
  globalThis[key]?.finish();
  const started = performance.now();
  const initialInteractions = performance.interactionCount;
  const entries = [];
  const observers = [];
  let timer;
  let result;
  const finish = (preserve = false) => {
    if (result) {
      if (!preserve && globalThis[key]?.token === token) delete globalThis[key];
      return result;
    }
    clearTimeout(timer);
    for (const observer of observers) {
      entries.push(...observer.takeRecords());
      observer.disconnect();
    }
    const shifts = entries.filter((e) => e.entryType === 'layout-shift' && !e.hadRecentInput).sort((a, b) => a.startTime - b.startTime);
    let cls = 0, sum = 0, first = 0, last = -Infinity;
    for (const e of shifts) {
      if (e.startTime - last >= 1000 || e.startTime - first > 5000) { sum = 0; first = e.startTime; }
      sum += e.value; last = e.startTime; cls = Math.max(cls, sum);
    }
    const interactions = new Map();
    let partial = !Number.isFinite(performance.interactionCount) || initialInteractions > 0;
    for (const e of entries) {
      if (e.entryType !== 'event' || !(e.interactionId > 0)) continue;
      interactions.set(e.interactionId, Math.max(interactions.get(e.interactionId) || 0, e.duration));
      if (e.startTime < started) partial = true;
    }
    const durations = [...interactions.values()].sort((a, b) => b - a);
    const count = Number.isFinite(performance.interactionCount) ? performance.interactionCount : durations.length;
    const inp = durations.length ? durations[Math.min(Math.floor(count / 50), durations.length - 1)] : null;
    const lcps = entries.filter((e) => e.entryType === 'largest-contentful-paint');
    const tasks = entries.filter((e) => e.entryType === 'longtask');
    const nav = performance.getEntriesByType('navigation')[0];
    result = { lcp: lcps.length ? Math.max(...lcps.map((e) => e.startTime)) : null, cls, inp,
      ...(inp === null ? { inp_reason: 'no_interaction' } : {}), inp_partial: partial,
      ttfb: nav ? nav.responseStart - (nav.activationStart || 0) : null,
      domContentLoaded: nav?.domContentLoadedEventEnd || null, load: nav?.loadEventEnd || null,
      longtask_count: tasks.length, longtask_duration: tasks.reduce((sum, e) => sum + e.duration, 0) };
    entries.length = 0; observers.length = 0;
    if (!preserve && globalThis[key]?.token === token) delete globalThis[key];
    return result;
  };
  globalThis[key] = { token, finish };
  try {
    for (const type of ['largest-contentful-paint', 'layout-shift', 'event', 'first-input', 'longtask']) {
      if (!PerformanceObserver.supportedEntryTypes.includes(type)) continue;
      const observer = new PerformanceObserver((list) => { entries.push(...list.getEntries()); });
      observers.push(observer);
      observer.observe({ type, buffered: true, ...(type === 'event' ? { durationThreshold: 16 } : {}) });
    }
    timer = setTimeout(() => finish(true), duration);
    return { started: true };
  } catch (error) { finish(); throw error; }
}

/** Match only window entries by full URL and nearest epoch timestamp; return no URLs. */
export function resourceSizes(requests, windowStart, windowEnd) {
  const entries = performance.getEntriesByType('resource');
  // Chrome's default buffer holds 250 entries. At capacity coverage is unknown:
  // return null rather than attach a stale timing to a newer request.
  const candidates = entries.length >= 250 ? [] : entries.filter((entry) => {
    const stamp = performance.timeOrigin + entry.startTime;
    return stamp >= windowStart && stamp <= windowEnd;
  });
  const used = new Set();
  return [...requests].sort((a, b) => a.started - b.started).map((request) => {
    let match;
    let distance = Infinity;
    for (const entry of candidates) {
      if (used.has(entry) || entry.name !== request.url) continue;
      const delta = Math.abs(performance.timeOrigin + entry.startTime - request.started);
      if (delta < distance) { match = entry; distance = delta; }
    }
    if (match) used.add(match);
    const opaque = match && new URL(match.name, location.href).origin !== location.origin && !match.transferSize && !match.encodedBodySize;
    return { requestId: request.requestId,
      transferSize: !match || opaque ? null : match.transferSize,
      encodedBodySize: !match || opaque ? null : match.encodedBodySize };
  });
}

export function diagnosticUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    url.search = ''; url.hash = ''; url.username = ''; url.password = '';
    return url.href.slice(0, 2000);
  } catch { return ''; }
}

/** Metadata only; listeners never request headers or bodies. Caller owns cleanup. */
export function startNetworkCapture(api, tabId, { documentId, onInvalidated = () => {}, allowNavigation } = {}) {
  let active = true;
  const records = new Map();
  const filter = { urls: ['<all_urls>'], tabId };
  const before = (e) => {
    if (!active || e.tabId !== tabId) return;
    if ((e.type === 'main_frame' && !allowNavigation?.(e.url)) || (e.frameId === 0 && documentId && e.documentId && e.documentId !== documentId && !allowNavigation)) {
      stop(); onInvalidated(); return;
    }
    if (records.size >= 300) return;
    records.set(e.requestId, { requestId: e.requestId, requestUrl: e.url, method: String(e.method).slice(0, 16), url: diagnosticUrl(e.url),
      status: null, type: String(e.type).slice(0, 40), duration_ms: null, fromCache: false, error: '', started: e.timeStamp });
  };
  const done = (e) => {
    if (!active || e.tabId !== tabId) return;
    const row = records.get(e.requestId);
    if (!row) return;
    row.status = Number.isInteger(e.statusCode) ? e.statusCode : null;
    row.duration_ms = Math.max(0, e.timeStamp - row.started);
    row.fromCache = e.fromCache === true;
    row.error = String(e.error || '').replace(/[^A-Za-z0-9_:.-]/g, '').slice(0, 100);
  };
  const listeners = [[api.onBeforeRequest, before], [api.onCompleted, done], [api.onErrorOccurred, done]];
  const stop = () => { active = false; for (const [event, listener] of listeners) event.removeListener(listener); };
  try { for (const [event, listener] of listeners) event.addListener(listener, filter); }
  catch (error) { stop(); throw error; }
  return { stop,
    requests: () => [...records.values()].map((row) => ({ requestId: row.requestId, url: row.requestUrl, started: row.started })),
    result(sizes = []) {
      return { entries: [...records.values()].map(({ requestId, requestUrl, started, ...row }) => {
        const size = sizes.find((entry) => entry.requestId === requestId);
        return { ...row, transferSize: size?.transferSize ?? null, encodedBodySize: size?.encodedBodySize ?? null };
      }) };
    },
  };
}
