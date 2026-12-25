import { fillHumanLogin } from '../../extensions/cretli-chrome/human-login.js';
import { BROWSER_SYSTEM_OWNER_ID } from './constants.js';
import { BrowserError } from './errors.js';

// Browser tools can adopt a sibling tab or list the owner's other sessions.
// Reserve the owner before any asynchronous work, including tool authorization.
const running = new Map();
const locks = new Map();
const chrome = Symbol('shared Chrome profile');
export function chromeHandedOff() { return locks.has(chrome); }

export async function withAgentAccess(owner, run) {
  const key = owner ?? chrome;
  if (locks.has(key)) throw new BrowserError('human-control', 'Wait for the human to return control.', 423);
  running.set(key, (running.get(key) || 0) + 1);
  try { return await run(); }
  finally {
    const n = running.get(key) - 1;
    if (n) running.set(key, n);
    else running.delete(key);
  }
}

export function forgetHandoff(session) {
  if (locks.get(session.ownerSessionId)?.session === session) locks.delete(session.ownerSessionId);
}

/** Runs in the page: what the card has to offer and how wide the content is. Never returns field values. */
export function describePage() {
  const visible = field => field.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const login = [...document.querySelectorAll('input[type=password]')].some(visible);
  const text = login ? '' : (document.body?.innerText || '').slice(0, 20000);
  return {
    login,
    securityKey: /security key|passkey|klucz\w* (bezpieczeństwa|zabezpieczeń|dostępu)/i.test(text),
    width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0),
  };
}

const PAGE_CHECK_MS = 1000;
const MAX_FIT_WIDTH = 1280;
const MAX_FITS_PER_PAGE = 3;

/** A page that cannot be inspected (busy, navigating) still gets its picture, so failures yield null. */
async function inspectPage(tab) {
  let timer;
  try {
    return await Promise.race([
      tab.page.evaluate(describePage),
      new Promise(resolve => { timer = setTimeout(resolve, PAGE_CHECK_MS, null); }),
    ]) || null;
  } catch { return null; } finally { clearTimeout(timer); }
}

/**
 * The card cannot scroll sideways: widen a page that overflows its viewport so all of it is in the picture.
 * Bounded per page, because a layout may grow together with the viewport.
 */
async function fitPage(lock, contentWidth, stillHeld) {
  const { page } = lock.tab;
  const size = page.viewportSize?.();
  const width = Math.min(MAX_FIT_WIDTH, Math.ceil(Number(contentWidth) || 0));
  if (!size || width <= size.width + 1) return;
  const url = page.url();
  if (lock.fitUrl !== url) { lock.fitUrl = url; lock.fits = 0; }
  if (lock.fits >= MAX_FITS_PER_PAGE || !stillHeld()) return;
  lock.fits++;
  lock.originalSize ??= size;
  await page.setViewportSize({ width, height: size.height }).catch(() => {});
  // Control may have been returned while the page was resizing.
  if (!stillHeld()) await restoreSize(lock);
}

async function restoreSize(lock) {
  if (lock.originalSize && !lock.tab.page.isClosed?.()) await lock.tab.page.setViewportSize(lock.originalSize).catch(() => {});
}

// Only these controlled failures may be exposed to the UI.
export class HandoffError extends Error {}

function secureOrigin(tab) {
  if (!tab || tab.page.isClosed?.()) throw new HandoffError('missing');
  const url = new URL(tab.page.url());
  if (url.protocol !== 'https:') throw new HandoffError('insecure');
  return url.origin;
}

export async function handoffAction({ manager, owner, item, body, chromeTarget, chromeLogin, settle }) {
  const { action } = body;
  const { browserSessionId, browserTabId, tabId } = item.props;
  const key = tabId ? chrome : owner;
  const lock = locks.get(key);
  if (!owner || item.state !== 'live' || item.type !== 'browser_handoff') throw new HandoffError('missing');
  if (lock && (lock.id !== item.id || lock.owner !== owner)) throw new HandoffError('locked');
  if (!lock && [...locks.values()].some(entry => entry.id === item.id)) throw new HandoffError('missing');
  if (action === 'start') {
    if (lock) return { origin: lock.tab ? secureOrigin(lock.tab) : lock.origin };
    if (running.has(key)) throw new HandoffError('busy');
    if (tabId) {
      const origin = chromeTarget(item.chatId, tabId);
      if (!origin) throw new HandoffError('chromeError');
      locks.set(key, { id: item.id, chatId: item.chatId, owner, origin, pending: 0 });
      return { origin };
    }
    const session = manager.sessions.get(browserSessionId);
    if (!session || session.closing || session.chatId !== item.chatId) throw new HandoffError('missing');
    // A run without an open UI (for example resumed after a server restart) uses
    // the isolated system owner. The human owner of this chat may take that
    // session over; a session of another login never changes hands.
    const systemOwned = session.ownerSessionId === BROWSER_SYSTEM_OWNER_ID;
    if (!systemOwned && session.ownerSessionId !== owner) throw new HandoffError('owner');
    if (systemOwned && (running.has(BROWSER_SYSTEM_OWNER_ID) || locks.has(BROWSER_SYSTEM_OWNER_ID))) throw new HandoffError('busy');
    if (session.external) throw new HandoffError('external');
    if (session.har?.enabled) throw new HandoffError('recording');
    const tab = session.tabs.get(browserTabId);
    const origin = secureOrigin(tab);
    if ([...session.tabs.values()].some(t => t.debuggerCdpSession || manager.tracing.isActive(t.id))) throw new HandoffError('diagnostics');
    // From here on the page may hold the human's login, so later UI-less runs
    // must not reach it through the shared system owner.
    if (systemOwned) session.ownerSessionId = owner;
    locks.set(key, { id: item.id, owner, origin, session, tab, pending: 0 });
    return { origin };
  }
  if (!lock) {
    if (action === 'cancel') {
      const session = browserSessionId && manager?.sessions.get(browserSessionId);
      if (session && session.ownerSessionId !== owner && session.ownerSessionId !== BROWSER_SYSTEM_OWNER_ID) throw new HandoffError('owner');
      return settle(false);
    }
    throw new HandoffError('missing');
  }
  const { session, tab } = lock;
  if (action === 'finish' || action === 'cancel') {
    if (lock.pending) throw new HandoffError('busy');
    if (session) {
      if (action === 'finish' && (!session.tabs.has(tab.id) || session.chatId !== item.chatId)) throw new HandoffError('missing');
      for (const t of session.tabs.values()) {
        t.console.clear();
        t.network.clear();
        t.dialogs.clear();
        // Keep manual documents inaccessible until policy-checked navigation.
        t.manualDocument = true;
      }
    }
    locks.delete(key);
    if (session) await restoreSize(lock);
    return settle(action === 'finish');
  }
  if (action === 'login') {
    const { username, password } = body.event || {};
    const origin = body.origin;
    if (lock.pending || typeof username !== 'string' || typeof password !== 'string'
        || !password || password.length > 4096 || username.length > 1024
        || !origin || (tabId ? lock.origin !== origin || lock.chatId !== item.chatId
          : session.chatId !== item.chatId || session.tabs.get(tab.id) !== tab || secureOrigin(tab) !== origin)) {
      throw new HandoffError('loginError');
    }
    lock.pending++;
    try {
      const filled = tabId ? await chromeLogin(item.chatId, tabId, origin, username, password)
        : await tab.page.evaluate(fillHumanLogin, { origin, username, password });
      if (filled !== true) throw new HandoffError('loginError');
      return { filled: true };
    } finally { lock.pending--; }
  }
  if (!session || session.chatId !== item.chatId || session.tabs.get(tab.id) !== tab) throw new HandoffError('missing');
  const scope = { workspaceFile: session.workspaceFile, workspaceFolder: session.workspaceFolder, cwd: session.cwd };
  if (action === 'input') lock.pending++;
  try {
    const origin = secureOrigin(tab);
    if (action === 'frame') {
      const held = () => locks.get(key) === lock;
      const info = await inspectPage(tab);
      if (info) await fitPage(lock, info.width, held);
      const frame = await manager.screenshot(session.id, tab.id, owner, { ...scope, force: true });
      if (!held() || secureOrigin(tab) !== origin) throw new Error('changed');
      return { origin, image: frame.data, ...(info ? { login: info.login === true, securityKey: info.securityKey === true } : {}) };
    }
    const e = body.event;
    if (action !== 'input' || origin !== body.origin || !e ||
        !['pointer', 'scroll', 'key'].includes(e.kind)) throw new Error('invalid');
    if (e.kind === 'key' && (e.action === 'type'
      ? typeof e.text !== 'string' || e.text.length > 4096
      : e.action !== 'press' || !['Enter', 'Backspace', 'PageUp', 'PageDown'].includes(e.key))) throw new Error('invalid');
    const input = e.kind === 'key' ? { kind: 'key', action: e.action, key: e.key, text: e.text }
      : { kind: e.kind, point: e.point, preview: e.preview, deltaX: e.deltaX, deltaY: e.deltaY };
    await manager.dispatchInput(session.id, tab.id, owner, input, { ...scope, manualBrowsing: true, handoffOrigin: origin });
    return {};
  } finally { if (action === 'input') lock.pending--; }
}

export function hasHandoff() { return locks.size > 0; }
export function releaseChromeOwner(owner) {
  if (locks.get(chrome)?.owner === owner) locks.delete(chrome);
}

export function releaseChromeChat(chatId) {
  if (locks.get(chrome)?.chatId === chatId) locks.delete(chrome);
}
