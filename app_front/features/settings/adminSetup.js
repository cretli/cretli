import { apiFetchJson } from '../../core/api/runtime.js';
import { getMobileBridge, MOBILE_FEATURES_EVENT } from '../../core/mobileBridge.js';
import { html, render } from 'lit';
import { ADMIN_ORIGIN } from '../../lib/adminOrigin.js';
import { t } from '../../i18n/index.js';

const PHONE_CHECK_MS = 4000;

export function mountAdminSetup() {
  const host = document.getElementById('admin-setup-root');
  if (!host || host.closest('[hidden]') || host.firstElementChild) return;
  const root = document.createElement('div');
  host.append(root);
  /** @type {HTMLIFrameElement | null} The frame the owner sees; a background check never replaces it while it is in use. */
  let shown = null;
  let hovered = false;
  /** @param {boolean} [quiet] Look for a phone that waits for pairing without disturbing the visible page. */
  function refresh(quiet = false) {
    const status = root.querySelector('[role=status]');
    const slot = root.querySelector('[data-frame]');
    if (!quiet) status.textContent = t('settings.adminChecking');
    const frame = document.createElement('iframe');
    frame.title = t('settings.adminTitle');
    frame.allow = 'publickey-credentials-get ' + ADMIN_ORIGIN + '; publickey-credentials-create ' + ADMIN_ORIGIN;
    frame.referrerPolicy = 'no-referrer';
    frame.style.cssText = 'display:block;width:100%;height:13rem;border:0;border-radius:var(--cr-radius-md)';
    if (quiet) {
      // Moving a frame in the document reloads it, so the new one waits in its final parent.
      frame.style.cssText += ';position:absolute;inset:0 0 auto;opacity:0;pointer-events:none';
      frame.style.height = shown?.style.height || '';
      frame.tabIndex = -1;
    }
    frame.src = ADMIN_ORIGIN + '/setup';
    const events = new AbortController();
    const show = () => {
      if (!frame.isConnected || frame === shown) return;
      if (inUse()) { frame.remove(); return; }
      frame.style.position = frame.style.inset = frame.style.opacity = frame.style.pointerEvents = '';
      frame.removeAttribute('tabindex');
      const old = shown;
      shown = frame;
      old?.remove();
      status.textContent = t('settings.adminConnected');
    };
    const timeout = setTimeout(() => {
      if (quiet) frame.remove();
      else status.textContent = t('settings.adminUnavailable');
    }, 8000);
    const observer = new MutationObserver(() => {
      if (frame.isConnected) return;
      clearTimeout(timeout);
      events.abort();
      observer.disconnect();
    });
    observer.observe(host, { childList: true, subtree: true });
    window.addEventListener('message', event => {
      if (event.origin !== ADMIN_ORIGIN || event.source !== frame.contentWindow) return;
      if (event.data?.type === 'cretli-admin-ready') {
        clearTimeout(timeout);
        if (!quiet) status.textContent = t('settings.adminConnected');
        // The page reports its height just after this message; swap once it has settled.
        else setTimeout(show, 200);
        frame.contentWindow.postMessage({type:'cretli-admin-theme', scheme:getComputedStyle(frame).colorScheme}, ADMIN_ORIGIN);
      }
      if (event.data?.type === 'cretli-admin-height' && Number.isFinite(event.data.height)) {
        frame.style.height = Math.min(540, Math.max(100, Math.ceil(event.data.height))) + 'px';
      }
      if (event.data?.type === 'cretli-admin-frame-unsupported') {
        try { sessionStorage.setItem('cretli.adminFrameBlocked', '1'); } catch { /* Storage may be restricted. */ }
      }
      if (event.data?.type === 'cretli-admin-probe-ok') {
        try { sessionStorage.removeItem('cretli.adminFrameBlocked'); } catch { /* Storage may be restricted. */ }
      }
    }, { signal: events.signal });
    if (quiet) { slot.append(frame); return; }
    shown = frame;
    slot.replaceChildren(frame);
  }
  // A click moves the focus into the frame; it stays there during a passkey prompt or while a code is typed.
  const inUse = () => hovered || document.activeElement === shown;
  /** A phone waits for two minutes, so the page looks for it while the owner has it open. */
  function watchForPhone() {
    const slot = root.querySelector('[data-frame]');
    slot.addEventListener('pointerenter', () => { hovered = true; });
    slot.addEventListener('pointerleave', () => { hovered = false; });
    const timer = setInterval(() => {
      if (!root.isConnected) { clearInterval(timer); return; }
      if (document.hidden || !slot.checkVisibility() || inUse() || slot.children.length !== 1) return;
      refresh(true);
    }, PHONE_CHECK_MS);
  }
  let revision = 0;
  async function loadHistory() {
    const target = /** @type {HTMLElement} */ (root.querySelector('[data-history]'));
    const current = ++revision;
    const open = /** @type {HTMLDetailsElement} */ (target.parentElement).open;
    render(open ? t('settings.adminChecking') : null, target);
    if (!open) return;
    try {
      const { items } = await apiFetchJson('/api/admin/history', { method: 'POST' }, 'adminHistory');
      if (current !== revision || !target.isConnected) return;
      render(items.length ? items.map(item => {
        const assessments = Object.entries(item.assessments).flatMap(([lang, rows]) =>
          rows.map(row => html`<div>${lang.toUpperCase()} · ${row.model} · ${t('chat.adminAi_' + row.level)}</div>`));
        return html`<details class="cr-card cr-disclosure" style="overflow-wrap:anywhere">
          <summary><span>${new Date(item.at).toLocaleString()} · ${t('settings.adminHistory_' + item.status)}
            ${item.approvalMethod === 'phone' ? t('settings.adminSignedPhone') :
              item.approvalMethod === 'passkey' ? t('settings.adminSignedWeb') : null}
            ${item.code == null ? null : html` · ${t('settings.adminHistoryCode')} ${item.code}`}</span></summary>
          <div class="cr-hint">ID ${item.ref}</div>
          <pre style="white-space:pre-wrap"><code>${item.command}</code></pre>
          ${assessments.length ? assessments : t('settings.adminHistoryMissing')}
        </details>`;
      }) : t('settings.adminHistoryEmpty'), target);
    } catch {
      if (current === revision) render(t('settings.adminHistoryError'), target);
    }
  }
  const mobile = getMobileBridge();
  const paint = () => render(html`
    <h3 class="settings-section-title">${t('settings.adminTitle')}</h3>
    <div class="cr-card cr-settings-card">
      ${mobile ? null : html`<div class="cr-row">
        <span role="status" class="cr-hint"></span>
        <cr-bar-button @click=${() => refresh()}>${t('settings.adminRefresh')}</cr-bar-button>
      </div>
      <div data-frame style="position:relative"></div>`}
      ${mobile && mobile.supports('adminPhone') ? html`
        <cr-bar-button @click=${async () => {
          const status = root.querySelector('[role=status]');
          status.textContent = t('settings.adminChecking');
          try {
            await mobile.pairAdminPhone();
            status.textContent = '';
          } catch (error) {
            status.textContent = t(error?.code === 'unsupported' ? 'settings.adminPhoneUnsupported' : 'settings.adminPhoneRetry');
          }
        }}>${t('settings.adminPhonePair')}</cr-bar-button>
      ` : null}
      <details class="cr-disclosure">
        <summary>${t('settings.adminGuide')}</summary>
        <ol>
          <li>${t('settings.adminInstall')} <code>cd ~/www/cretli/admin && sha256sum -c SHA256SUMS && sudo ./install.sh --cretli-origin https://your-pc:3011 --lan-address &lt;LAN-IP&gt;</code></li>
          <li>${t('settings.adminTrust')} <code>/usr/local/lib/cretli-admin/cretli-admin-ca.crt</code></li>
          <li>${t('settings.adminPair')}</li>
        </ol>
      </details>
      ${mobile ? html`
        <cr-bar-button @click=${async () => {
          try { await mobile.openExternal(ADMIN_ORIGIN + '/'); }
          catch { root.querySelector('[role=status]').textContent = t('settings.adminUnavailable'); }
        }}>${t('settings.adminExternal')}</cr-bar-button>
        <span role="status" class="cr-hint"></span>
      ` : html`<a target="_blank" rel="noopener noreferrer" href=${ADMIN_ORIGIN + '/'}>${t('settings.adminExternal')}</a>`}
      <details class="cr-disclosure" @toggle=${loadHistory}>
        <summary>${t('settings.adminHistory')}</summary>
        <div class="cr-row"><span class="cr-hint">${t('settings.adminHistoryHint')}</span>
          <cr-bar-button @click=${loadHistory}>${t('settings.adminRefresh')}</cr-bar-button>
        </div>
        <div data-history aria-live="polite"></div>
      </details>
    </div>`, root);
  paint();
  // A late activation may show that the app has no Admin approval; the page stays mounted.
  if (mobile) window.addEventListener(MOBILE_FEATURES_EVENT, paint);
  if (!mobile) { refresh(); watchForPhone(); }
}
