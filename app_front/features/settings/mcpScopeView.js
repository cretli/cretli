/**
 * Settings → MCP: availability scope picker (all of Cretli or selected
 * workspaces) and the effective-availability matrix of one server.
 *
 * The picker is plain markup inside the MCP form; its state lives in the
 * controls (two `cr-radio` + one `cr-checkbox` per workspace). Pure helpers
 * ({@link selectionFromScope}, {@link scopeFromSelection}, {@link scopeBadgeName})
 * carry the round-trip rules so they can be tested without a DOM.
 */

import { t } from '../../i18n/index.js';

/** @typedef {{ id?: string, workspaceFile?: string, label?: string, folder?: string, name?: string }} McpWorkspace */
/** @typedef {{ id: string, label: string }} ScopeOption */

/**
 * Picker options from `/api/workspaces` rows, keyed the way scopes are stored.
 * @param {McpWorkspace[]} workspaces
 * @returns {ScopeOption[]}
 */
export function scopeOptionsFrom(workspaces) {
  /** @type {ScopeOption[]} */
  const out = [];
  const seen = new Set();
  for (const row of workspaces || []) {
    const id = String(row.id || row.workspaceFile || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: String(row.label || row.name || row.workspaceFile || row.folder || id).split('/').pop() || id });
  }
  return out;
}

/**
 * @param {unknown} scope stored scope: 'all' | string[]
 * @returns {{ mode: 'all' | 'selected', ids: string[] }}
 */
export function selectionFromScope(scope) {
  if (!Array.isArray(scope)) return { mode: 'all', ids: [] };
  return { mode: 'selected', ids: [...new Set(scope.map((id) => String(id || '').trim()).filter(Boolean))] };
}

/**
 * @param {'all' | 'selected'} mode
 * @param {string[]} ids
 * @returns {'all' | string[]} an empty array means "available nowhere"
 */
export function scopeFromSelection(mode, ids) {
  if (mode !== 'selected') return 'all';
  return [...new Set((ids || []).map((id) => String(id || '').trim()).filter(Boolean))];
}

/**
 * Name shown in the section scope badge for a scope.
 * @param {'all' | string[]} scope
 * @param {ScopeOption[]} options
 * @returns {string}
 */
export function scopeBadgeName(scope, options) {
  if (!Array.isArray(scope)) return t('settings.mcpAllWorkspaces');
  if (scope.length === 0) return t('settings.mcpScopeNone');
  if (scope.length === 1) return options.find((row) => row.id === scope[0])?.label || scope[0].split('/').pop() || scope[0];
  return t('settings.mcpScopeCount', { count: scope.length });
}

/**
 * Markup of the picker (no workspace list yet when there are none registered).
 * @param {ScopeOption[]} options
 * @param {(value: unknown) => string} escapeHtml
 * @param {(value: unknown) => string} escapeAttr
 * @returns {string}
 */
export function renderScopePickerHtml(options, escapeHtml, escapeAttr) {
  const checks = options.map((row) => (
    `<cr-checkbox data-scope-workspace="${escapeAttr(row.id)}" title="${escapeAttr(row.id)}">${escapeHtml(row.label)}</cr-checkbox>`
  )).join('');
  return `<div id="mcp-form-scope" class="mcp-scope-picker">
      <div class="mcp-scope-modes" role="radiogroup" aria-label="${escapeAttr(t('settings.mcpAvailabilityLabel'))}">
        <cr-radio name="mcp-scope-mode" value="all" checked>${escapeHtml(t('settings.mcpScopeModeAll'))}</cr-radio>
        <cr-radio name="mcp-scope-mode" value="selected">${escapeHtml(t('settings.mcpScopeModeSelected'))}</cr-radio>
      </div>
      <div class="mcp-scope-list" data-scope-list hidden>${checks}</div>
      <p class="cr-hint" data-tone="warning" data-scope-empty hidden>${escapeHtml(t('settings.mcpScopeEmptyWarning'))}</p>
    </div>`;
}

/**
 * @param {Element | null} picker
 * @returns {'all' | 'selected'}
 */
function readMode(picker) {
  const radios = [...(picker?.querySelectorAll('cr-radio[name="mcp-scope-mode"]') || [])];
  const checked = radios.find((el) => /** @type {any} */ (el).checked === true);
  return checked?.getAttribute('value') === 'selected' ? 'selected' : 'all';
}

/**
 * Current scope of the form picker.
 * @param {ParentNode} root
 * @returns {'all' | string[]}
 */
export function readScopePicker(root) {
  const picker = root.querySelector('#mcp-form-scope');
  if (!picker) return 'all';
  const ids = [...picker.querySelectorAll('[data-scope-workspace]')]
    .filter((el) => /** @type {any} */ (el).checked === true)
    .map((el) => el.getAttribute('data-scope-workspace') || '');
  return scopeFromSelection(readMode(picker), ids);
}

/**
 * Options as the picker shows them (registered workspaces plus unknown ids), with their labels.
 * @param {ParentNode} root
 * @returns {ScopeOption[]}
 */
export function readPickerOptions(root) {
  const picker = root.querySelector('#mcp-form-scope');
  if (!picker) return [];
  return [...picker.querySelectorAll('[data-scope-workspace]')].map((el) => ({
    id: el.getAttribute('data-scope-workspace') || '',
    label: String(el.textContent || '').trim(),
  }));
}

/**
 * Show the list only in "selected" mode and warn when nothing is selected.
 * @param {ParentNode} root
 */
export function syncScopePicker(root) {
  const picker = root.querySelector('#mcp-form-scope');
  if (!picker) return;
  const selected = readMode(picker) === 'selected';
  const list = /** @type {HTMLElement | null} */ (picker.querySelector('[data-scope-list]'));
  if (list) list.hidden = !selected;
  const warning = /** @type {HTMLElement | null} */ (picker.querySelector('[data-scope-empty]'));
  const scope = readScopePicker(root);
  if (warning) warning.hidden = !(Array.isArray(scope) && scope.length === 0);
}

/**
 * Load a stored scope into the picker. Ids that are not registered workspaces
 * (a removed workspace, a hand-written mcp.json entry) get their own checked
 * box, so saving the form never drops them silently.
 * @param {ParentNode} root
 * @param {unknown} scope
 */
export function writeScopePicker(root, scope) {
  const picker = root.querySelector('#mcp-form-scope');
  if (!picker) return;
  const { mode, ids } = selectionFromScope(scope);
  picker.querySelectorAll('cr-radio[name="mcp-scope-mode"]').forEach((el) => {
    /** @type {any} */ (el).checked = el.getAttribute('value') === mode;
  });
  picker.querySelectorAll('[data-scope-extra]').forEach((el) => el.remove());
  const boxes = [...picker.querySelectorAll('[data-scope-workspace]')];
  for (const el of boxes) /** @type {any} */ (el).checked = ids.includes(el.getAttribute('data-scope-workspace') || '');
  const known = new Set(boxes.map((el) => el.getAttribute('data-scope-workspace') || ''));
  const list = picker.querySelector('[data-scope-list]');
  for (const id of ids) {
    if (known.has(id) || !list || typeof document === 'undefined') continue;
    const box = /** @type {any} */ (document.createElement('cr-checkbox'));
    box.setAttribute('data-scope-workspace', id);
    box.setAttribute('data-scope-extra', '');
    box.setAttribute('title', id);
    box.textContent = t('settings.mcpScopeUnknownWorkspace', { id: id.split('/').pop() || id });
    box.checked = true;
    list.append(box);
  }
  syncScopePicker(root);
}

/**
 * Bind change events of the picker controls.
 * @param {ParentNode} root
 * @param {() => void} onChange
 */
export function bindScopePicker(root, onChange) {
  const picker = root.querySelector('#mcp-form-scope');
  if (!picker) return;
  const handle = () => {
    syncScopePicker(root);
    onChange();
  };
  // Workspace boxes added later (unknown ids) bubble their change to the picker.
  picker.addEventListener('cr-change', handle);
}

/**
 * Card line "Available in: …" from the stored scope.
 * @param {{ enabled?: boolean, scope?: unknown }} server
 * @param {ScopeOption[]} options
 * @returns {{ text: string, warning: boolean }}
 */
export function availabilitySummary(server, options) {
  if (!Array.isArray(server.scope)) return { text: t('settings.mcpAvailableInAll'), warning: false };
  if (server.scope.length === 0) return { text: t('settings.mcpAvailableInNone'), warning: true };
  const total = options.length;
  const registered = server.scope.filter((id) => options.some((row) => row.id === id)).length;
  return { text: t('settings.mcpAvailableInCount', { count: server.scope.length, total: Math.max(total, registered) }), warning: false };
}

/**
 * @param {string} tag
 * @param {string} className
 * @param {unknown} [text]
 * @returns {HTMLElement}
 */
function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = String(text);
  return el;
}

/**
 * @param {string} reason
 * @returns {string}
 */
function reasonTone(reason) {
  if (reason === 'available') return 'success';
  if (reason === 'disabled' || reason === 'operator_isolated') return 'muted';
  return 'warning';
}

/**
 * Load and draw the workspace x harness matrix of one server into `box`.
 * Only the harnesses the server is enabled for are shown as cells; every
 * other harness is excluded by definition.
 *
 * @param {HTMLElement} box
 * @param {string} serverId
 * @param {{ harnesses?: string[] }} server
 * @param {(path: string) => Promise<{ status: number, json: any }>} api
 * @param {string[][]} harnessNames [id, label] pairs
 */
export async function loadAvailabilityMatrix(box, serverId, server, api, harnessNames) {
  box.replaceChildren(node('p', 'cr-hint', t('settings.mcpLoading')));
  const res = await api(`/api/mcp/servers/${encodeURIComponent(serverId)}/availability`);
  if (!res.json?.ok) {
    box.replaceChildren(node('p', 'cr-hint', res.json?.error || t('settings.mcpLoadError')));
    return;
  }
  const harnesses = Array.isArray(server.harnesses) && server.harnesses.length ? server.harnesses : [];
  const label = (id) => harnessNames.find(([hid]) => hid === id)?.[1] || id;
  const rows = Array.isArray(res.json.rows) ? res.json.rows : [];
  const parts = [node('p', 'cr-hint', t('settings.mcpAvailabilityHint'))];
  if (!rows.length) {
    parts.push(node('p', 'cr-hint', t('settings.mcpAvailabilityNoWorkspaces')));
  } else {
    const list = node('ul', 'mcp-availability-list');
    for (const row of rows) {
      const item = node('li', '');
      item.append(node('span', 'mcp-availability-workspace', row.label || row.workspaceId));
      item.title = row.workspaceId;
      const cells = (row.harnesses || []).filter((cell) => harnesses.length === 0 || harnesses.includes(cell.harness));
      // One shared reason (scope, disabled) is shown once instead of per harness.
      const reasons = new Set(cells.map((cell) => cell.reason));
      if (cells.length === 0 || (reasons.size === 1 && !reasons.has('available'))) {
        const reason = cells[0]?.reason || 'harness_excluded';
        const badge = node('span', 'mcp-badge', t(`settings.mcpAvailabilityReason_${reason}`));
        badge.dataset.tone = reasonTone(reason);
        item.append(badge);
      } else {
        for (const cell of cells) {
          const badge = node('span', 'mcp-badge', `${label(cell.harness)}${cell.reason === 'available' ? '' : `: ${t(`settings.mcpAvailabilityReason_${cell.reason}`)}`}`);
          badge.dataset.tone = reasonTone(cell.reason);
          item.append(badge);
        }
      }
      list.append(item);
    }
    parts.push(list);
  }
  parts.push(renderChatCheck(serverId, api));
  box.replaceChildren(...parts);
}

/**
 * "Check an open chat": the verdict for one chat and whether its current
 * tool list already contains the server.
 * @param {string} serverId
 * @param {(path: string) => Promise<{ status: number, json: any }>} api
 * @returns {HTMLElement}
 */
function renderChatCheck(serverId, api) {
  const wrap = node('div', 'cr-row mcp-availability-chat');
  const input = /** @type {any} */ (document.createElement('cr-bar-input'));
  input.setAttribute('placeholder', t('settings.mcpAvailabilityChatPlaceholder'));
  input.setAttribute('aria-label', t('settings.mcpAvailabilityChatLabel'));
  const button = node('cr-bar-button', '', t('settings.mcpAvailabilityChatCheck'));
  const out = node('p', 'cr-hint');
  out.hidden = true;
  button.addEventListener('click', async () => {
    const chatId = String(input.value || '').trim();
    if (!chatId) return;
    out.hidden = false;
    out.textContent = t('settings.mcpLoading');
    const res = await api(`/api/mcp/servers/${encodeURIComponent(serverId)}/availability?chatId=${encodeURIComponent(chatId)}`);
    const chat = res.json?.chat;
    if (!res.json?.ok || !chat) {
      out.textContent = res.json?.error || t('settings.mcpLoadError');
      return;
    }
    const verdict = t(`settings.mcpAvailabilityReason_${chat.reason}`);
    const tools = t(`settings.mcpAvailabilityChat_${chat.tools}`);
    out.textContent = [`${chat.harness || '-'} · ${verdict}`, tools, chat.stale ? t('settings.mcpAvailabilityChatStale') : ''].filter(Boolean).join(' · ');
    out.dataset.tone = chat.stale || !chat.available ? 'warning' : '';
  });
  const block = node('div', 'mcp-availability-chat-block');
  wrap.append(input, button);
  block.append(node('span', 'cr-field-label', t('settings.mcpAvailabilityChatLabel')), wrap, out);
  return block;
}
