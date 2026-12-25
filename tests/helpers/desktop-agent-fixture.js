/** Shared fixtures for the desktop agent tests: fake clock, controllable mock helper, wired manager. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDesktopService } from '../../lib/desktop/service.js';
import { createDesktopAgent } from '../../lib/desktop/agent-session.js';
import { createDesktopAgentAudit } from '../../lib/desktop/agent-audit.js';

export const tick = (times = 4) => new Promise((resolve) => { let n = 0; const go = () => (++n >= times ? resolve(undefined) : setImmediate(go)); setImmediate(go); });

/** Manual clock: `advance` fires due timers in order, awaiting microtasks between them. */
export function fakeClock(start = Date.now()) {
  let time = start; let seq = 0;
  /** @type {Map<number, { at: number, fn: () => void }>} */
  const timers = new Map();
  return {
    now: () => time,
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { at: time + Math.max(0, ms), fn }); return { id, unref() {} }; },
    clearTimeout(handle) { if (handle) timers.delete(handle.id); },
    async advance(ms) {
      const target = time + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]); time = Math.max(time, due[1].at); due[1].fn(); await tick();
      }
      time = target; await tick();
    },
    pending: () => timers.size,
  };
}

/** A helper whose replies and process exit the test controls. */
export function mockHelper() {
  const h = {
    events: /** @type {any[]} */ ([]),
    closed: false,
    closePromise: /** @type {Promise<void> | null} */ (null),
    handlers: /** @type {Record<string, (event: any) => any>} */ ({}),
    display: { selected: 'mon1', displays: [{ id: 'mon1', primary: true, width: 1920, height: 1080 }] },
    async call(event) {
      h.events.push(event);
      const handler = h.handlers[event.type];
      if (handler) return handler(event);
      return { ok: true, jpeg: Buffer.from('jpeg').toString('base64'), cursorX: 0.5, cursorY: 0.5, display: h.display };
    },
    close() { h.closed = true; return h.closePromise || Promise.resolve(); },
    types: () => h.events.map((e) => e.type),
  };
  return h;
}

export function setup({ enabled = true, policy = true, ownerActive = () => true, helper = mockHelper(), clock = fakeClock(), auditDir, secureInstalled = false, helperPingMs = 1e9, agentOptions = {} } = {}) {
  /** @type {any[]} */
  const launches = [];
  const dir = auditDir || fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-desktop-agent-audit-'));
  const service = createDesktopService({
    enabled, supported: true, now: clock.now, helperPingMs,
    launch: (options) => { launches.push(options || {}); return helper; },
    secure: { status: () => ({ installed: secureInstalled, current: secureInstalled, enabled: secureInstalled }), token: () => (secureInstalled ? 'secure-token' : null) },
  });
  const state = { policy, enabled, ownerActive };
  const audit = createDesktopAgentAudit({ dir, now: clock.now });
  const agent = createDesktopAgent({
    service, audit, policy: () => state.policy, isOwnerActive: (id) => state.ownerActive(id),
    now: clock.now, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, ...agentOptions,
  });
  /** Requests a card and answers it as the owner. */
  async function grant({ chatId = 'chat-1', level = 'control', minutes = 30, actions = 200, ownerSessionId = 'owner-1', workspaceKey = '/work' } = {}) {
    const requested = agent.request({ chatId, workspaceKey, origin: 'interactive-chat' });
    if (!requested.ok) return { requested };
    const answered = await agent.resolve(requested.id, { decision: 'grant', level, minutes, actions }, { chatId, ownerSessionId });
    return { requested, answered };
  }
  return { service, agent, helper, clock, launches, audit, auditDir: dir, state, grant, cleanup() { agent.dispose(); service.dispose(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
