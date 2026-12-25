/**
 * Built-in JSON flow scenarios for the Android test runner.
 *
 * A flow is a list of steps executed on one device through a narrow context
 * (`ctx.shell`, `ctx.execOut`, ...) supplied by the runner, so every ADB call
 * stays fixed argv under the runner's lease and slot. UI lookup uses
 * `uiautomator dump`; relative coordinates (0..1) map onto the current screen
 * taken from the dump, so one flow works on phones and tablets.
 * A `manual` step never passes: it yields `skipped-manual`.
 */

import { androidError } from './adb.js';

const MAX_STEPS = 200;
const MAX_WAIT_MS = 120_000;
const DEFAULT_WAIT_MS = 10_000;
const POLL_MS = 500;
const DUMP_ATTEMPTS = 3;
/** Same key whitelist as the live control (lib/android/live.js). */
export const FLOW_KEYS = Object.freeze(new Set([3, 4, 187, 66, 67, 61, 111, 19, 20, 21, 22, 23, 24, 25, 26, 82]));
/** `verify` of a system dialog may only read these dumpsys services. */
export const SYSTEM_DIALOG_VERIFY = Object.freeze({ media_projection: ['dumpsys', 'media_projection'], notification: ['dumpsys', 'notification'] });
const ROTATIONS = Object.freeze({ portrait: 0, landscape: 1, 'reverse-portrait': 2, 'reverse-landscape': 3 });
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FOCUS_RE = /^[A-Za-z0-9_.$/]{1,200}$/;
const ACTIONS = new Set(['launch', 'tap', 'swipe', 'type', 'key', 'waitFor', 'assertVisible', 'assertBounds', 'assertAccessible', 'screenshot', 'systemDialog', 'orientation', 'back', 'sleep', 'manual']);

/** Codes that stop the whole flow (cancel, suite deadline, lost device lease); never a step result. */
export const FLOW_STOP_CODES = Object.freeze(new Set(['test-run-cancelled', 'suite-timeout', 'lease-lost']));
const isStop = (err) => FLOW_STOP_CODES.has(/** @type {any} */ (err)?.code);

const invalid = (index, message) => Object.assign(androidError('invalid-test-config', 400), { detail: `flow step ${index}: ${message}` });
const isText = (v, max = 200) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isUnit = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const isWait = (v) => v === undefined || (Number.isInteger(v) && v >= 1 && v <= MAX_WAIT_MS);

/**
 * Validates a selector: exactly one of text/id/desc, or x+y relative coordinates when `allowXY`.
 * @param {Record<string, any>} step @param {number} index @param {boolean} allowXY
 */
function checkSelector(step, index, allowXY) {
  const keys = ['text', 'id', 'desc'].filter((k) => step[k] !== undefined);
  const xy = step.x !== undefined || step.y !== undefined;
  if (xy && allowXY) {
    if (keys.length || !isUnit(step.x) || !isUnit(step.y)) throw invalid(index, 'x and y must be numbers in [0,1]');
    return;
  }
  if (keys.length !== 1 || !isText(step[keys[0]])) throw invalid(index, 'exactly one of text, id or desc is required');
}

/**
 * Throws `invalid-test-config` for an unknown action or bad argument.
 * @param {unknown} steps
 * @returns {Array<Record<string, any>>}
 */
export function validateFlowSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_STEPS) throw invalid(0, `steps must be a list of 1-${MAX_STEPS} steps`);
  steps.forEach((step, index) => {
    if (!step || typeof step !== 'object' || Array.isArray(step) || !ACTIONS.has(step.action)) throw invalid(index, 'unknown action');
    const allowed = {
      launch: [], back: [], tap: ['text', 'id', 'desc', 'x', 'y'], swipe: ['x1', 'y1', 'x2', 'y2', 'durationMs'], type: ['text'], key: ['code'],
      waitFor: ['text', 'id', 'focus', 'timeoutMs'], assertVisible: ['text', 'id', 'desc'], assertBounds: ['text', 'id', 'desc', 'width', 'height'], assertAccessible: ['text', 'id', 'desc'], screenshot: ['name'],
      systemDialog: ['anyText', 'verify', 'timeoutMs', 'optional'], orientation: ['value'], sleep: ['ms'], manual: ['reason'],
    }[step.action];
    const extra = Object.keys(step).filter((k) => k !== 'action' && !allowed.includes(k));
    if (extra.length) throw invalid(index, `unsupported fields ${extra.join(', ')}`);
    switch (step.action) {
      case 'tap': checkSelector(step, index, true); break;
      case 'assertBounds':
        if (!['width', 'height'].every(key => Number.isInteger(step[key]) && step[key] > 0 && step[key] <= 8192)) throw invalid(index, 'viewport width/height must be 1-8192 pixels');
        checkSelector(step, index, false); break;
      case 'assertAccessible':
      case 'assertVisible': checkSelector(step, index, false); break;
      case 'swipe':
        if (!['x1', 'y1', 'x2', 'y2'].every((k) => isUnit(step[k]))) throw invalid(index, 'swipe coordinates must be in [0,1]');
        if (step.durationMs !== undefined && (!Number.isInteger(step.durationMs) || step.durationMs < 1 || step.durationMs > 3000)) throw invalid(index, 'durationMs 1-3000');
        break;
      case 'type':
        if (!isText(step.text, 512) || [...step.text].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) > 126)) throw invalid(index, 'text must be 1-512 printable ASCII characters');
        break;
      case 'key': if (!FLOW_KEYS.has(step.code)) throw invalid(index, 'key code not allowed'); break;
      case 'waitFor': {
        const keys = ['text', 'id', 'focus'].filter((k) => step[k] !== undefined);
        if (keys.length !== 1 || !isText(step[keys[0]]) || (step.focus !== undefined && !FOCUS_RE.test(step.focus))) throw invalid(index, 'exactly one of text, id or focus is required');
        if (!isWait(step.timeoutMs)) throw invalid(index, `timeoutMs 1-${MAX_WAIT_MS}`);
        break;
      }
      case 'screenshot': if (!NAME_RE.test(String(step.name || ''))) throw invalid(index, 'name must match [A-Za-z0-9_-]{1,64}'); break;
      case 'systemDialog':
        if (!Array.isArray(step.anyText) || !step.anyText.length || step.anyText.length > 20 || !step.anyText.every((t) => isText(t))) throw invalid(index, 'anyText must list 1-20 texts');
        if (step.verify !== undefined) {
          const v = step.verify;
          if (!v || typeof v !== 'object' || Array.isArray(v) || !Object.hasOwn(SYSTEM_DIALOG_VERIFY, v.dumpsys) || Object.keys(v).some((k) => !['dumpsys', 'contains'].includes(k))
            || (v.contains !== undefined && !isText(v.contains))) throw invalid(index, `verify.dumpsys must be one of ${Object.keys(SYSTEM_DIALOG_VERIFY).join(', ')}`);
        }
        if (!isWait(step.timeoutMs)) throw invalid(index, `timeoutMs 1-${MAX_WAIT_MS}`);
        if (step.optional !== undefined && typeof step.optional !== 'boolean') throw invalid(index, 'optional must be boolean');
        break;
      case 'orientation': if (!Object.hasOwn(ROTATIONS, step.value)) throw invalid(index, `value must be one of ${Object.keys(ROTATIONS).join(', ')}`); break;
      case 'sleep': if (!Number.isInteger(step.ms) || step.ms < 1 || step.ms > 30_000) throw invalid(index, 'ms 1-30000'); break;
      case 'manual': if (!isText(step.reason, 500)) throw invalid(index, 'reason is required'); break;
      default: break;
    }
  });
  return steps;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (value) => value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, e) => {
  if (e[0] !== '#') return ENTITIES[e];
  const code = e[1] === 'x' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
  return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : '';
});

/**
 * Nodes of a `uiautomator dump` hierarchy with parsed bounds.
 * @param {string} xml
 * @returns {Array<{ text: string, id: string, desc: string, clickable: boolean, bounds: { x1: number, y1: number, x2: number, y2: number } }>}
 */
export function parseUiNodes(xml) {
  const nodes = [];
  for (const match of String(xml || '').matchAll(/<node\b([^>]*?)\/?>/g)) {
    /** @type {Record<string, string>} */
    const attrs = {};
    for (const attr of match[1].matchAll(/([A-Za-z_][\w-]*)="([^"]*)"/g)) attrs[attr[1]] = decode(attr[2]);
    const b = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(attrs.bounds || '');
    if (!b) continue;
    const [x1, y1, x2, y2] = b.slice(1).map(Number);
    nodes.push({ text: attrs.text || '', id: attrs['resource-id'] || '', desc: attrs['content-desc'] || '', clickable: attrs.clickable === 'true', bounds: { x1, y1, x2, y2 } });
  }
  return nodes;
}

/** Upper bound of nodes kept from one dump; a larger tree is reported as cut. */
export const MAX_TREE_NODES = 5000;

/**
 * The same dump as `parseUiNodes`, but with the hierarchy kept. Attribute values
 * are raw screen content: callers must sanitize before storing or returning any.
 * Throws `ui-dump-failed` when a node cannot be accounted for, because a skipped
 * node could hide a password field or a foreign package.
 * @param {string} xml
 * @returns {{ rotation: string, roots: Array<{ attrs: Record<string, string>, children: any[] }>, cut: boolean }}
 */
export function parseUiTree(xml) {
  const source = String(xml || '');
  /** @type {Array<{ attrs: Record<string, string>, children: any[] }>} */
  const roots = [];
  const stack = [];
  let opened = 0, kept = 0, balanced = true, cut = false;
  // Quoted values are consumed as a whole, so a `>` inside one does not end the tag.
  for (const match of source.matchAll(/<node((?:\s+[A-Za-z_][\w-]*="[^"]*")*)\s*(\/?)>|<\/node\s*>/g)) {
    if (match[1] === undefined) {
      if (!stack.pop()) balanced = false;
      continue;
    }
    opened++;
    /** @type {Record<string, string>} */
    const attrs = {};
    for (const attr of match[1].matchAll(/([A-Za-z_][\w-]*)="([^"]*)"/g)) attrs[attr[1]] = decode(attr[2]);
    const node = { attrs, children: [] };
    if (kept < MAX_TREE_NODES) {
      kept++;
      (stack.length ? stack[stack.length - 1].children : roots).push(node);
    } else cut = true;
    if (match[2] !== '/') stack.push(node);
  }
  if (!balanced || stack.length || opened !== source.split(/<node\b/).length - 1) throw androidError('ui-dump-failed', 409);
  return { rotation: /<hierarchy\b[^>]*\brotation="(\d)"/.exec(source)?.[1] || '', roots, cut };
}

/** Screen size of the current orientation: the outermost bounds of the dump. */
export function screenFromNodes(nodes) {
  let width = 0, height = 0;
  for (const n of nodes) { width = Math.max(width, n.bounds.x2); height = Math.max(height, n.bounds.y2); }
  return width > 0 && height > 0 ? { width, height } : null;
}

/** Exact match first, then a case-insensitive trimmed match. */
export function findNode(nodes, selector) {
  const visible = nodes.filter((n) => n.bounds.x2 > n.bounds.x1 && n.bounds.y2 > n.bounds.y1);
  if (selector.id !== undefined) return visible.find((n) => n.id === selector.id || n.id.endsWith(`:id/${selector.id}`)) || null;
  const field = selector.text !== undefined ? 'text' : 'desc';
  const wanted = String(selector[field]);
  return visible.find((n) => n[field] === wanted) || visible.find((n) => n[field].trim().toLowerCase() === wanted.trim().toLowerCase()) || null;
}

/** Integer centre of a node's bounds. */
export const centerOf = (node) => ({ x: Math.round((node.bounds.x1 + node.bounds.x2) / 2), y: Math.round((node.bounds.y1 + node.bounds.y2) / 2) });

/** Relative (0..1) coordinates on the given screen, like the live control. */
export const toScreen = (screen, x, y) => ({ x: Math.round(x * (screen.width - 1)), y: Math.round(y * (screen.height - 1)) });

/** Extracts the XML document from `uiautomator dump /dev/tty` output. */
export function extractHierarchy(output) {
  const text = String(output || '');
  const start = text.indexOf('<?xml') >= 0 ? text.indexOf('<?xml') : text.indexOf('<hierarchy');
  const end = text.lastIndexOf('</hierarchy>');
  return start >= 0 && end > start ? text.slice(start, end + '</hierarchy>'.length) : null;
}

/**
 * @typedef {{
 *   shell: (args: string[], opts?: { timeout?: number, maxBuffer?: number }) => Promise<string>,
 *   execOut: (args: string[], opts?: { timeout?: number, maxBuffer?: number }) => Promise<Buffer>,
 *   launch: () => Promise<void>,
 *   screenshot: (name: string) => Promise<string>,
 *   setOrientation: (rotation: number) => Promise<void>,
 *   sleep: (ms: number) => Promise<void>,
 *   now?: () => number,
 *   throwIfAborted?: () => void,
 *   action?: <T>(input: Omit<import('./action-events.js').ActionInput, 'actor'>, run: () => Promise<T>) => Promise<T>,
 * }} FlowContext
 * `action` announces a step to the live view; the flow works the same without it.
 */

/**
 * Dumps the UI with retries on the "idle state" error and empty output and
 * returns the XML document. It holds raw field values: keep it in memory only.
 * @param {FlowContext} ctx
 */
export async function dumpHierarchy(ctx) {
  let last = 'ui-dump-failed';
  for (let attempt = 0; attempt < DUMP_ATTEMPTS; attempt++) {
    ctx.throwIfAborted?.();
    try {
      const out = (await ctx.execOut(['uiautomator', 'dump', '/dev/tty'], { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 })).toString('utf8');
      const xml = extractHierarchy(out);
      if (xml) return xml;
      last = /idle state/i.test(out) ? 'ui-dump-not-idle' : 'ui-dump-empty';
    } catch (err) {
      last = /** @type {any} */ (err)?.code || 'ui-dump-failed';
      if (last === 'adb-missing' || isStop(err)) throw err;
    }
    if (attempt < DUMP_ATTEMPTS - 1) await ctx.sleep(POLL_MS);
  }
  throw androidError(last, 409);
}

/** @param {FlowContext} ctx */
export async function dumpUi(ctx) {
  return parseUiNodes(await dumpHierarchy(ctx));
}

/** Polls the UI until `probe(nodes)` returns a value or the time is up. */
async function poll(ctx, timeoutMs, probe) {
  const now = ctx.now || Date.now;
  const deadline = now() + timeoutMs;
  for (;;) {
    let nodes = [];
    try { nodes = await dumpUi(ctx); } catch (err) { if (isStop(err)) throw err; }
    const value = probe(nodes);
    if (value) return value;
    if (now() >= deadline) return null;
    await ctx.sleep(POLL_MS);
  }
}

const focusLine = (out) => /\bmCurrentFocus=(.*)$/m.exec(String(out || ''))?.[1] || '';

/**
 * Focused window line. Android 15 prints nothing for `dumpsys window windows`, so the full
 * `dumpsys window` is the fallback when the short form has no `mCurrentFocus`.
 * @param {(args: string[], opts?: { timeout?: number, maxBuffer?: number }) => Promise<string>} shell
 */
export async function readFocusLine(shell) {
  for (const args of [['dumpsys', 'window', 'windows'], ['dumpsys', 'window']]) {
    const line = focusLine(await shell(args, { maxBuffer: 8 * 1024 * 1024 }));
    if (line) return line;
  }
  return '';
}
/** Runs one device call or wait as a visible action. @param {FlowContext} ctx @param {any} input @param {() => Promise<any>} run */
const act = (ctx, input, run) => (ctx.action ? ctx.action({ tool: 'test-flow', ...input }, run) : run());
const tap = (ctx, p, nodes, node) => act(ctx, { kind: 'tap', point: p, screen: screenFromNodes(nodes), box: node?.bounds }, () => ctx.shell(['input', 'tap', String(p.x), String(p.y)]));
/** The outcome reaches the live view: a timed out wait ends as an error, not as a success. */
const waitStep = async (ctx, run) => {
  let failed = null;
  try {
    return await act(ctx, { kind: 'wait' }, async () => {
      const outcome = await run();
      if (outcome.status !== 'failed') return outcome;
      failed = outcome;
      throw androidError(outcome.detail?.error || 'wait-timeout', 408);
    });
  } catch (err) {
    if (failed) return failed;
    throw err;
  }
};
/** adb shell joins argv remotely: keep text one quoted word (same as live.js). */
const quoteText = (text) => "'" + text.replaceAll("'", "'\\''").replaceAll(' ', '%s') + "'";

/**
 * Runs one step. Returns `{ status, detail? }`; throws only on cancellation.
 * @param {Record<string, any>} step @param {FlowContext} ctx
 */
async function runStep(step, ctx) {
  switch (step.action) {
    case 'launch': await ctx.launch(); return { status: 'passed' };
    case 'back': await act(ctx, { kind: 'key', code: 4 }, () => ctx.shell(['input', 'keyevent', '4'])); return { status: 'passed' };
    case 'key': await act(ctx, { kind: 'key', code: step.code }, () => ctx.shell(['input', 'keyevent', String(step.code)])); return { status: 'passed' };
    case 'type': await act(ctx, { kind: 'text', length: step.text.length }, () => ctx.shell(['input', 'text', quoteText(step.text)])); return { status: 'passed' };
    case 'sleep': await act(ctx, { kind: 'wait' }, () => ctx.sleep(step.ms)); return { status: 'passed' };
    case 'manual': return { status: 'skipped-manual', detail: { reason: step.reason } };
    case 'screenshot': return { status: 'passed', detail: { file: await ctx.screenshot(step.name) } };
    case 'orientation': await ctx.setOrientation(ROTATIONS[step.value]); return { status: 'passed', detail: { value: step.value } };
    case 'tap': {
      const nodes = await dumpUi(ctx);
      if (step.x !== undefined) {
        const screen = screenFromNodes(nodes);
        if (!screen) return { status: 'failed', detail: { error: 'screen-size-unknown' } };
        const point = toScreen(screen, step.x, step.y);
        await tap(ctx, point, nodes);
        return { status: 'passed', detail: point };
      }
      const node = findNode(nodes, step);
      if (!node) return { status: 'failed', detail: { error: 'element-not-found' } };
      const point = centerOf(node);
      await tap(ctx, point, nodes, node);
      return { status: 'passed', detail: point };
    }
    case 'swipe': {
      const screen = screenFromNodes(await dumpUi(ctx));
      if (!screen) return { status: 'failed', detail: { error: 'screen-size-unknown' } };
      const a = toScreen(screen, step.x1, step.y1), b = toScreen(screen, step.x2, step.y2);
      const durationMs = step.durationMs ?? 300;
      await act(ctx, { kind: 'swipe', from: a, to: b, screen, durationMs }, () => ctx.shell(['input', 'swipe', String(a.x), String(a.y), String(b.x), String(b.y), String(durationMs)]));
      return { status: 'passed' };
    }
    case 'assertBounds':
    case 'assertAccessible': {
      const node = findNode(await dumpUi(ctx), step);
      if (!node) return { status: 'failed', detail: { error: 'element-not-found' } };
      if (step.action === 'assertAccessible') {
        const labelled = Boolean(node.text.trim() || node.desc.trim());
        return { status: labelled ? 'passed' : 'failed', detail: { rule: 'node-has-text-or-description', ...(labelled ? {} : { error: 'accessible-label-missing' }), limitation: 'Does not verify TalkBack traversal, contrast or descendant labels.' } };
      }
      const b = node.bounds;
      const within = b.x1 >= 0 && b.y1 >= 0 && b.x2 <= step.width && b.y2 <= step.height;
      return { status: within ? 'passed' : 'failed', detail: { rule: 'node-within-explicit-viewport', bounds: b, ...(within ? {} : { error: 'node-outside-viewport' }), limitation: 'Does not detect text ellipsis or clipping inside the node.' } };
    }
    case 'assertVisible': {
      const node = findNode(await dumpUi(ctx), step);
      return node ? { status: 'passed' } : { status: 'failed', detail: { error: 'element-not-visible' } };
    }
    case 'waitFor': return waitStep(ctx, async () => {
      const timeoutMs = step.timeoutMs ?? DEFAULT_WAIT_MS;
      if (step.focus !== undefined) {
        const now = ctx.now || Date.now;
        const deadline = now() + timeoutMs;
        for (;;) {
          ctx.throwIfAborted?.();
          let line = '';
          try { line = await readFocusLine(ctx.shell); } catch (err) { if (isStop(err)) throw err; /* retry until the deadline */ }
          if (line.includes(step.focus)) return { status: 'passed' };
          if (now() >= deadline) return { status: 'failed', detail: { error: 'wait-timeout', focus: line.slice(0, 200) } };
          await ctx.sleep(POLL_MS);
        }
      }
      const found = await poll(ctx, timeoutMs, (nodes) => findNode(nodes, step));
      return found ? { status: 'passed' } : { status: 'failed', detail: { error: 'wait-timeout' } };
    });
    case 'systemDialog': {
      let hit = null;
      const waited = await waitStep(ctx, async () => {
        hit = await poll(ctx, step.timeoutMs ?? DEFAULT_WAIT_MS, (nodes) => {
          for (const text of step.anyText) {
            const node = findNode(nodes, { text });
            if (node) return { node, text, nodes };
          }
          return null;
        });
        if (hit) return { status: 'passed' };
        return step.optional ? { status: 'passed', detail: { dialog: 'absent' } } : { status: 'failed', detail: { error: 'dialog-not-found' } };
      });
      if (!hit) return waited;
      const point = centerOf(hit.node);
      await tap(ctx, point, hit.nodes, hit.node);
      const detail = { clicked: hit.text, ...point };
      if (step.verify) {
        let out = '';
        try { out = await ctx.shell(SYSTEM_DIALOG_VERIFY[step.verify.dumpsys], { maxBuffer: 2 * 1024 * 1024 }); } catch (err) { if (isStop(err)) throw err; return { status: 'failed', detail: { ...detail, error: 'verify-failed' } }; }
        if (step.verify.contains && !out.includes(step.verify.contains)) return { status: 'failed', detail: { ...detail, error: 'verify-mismatch' } };
        return { status: 'passed', detail: { ...detail, verify: out.slice(0, 2000) } };
      }
      return { status: 'passed', detail };
    }
    default: return { status: 'failed', detail: { error: 'unknown-action' } };
  }
}

/**
 * Runs the steps in order and stops at the first failure.
 * Overall: `failed` > `skipped-manual` > `passed`.
 * @param {Array<Record<string, any>>} steps @param {FlowContext} ctx
 */
export async function runFlow(steps, ctx) {
  const results = [];
  let failed = false;
  for (const [index, step] of steps.entries()) {
    ctx.throwIfAborted?.();
    const started = (ctx.now || Date.now)();
    let outcome;
    try { outcome = await runStep(step, ctx); }
    catch (err) {
      if (isStop(err)) throw err;
      outcome = { status: 'failed', detail: { error: /** @type {any} */ (err)?.code || 'step-failed' } };
    }
    results.push({ index, action: step.action, ...outcome, durationMs: (ctx.now || Date.now)() - started });
    if (outcome.status === 'failed') { failed = true; break; }
  }
  const status = failed ? 'failed' : results.some((r) => r.status === 'skipped-manual') ? 'skipped-manual' : 'passed';
  return { status, steps: results };
}
