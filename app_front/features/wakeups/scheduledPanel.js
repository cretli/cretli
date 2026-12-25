import '../../components/ui/index.js';
import './scheduled-panel.scss';
import { LitElement, html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import { getCurrentLang, t } from '../../i18n/index.js';
import { archiveChat, cancelWakeup, getScheduledWakeups, rescheduleWakeup } from '../../core/api/index.js';
import { crConfirm } from '../../lib/crDialogs.js';
import { getSharedSpaNavigation } from '../../app/appShell/spaNavigationBridge.js';
import { createWorkspaceMarkerElement } from '../sidebar/sidebarWorkspaceMarker.js';
import { resolveTodoWorkspaceMeta } from '../todo/todoWorkspaceGroups.js';
import { SCHEDULED_CHANGED_EVENT, formatScheduledLong } from './scheduledChats.js';
import { fromLocalInputValue, groupScheduledByDay, scheduledPresets, scheduledProblem, splitScheduled, toLocalInputValue } from './scheduledModel.js';

const POLL_MS = 30_000;
const ACTION_ICONS = { resume_chat: 'mdi-chat-outline', start_todo_chat: 'mdi-chat-plus-outline', notify: 'mdi-bell-outline' };
const PRESET_KEYS = { hour: 'scheduled.presetHour', evening: 'scheduled.presetEvening', tomorrow: 'scheduled.presetTomorrow', week: 'scheduled.presetWeek' };
const STATE_TONES = { resumed: 'success', blocked: 'error', expired: 'warn' };

/** @param {string} text */
const capitalized = (text) => text.charAt(0).toLocaleUpperCase(getCurrentLang()) + text.slice(1);

/** Everything postponed in time, across all projects: grouped by day, history folded. */
class CrScheduledPanel extends LitElement {
  static properties = {
    items: { state: true },
    error: { state: true },
    loaded: { state: true },
    editing: { state: true },
    editError: { state: true },
  };

  createRenderRoot() { return this; }

  constructor() {
    super();
    /** @type {Array<Record<string, any>>} */
    this.items = [];
    this.error = '';
    this.loaded = false;
    /** @type {Record<string, any> | null} */
    this.editing = null;
    this.editError = '';
    this.onLanguage = () => this.requestUpdate();
    /** @type {any} */
    this.timer = null;
    /** @type {any} */
    this.menu = null;
    /** @type {Record<string, any> | null} */
    this.menuRow = null;
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cr-lang-changed', this.onLanguage);
    window.addEventListener('cretli-workspace-updated', this.onLanguage);
    this.timer = setInterval(() => { if (this.isShown()) void this.refresh(); }, POLL_MS);
  }

  disconnectedCallback() {
    clearInterval(this.timer);
    window.removeEventListener('cr-lang-changed', this.onLanguage);
    window.removeEventListener('cretli-workspace-updated', this.onLanguage);
    this.menu?.remove();
    this.menu = null;
    super.disconnectedCallback();
  }

  isShown() {
    return document.visibilityState !== 'hidden' && this.closest('.panel')?.classList.contains('active') === true;
  }

  async refresh() {
    const result = await getScheduledWakeups().catch(() => null);
    this.error = result?.ok ? '' : t('scheduled.loadFailed');
    if (result?.ok) {
      this.items = result.items || [];
      this.loaded = true;
    }
  }

  /** Re-reads the list and the clock marks in the chat list. */
  async changed() {
    window.dispatchEvent(new CustomEvent(SCHEDULED_CHANGED_EVENT));
    await this.refresh();
  }

  /** @param {Record<string, any>} row */
  open(row) {
    const resource = row.chatId ? { type: 'chat', id: row.chatId } : { type: 'todo', id: row.todoId };
    void (/** @type {any} */ (getSharedSpaNavigation()))?.navigate({ panel: resource.type, resource }, { explicit: true });
  }

  /** @param {Record<string, any>} row */
  canOpen(row) { return row.chatId ? !row.chatMissing : !!row.todoId; }

  /** @param {Record<string, any>} row */
  menuItems(row) {
    return [
      ...(this.canOpen(row) ? [{ value: 'open', icon: 'mdi-arrow-right', label: t(row.chatId ? 'wakeups.check_openChat' : 'wakeups.check_openTodo') }] : []),
      ...(row.state === 'armed' && row.dueAt ? [{ value: 'edit', icon: 'mdi-clock-edit-outline', label: t('scheduled.changeTime') }] : []),
      ...(row.state === 'armed' ? [{ value: 'cancel', icon: 'mdi-close', label: t('scheduled.cancel') }] : []),
    ];
  }

  /**
   * One menu on `document.body`, so the scrolling page never clips it.
   * @param {Event} event
   * @param {Record<string, any>} row
   */
  toggleMenu(event, row) {
    event.stopPropagation();
    if (!this.menu) {
      this.menu = document.createElement('cr-dropdown-menu');
      this.menu.id = 'scheduled-row-menu';
      this.menu.showCheck = false;
      this.menu.minWidthPx = 200;
      this.menu.addEventListener('cr-menu-select', (/** @type {any} */ selected) => {
        const target = this.menuRow;
        if (!target) return;
        if (selected.detail?.value === 'open') this.open(target);
        else if (selected.detail?.value === 'edit') void this.edit(target);
        else if (selected.detail?.value === 'cancel') void this.cancel(target);
      });
      document.body.append(this.menu);
    }
    const same = this.menuRow?.id === row.id;
    this.menuRow = row;
    this.menu.items = this.menuItems(row);
    if (same) this.menu.toggle(event.currentTarget);
    else void this.menu.show(event.currentTarget);
  }

  /** @param {Record<string, any>} row */
  async cancel(row) {
    if (!(await crConfirm(t('scheduled.cancelConfirm', { title: row.title }), { confirmLabel: t('scheduled.cancel'), cancelLabel: t('scheduled.keep'), danger: true }))) return;
    const result = await cancelWakeup(row.id).catch(() => null);
    await this.changed();
    if (!result?.ok) this.error = t('scheduled.cancelFailed');
  }

  /** @param {Record<string, any>} row */
  async restore(row) {
    const result = await archiveChat(row.chatId, false).catch(() => null);
    await this.changed();
    if (!result?.ok) this.error = t('scheduled.restoreFailed');
  }

  /** @returns {any} */
  dialog() { return this.renderRoot.querySelector('cr-dialog'); }

  /** @param {Record<string, any>} row */
  async edit(row) {
    this.editing = row;
    this.editError = '';
    await this.updateComplete;
    this.dialog()?.show();
  }

  /** @param {string} at */
  applyPreset(at) {
    /** @type {any} */
    const input = this.renderRoot.querySelector('#scheduled-at');
    if (input) input.value = toLocalInputValue(at);
    this.editError = '';
  }

  async saveTime() {
    /** @type {any} */
    const input = this.renderRoot.querySelector('#scheduled-at');
    const at = fromLocalInputValue(input?.getLiveValue?.() ?? input?.value);
    if (!at || !this.editing) { this.editError = t('scheduled.timeInvalid'); return; }
    const result = await rescheduleWakeup(this.editing.id, at).catch(() => null);
    if (!result?.ok) {
      this.editError = t(['invalid_at', 'at_out_of_range'].includes(result?.code || '') ? 'scheduled.timeInvalid' : 'scheduled.saveFailed');
      return;
    }
    this.dialog()?.hide();
    await this.changed();
  }

  /** Project name and icon as in the chat list; a folder outside the registry keeps its own name. */
  renderProject(/** @type {Record<string, any>} */ row) {
    const meta = row.workspaceFolder ? resolveTodoWorkspaceMeta({ workspaceFolder: row.workspaceFolder }) : null;
    const name = meta?.workspace ? meta.name : row.workspaceName;
    if (!name) return nothing;
    return html`<span>${meta?.icon || meta?.color
      ? createWorkspaceMarkerElement(meta)
      : html`<span class="mdi mdi-folder-outline" aria-hidden="true"></span>`}${name}</span>`;
  }

  /**
   * @param {Record<string, any>} row
   * @param {boolean} pending
   */
  renderRow(row, pending) {
    const problem = pending ? scheduledProblem(row) : '';
    const lang = getCurrentLang();
    const at = row.dueAt ? new Date(row.dueAt) : null;
    const menu = this.menuItems(row).length > 0;
    return html`<li class="scheduled-row" data-scheduled-id=${row.id}>
      <time class="scheduled-time" datetime=${row.dueAt || nothing} title=${formatScheduledLong(row.dueAt, lang) || nothing}>
        ${at ? html`${pending ? nothing : html`<span>${at.toLocaleDateString(lang, { day: 'numeric', month: 'short' })}</span>`}
          <span>${at.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })}</span>`
          : html`<span class="mdi mdi-timer-sand" aria-hidden="true"></span>`}
      </time>
      <div class="scheduled-main">
        ${this.canOpen(row)
          ? html`<button type="button" class="scheduled-title" @click=${() => this.open(row)}>${row.title}</button>`
          : html`<span class="scheduled-title">${row.title}</span>`}
        <div class="scheduled-meta">
          ${pending ? nothing : html`<cr-badge tone=${STATE_TONES[row.state] || 'neutral'}>${t(`wakeups.state_${row.state}`)}</cr-badge>`}
          <span><span class="mdi ${ACTION_ICONS[row.actionType] || 'mdi-clock-outline'}" aria-hidden="true"></span>${row.chatTitle || t(`wakeups.check_action_${row.actionType}`)}</span>
          ${this.renderProject(row)}
        </div>
        ${problem ? html`<div class="cr-alert scheduled-problem" role="status">
          <span>${t(`scheduled.problem_${problem}`)}</span>
          ${problem === 'archived' ? html`<cr-bar-button variant="primary" @click=${() => this.restore(row)}>${t('scheduled.restore')}</cr-bar-button>` : nothing}
        </div>` : nothing}
        ${row.state === 'blocked' || row.state === 'expired' ? html`<p class="cr-hint">${t(`scheduled.ended_${row.state}`)}</p>` : nothing}
        ${row.brief ? html`<details class="cr-disclosure cr-disclosure--compact scheduled-brief">
          <summary>${t('scheduled.details')}</summary><p>${row.brief}</p>
        </details>` : nothing}
      </div>
      ${menu ? html`<cr-icon-button data-scheduled-menu aria-label=${t('scheduled.actions', { title: row.title })} title=${t('scheduled.actionsShort')}
        @click=${(/** @type {Event} */ event) => this.toggleMenu(event, row)}><span class="mdi mdi-dots-vertical" aria-hidden="true"></span></cr-icon-button>` : nothing}
    </li>`;
  }

  /** @param {Array<Record<string, any>>} rows @param {boolean} pending */
  renderRows(rows, pending) {
    return html`<ul class="cr-card scheduled-rows">${repeat(rows, (row) => row.id, (row) => this.renderRow(row, pending))}</ul>`;
  }

  /** @param {ReturnType<typeof groupScheduledByDay>[number]} group */
  renderDay(group) {
    const lang = getCurrentLang();
    const relative = group.date ? capitalized(new Intl.RelativeTimeFormat(lang, { numeric: 'auto' }).format(group.days, 'day')) : '';
    const date = group.date?.toLocaleDateString(lang, { weekday: 'long', day: 'numeric', month: 'long' }) || '';
    return html`<section class="scheduled-day" data-scheduled-day=${group.key}>
      <h3>${relative || t('scheduled.onCondition')}${date ? html` <span>${date}</span>` : nothing}</h3>
      ${this.renderRows(group.rows, true)}
    </section>`;
  }

  renderDialog() {
    const lang = getCurrentLang();
    return html`<cr-dialog .heading=${t('scheduled.changeTime')}>
      ${this.editing ? html`<div class="scheduled-edit">
        <cr-form-field>
          <label slot="label" for="scheduled-at">${this.editing.title}</label>
          <cr-bar-input id="scheduled-at" type="datetime-local" aria-label=${t('scheduled.changeTime')} .value=${toLocalInputValue(this.editing.dueAt)}></cr-bar-input>
          <span slot="error" role="alert">${this.editError}</span>
        </cr-form-field>
        <div class="scheduled-presets" role="group" aria-label=${t('scheduled.presets')}>
          ${scheduledPresets().map((preset) => html`<cr-bar-button data-preset=${preset.id} title=${formatScheduledLong(preset.at, lang)}
            @click=${() => this.applyPreset(preset.at)}>${t(PRESET_KEYS[preset.id])}</cr-bar-button>`)}
        </div>
      </div>` : nothing}
      <div slot="actions">
        <cr-bar-button @click=${() => this.dialog()?.hide()}>${t('common.cancel')}</cr-bar-button>
        <cr-bar-button variant="primary" @click=${() => this.saveTime()}>${t('wakeups.save')}</cr-bar-button>
      </div>
    </cr-dialog>`;
  }

  render() {
    const { pending, history } = splitScheduled(this.items);
    return html`<div class="scheduled-view" aria-busy=${String(!this.loaded && !this.error)}>
      <p class="cr-hint">${t('scheduled.hint')}</p>
      ${this.error ? html`<p class="cr-alert" data-tone="error" role="alert">${this.error}</p>` : nothing}
      ${!this.loaded && !this.error ? html`<cr-skeleton variant="card"></cr-skeleton>` : nothing}
      ${repeat(groupScheduledByDay(pending), (group) => group.key, (group) => this.renderDay(group))}
      ${this.loaded && !pending.length ? html`<div class="cr-card scheduled-empty">
        <span class="mdi mdi-clock-outline" aria-hidden="true"></span><p>${t('scheduled.empty')}</p>
      </div>` : nothing}
      ${history.length ? html`<details class="cr-disclosure scheduled-history">
        <summary>${t('scheduled.history', { count: history.length })}</summary>
        ${this.renderRows(history, false)}
      </details>` : nothing}
      ${this.renderDialog()}
    </div>`;
  }
}

if (!customElements.get('cr-scheduled-panel')) customElements.define('cr-scheduled-panel', CrScheduledPanel);

export function refreshScheduledPanel() {
  void (/** @type {any} */ (document.querySelector('cr-scheduled-panel')))?.refresh?.();
}
