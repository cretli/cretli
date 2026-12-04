import { LitElement, css, html, nothing } from 'lit';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';
import '../../components/ui/cr-sheet.js';
import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-todo-review-badge.js';
import { t } from '../../i18n/index.js';
import { deferTodo, getTodo, patchTodo } from '../../core/api/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { adoptGlobalMdiStyles } from '../../lib/adoptGlobalMdiStyles.js';
import { preloadMarkdown, renderMarkdownHtml } from '../../lib/render-markdown.js';
import { buildTodoWidgetCard, mergeTodoWidgetItems } from '../chat/widgets/todo/todoWidgetModel.js';
import { todoStatusLabelKey } from '../chat/todoMention.js';
import { todoWorkspaceMatches } from './todoWorkspaceScope.js';
import { buildTodoStepperModel } from './todoPreviewSheetModel.js';

/**
 * Lightweight Todo preview rendered inside `<cr-sheet>` (bottom sheet on mobile, right slide-over on
 * desktop) so the user can inspect a todo, step through its tree with top progress dots, and run
 * quick actions without leaving the chat or opening the full sidebar.
 */
class CrTodoPreviewSheet extends LitElement {
  static properties = {
    open: { type: Boolean, reflect: true },
    todoId: { type: String },
    items: { attribute: false },
    workspaceFolder: { type: String },
    workspaceId: { type: String },
    workspaceFile: { type: String },
    workspaceName: { type: String },
    _detail: { state: true },
    _loadingDetail: { state: true },
    _detailError: { state: true },
    _planRaw: { state: true },
    _busyAction: { state: true },
    _actionError: { state: true },
  };

  static styles = css`
    :host {
      display: contents;
      font-family: var(--cr-font-ui);
      color: var(--cr-text);
    }

    .open-full-btn {
      margin-inline-start: auto;
    }

    .stepper {
      padding: var(--cr-space-2) var(--cr-space-4) var(--cr-space-3);
      border-bottom: 1px solid var(--cr-border-strong);
      background: var(--cr-surface);
      display: flex;
      flex-direction: column;
      gap: var(--cr-space-2);
    }

    .stepper-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--cr-space-2);
      min-width: 0;
    }

    .stepper-crumb {
      display: flex;
      align-items: center;
      gap: var(--cr-space-1);
      min-width: 0;
      font-size: var(--cr-font-size-xs);
      color: var(--cr-text-muted);
    }

    .crumb-parent {
      border: 0;
      padding: 0;
      background: none;
      color: var(--cr-accent);
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      max-width: 14rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .crumb-parent:hover { text-decoration: underline; }

    .stepper-nav {
      display: inline-flex;
      align-items: center;
      gap: var(--cr-space-1);
      flex: 0 0 auto;
    }

    .step-nav-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.6rem;
      height: 1.6rem;
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-sm);
      background: var(--cr-bg);
      color: var(--cr-text);
      font: inherit;
      cursor: pointer;
    }

    .step-nav-btn:hover:not(:disabled) { border-color: var(--cr-accent); }
    .step-nav-btn:disabled { opacity: 0.4; cursor: default; }

    .stepper-dots {
      display: flex;
      align-items: center;
      gap: 0;
      overflow-x: auto;
      padding: 0.2rem 0.1rem;
      scrollbar-width: thin;
    }

    .step-node {
      display: inline-flex;
      align-items: center;
      flex: 0 0 auto;
    }

    .step-line {
      width: 1.25rem;
      height: 2px;
      background: var(--cr-border-strong);
      flex: 0 0 auto;
    }

    .step-line.done { background: var(--cr-success); }
    .step-line.parallel { background: transparent; border-top: 2px dashed var(--cr-border-strong); height: 0; }

    .step-dot {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.35rem;
      height: 1.35rem;
      padding: 0;
      border: 0;
      border-radius: 999px;
      background: transparent;
      cursor: pointer;
    }

    .step-dot::before {
      content: '';
      width: 0.6rem;
      height: 0.6rem;
      border-radius: 999px;
      border: 2px solid var(--cr-border-strong);
      background: var(--cr-bg);
      transition: transform var(--cr-transition), border-color var(--cr-transition), background var(--cr-transition);
    }

    .step-dot[data-status='done']::before {
      border-color: var(--cr-success);
      background: var(--cr-success);
    }

    .step-dot[data-status='doing']::before {
      border-color: var(--cr-accent);
      background: var(--cr-accent);
    }

    .step-dot[data-status='ready']::before {
      border-color: var(--cr-accent);
      background: var(--cr-bg);
    }

    .step-dot[data-blocked='true']::before {
      border-color: var(--cr-error);
      background: var(--cr-error);
    }

    .step-dot[aria-current='step']::before {
      transform: scale(1.25);
      border-color: var(--cr-accent);
      box-shadow: 0 0 0 3px var(--cr-bg), 0 0 0 5px var(--cr-accent);
    }

    .step-dot:focus-visible {
      outline: 2px solid var(--cr-accent);
      outline-offset: 2px;
    }

    .lifecycle {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: var(--cr-space-1);
      align-items: start;
    }

    .stage {
      position: relative;
      min-width: 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.25rem;
      text-align: center;
    }

    /* Connector from the previous stage's dot to this one; the dots sit on top of it. */
    .stage + .stage::before {
      content: '';
      position: absolute;
      top: calc(0.325rem + 1px);
      right: 50%;
      width: calc(100% + var(--cr-space-1));
      height: 2px;
      background: var(--cr-border-strong);
    }

    .stage[data-completed='true']::before,
    .stage[data-active='true']::before {
      background: var(--cr-success);
    }

    .stage-dot {
      position: relative;
      width: 0.65rem;
      height: 0.65rem;
      border-radius: 999px;
      border: 2px solid var(--cr-border-strong);
      background: var(--cr-bg);
      z-index: 1;
    }

    .stage[data-completed='true'] .stage-dot {
      border-color: var(--cr-success);
      background: var(--cr-success);
    }

    .stage[data-active='true'] .stage-dot {
      border-color: var(--cr-accent);
      background: var(--cr-accent);
      box-shadow: 0 0 0 3px var(--cr-surface), 0 0 0 5px var(--cr-accent);
    }

    .stage-label {
      font-size: var(--cr-font-size-xs);
      color: var(--cr-text-muted);
      line-height: 1.2;
    }

    .stage[data-active='true'] .stage-label {
      color: var(--cr-text);
      font-weight: 600;
    }

    .meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--cr-space-1) var(--cr-space-2);
      margin-bottom: var(--cr-space-3);
    }

    .chip {
      display: inline-flex;
      align-items: center;
      padding: 0.1rem var(--cr-space-2);
      border: 1px solid var(--cr-border-strong);
      border-radius: 999px;
      font-size: var(--cr-font-size-xs);
      color: var(--cr-text-muted);
      white-space: nowrap;
    }

    .chip.status[data-status='done'] { color: var(--cr-success); border-color: var(--cr-success); }
    .chip.status[data-status='doing'] { color: var(--cr-accent); border-color: var(--cr-accent); }
    .chip.plan-state[data-plan='approved'] { color: var(--cr-success); border-color: var(--cr-success); }
    .chip.plan-state[data-plan='draft'] { color: var(--cr-accent); border-color: var(--cr-accent); }
    .chip.mono { font-family: var(--cr-font-mono); user-select: all; }

    .section {
      margin-bottom: var(--cr-space-4);
    }

    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--cr-space-2);
      margin: 0 0 var(--cr-space-2);
    }

    .section-title {
      margin: 0;
      font-size: var(--cr-font-size-xs);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--cr-text-muted);
    }

    .toggle-link {
      border: 0;
      padding: 0;
      background: none;
      color: var(--cr-accent);
      font: inherit;
      font-size: var(--cr-font-size-xs);
      cursor: pointer;
    }

    .md-box {
      padding: var(--cr-space-3);
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-md);
      background: var(--cr-bg);
      font-size: var(--cr-font-size-sm);
      line-height: 1.5;
      overflow-wrap: anywhere;
    }

    .md-box > :first-child { margin-top: 0; }
    .md-box > :last-child { margin-bottom: 0; }
    .md-box h1, .md-box h2, .md-box h3, .md-box h4 { margin: var(--cr-space-3) 0 var(--cr-space-1); font-size: 1em; font-weight: 600; }
    .md-box ul, .md-box ol { padding-left: 1.25rem; margin: var(--cr-space-1) 0; }
    .md-box pre { padding: var(--cr-space-2); overflow-x: auto; border-radius: var(--cr-radius-sm); background: var(--cr-surface); font-family: var(--cr-font-mono); font-size: 0.85em; }
    .md-box code { font-family: var(--cr-font-mono); font-size: 0.9em; padding: 0 0.2em; border-radius: var(--cr-radius-sm); background: var(--cr-surface); }
    .md-box pre code { padding: 0; background: none; }
    .md-box a { color: var(--cr-accent); }

    pre.md-raw {
      margin: 0;
      padding: var(--cr-space-3);
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-md);
      background: var(--cr-bg);
      font-family: var(--cr-font-mono);
      font-size: var(--cr-font-size-xs);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .muted { color: var(--cr-text-muted); font-size: var(--cr-font-size-sm); margin: 0; }
    .error { color: var(--cr-error); font-size: var(--cr-font-size-sm); margin: var(--cr-space-2) 0 0; }

    .footer-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--cr-space-2);
      padding: var(--cr-space-3) var(--cr-space-4);
      border-top: 1px solid var(--cr-border-strong);
      background: var(--cr-surface);
    }

    @media (max-width: 768px) {
      .stepper { padding: var(--cr-space-2) var(--cr-space-3); }
      .footer-bar { padding: var(--cr-space-2) var(--cr-space-3) var(--cr-space-3); }
      .md-box { padding: var(--cr-space-2) var(--cr-space-3); }
      .md-box ol, .md-box ul { padding-left: 1.1rem; }
    }
  `;

  constructor() {
    super();
    this.open = false;
    this.todoId = '';
    this.items = [];
    this.workspaceFolder = '';
    this.workspaceId = '';
    this.workspaceFile = '';
    this.workspaceName = '';
    this._detail = null;
    this._loadingDetail = false;
    this._detailError = false;
    this._planRaw = false;
    this._busyAction = '';
    this._actionError = '';
    this._loadSeq = 0;
    this._listSeq = 0;
  }

  createRenderRoot() {
    const root = super.createRenderRoot();
    adoptGlobalMdiStyles(/** @type {ShadowRoot} */ (root));
    return root;
  }

  /**
   * Opens the preview sheet for a todo and fetches both its full detail (body + plan) and the
   * workspace's slim todo list so the top stepper has full tree context.
   *
   * @param {{
   *   todoId: string,
   *   items?: Record<string, any>[],
   *   workspaceFolder?: string,
   *   workspaceId?: string,
   *   workspaceFile?: string,
   *   workspaceName?: string,
   * }} options
   */
  openPreview(options) {
    this.todoId = String(options?.todoId || '').trim();
    this.items = Array.isArray(options?.items) ? options.items.slice() : [];
    this.workspaceFolder = String(options?.workspaceFolder || '').trim();
    this.workspaceId = String(options?.workspaceId || '').trim();
    this.workspaceFile = String(options?.workspaceFile || '').trim();
    this.workspaceName = String(options?.workspaceName || '').trim();
    this._detail = null;
    this._detailError = false;
    this._planRaw = false;
    this._actionError = '';
    this.open = true;
    void this._loadDetail(this.todoId);
    void this._loadWorkspaceList();
  }

  close() {
    this.open = false;
  }

  /** @param {string} id */
  selectStep(id) {
    const nextId = String(id || '').trim();
    if (!nextId || nextId === this.todoId) return;
    this.todoId = nextId;
    this._detail = null;
    this._detailError = false;
    this._planRaw = false;
    this._actionError = '';
    void this._loadDetail(nextId);
  }

  async _loadWorkspaceList() {
    const seq = ++this._listSeq;
    try {
      const params = new URLSearchParams({ slim: '1' });
      if (this.workspaceFolder) params.set('workspaceFolder', this.workspaceFolder);
      if (this.workspaceFile) params.set('workspaceFile', this.workspaceFile);
      const response = await cretliApiFetch(`/api/todos?${params.toString()}`, { cache: 'no-store' });
      const data = await response.json().catch(() => null);
      if (seq !== this._listSeq || !response.ok || !Array.isArray(data?.items)) return;
      this.items = data.items;
    } catch { /* Keep the items passed from the widget if the workspace list fails. */ }
  }

  /** @param {string} id */
  async _loadDetail(id) {
    if (!id) return;
    const seq = ++this._loadSeq;
    this._loadingDetail = true;
    this._detailError = false;
    try {
      const explicitWorkspace = Boolean(this.workspaceFolder);
      const data = explicitWorkspace
        ? await getTodo(id, this.workspaceFolder, { explicitWorkspace: true, workspaceId: this.workspaceId || undefined })
        : await getTodo(id);
      if (seq !== this._loadSeq) return;
      if (!data?.item) throw new Error('todo_detail_unavailable');
      this._detail = data.item;
      this.items = mergeTodoWidgetItems(this.items, [data.item]) || [data.item];
      void preloadMarkdown().then(() => this.requestUpdate()).catch(() => {});
    } catch {
      if (seq !== this._loadSeq) return;
      this._detailError = true;
    } finally {
      if (seq === this._loadSeq) this._loadingDetail = false;
    }
  }

  async _openInFullTodoPanel() {
    const id = this.todoId;
    const targetFolder = this.workspaceFolder;
    const targetFile = this.workspaceFile || this.workspaceId;
    this.close();
    if (targetFolder && !todoWorkspaceMatches(targetFolder)) {
      try {
        const { chatRuntime } = await import('../chat/state/chatRuntimeState.js');
        if (typeof chatRuntime.workspaceSwitchHook === 'function') {
          await chatRuntime.workspaceSwitchHook(targetFile, targetFolder);
        }
      } catch { /* Proceed even if workspace switching is unavailable. */ }
    }
    void import('./index.js').then((mod) => mod.openTodo(id));
  }

  /** @param {'approve' | 'ready' | 'defer'} action */
  async _runAction(action) {
    if (!this.todoId || this._busyAction) return;
    const id = this.todoId;
    this._busyAction = action;
    this._actionError = '';
    const explicitWorkspace = Boolean(this.workspaceFolder);
    const scopeFields = explicitWorkspace
      ? { workspaceFolder: this.workspaceFolder, ...(this.workspaceId ? { workspaceId: this.workspaceId } : {}) }
      : {};
    try {
      let result;
      if (action === 'approve') {
        const expectedUpdatedAt = this._detail?.updatedAt || undefined;
        result = await patchTodo(id, { plan: { approvedAt: new Date().toISOString() }, expectedUpdatedAt, ...scopeFields }, { itemOnly: true, explicitWorkspace });
      } else if (action === 'ready') {
        result = await patchTodo(id, { status: 'ready', ...scopeFields }, { itemOnly: true, explicitWorkspace });
      } else if (action === 'defer') {
        result = await deferTodo(id, { itemOnly: true, ...scopeFields, explicitWorkspace });
      }
      if (!result?.ok) {
        this._actionError = String(result?.error || t('chatWidgets.todo.actionError'));
        return;
      }
      const updates = Array.isArray(result.affectedItems) && result.affectedItems.length
        ? result.affectedItems
        : (result.item ? [result.item] : []);
      if (updates.length) {
        this.items = mergeTodoWidgetItems(this.items, updates) || this.items;
        const updatedSelf = updates.find((row) => String(row?.id || '') === id);
        if (updatedSelf && this._detail) this._detail = { ...this._detail, ...updatedSelf };
      }
      void this._loadDetail(id);
    } catch {
      this._actionError = t('chatWidgets.todo.actionError');
    } finally {
      this._busyAction = '';
    }
  }

  /** @param {ReturnType<typeof buildTodoStepperModel>} model */
  renderStepper(model) {
    if (model.mode === 'none') return nothing;
    if (model.mode === 'lifecycle') {
      return html`<div class="stepper" data-todo-preview-stepper="lifecycle">
        <div class="lifecycle" role="list">
          ${model.steps.map((stage) => html`<div class="stage" role="listitem" data-active=${stage.active ? 'true' : 'false'} data-completed=${stage.completed ? 'true' : 'false'}>
            <span class="stage-dot" aria-hidden="true"></span>
            <span class="stage-label">${t(todoStatusLabelKey(stage.status))}</span>
          </div>`)}
        </div>
      </div>`;
    }

    const total = model.steps.length;
    const prevStep = model.activeIndex > 0 ? model.steps[model.activeIndex - 1] : null;
    const nextStep = model.activeIndex >= 0 && model.activeIndex + 1 < total
      ? model.steps[model.activeIndex + 1]
      : (model.viewingParent && total > 0 ? model.steps[0] : null);

    return html`<div class="stepper" data-todo-preview-stepper="steps">
      <div class="stepper-head">
        <div class="stepper-crumb">
          ${!model.viewingParent && model.parent?.id
            ? html`<button type="button" class="crumb-parent" @click=${() => this.selectStep(model.parent.id)}>${model.parent.title || t('chatWidgets.todo.backToParent')}</button><span>›</span>`
            : nothing}
          <span>${model.viewingParent
            ? t('chatWidgets.todo.subtasksCount', { count: String(total) })
            : t('chatWidgets.todo.stepOf', { current: String(model.activeIndex + 1), total: String(total) })}</span>
          ${model.parallel ? html`<span class="chip">${t('chatWidgets.todo.parallelSteps')}</span>` : nothing}
        </div>
        <div class="stepper-nav">
          <button type="button" class="step-nav-btn" aria-label=${t('chatWidgets.todo.prevStep')} ?disabled=${!prevStep}
            @click=${() => prevStep && this.selectStep(prevStep.id)}>‹</button>
          <button type="button" class="step-nav-btn" aria-label=${t('chatWidgets.todo.nextStep')} ?disabled=${!nextStep}
            @click=${() => nextStep && this.selectStep(nextStep.id)}>›</button>
        </div>
      </div>
      <div class="stepper-dots" role="tablist">
        ${model.steps.map((step, index) => html`<span class="step-node">
          ${index > 0 ? html`<span class=${`step-line${model.parallel ? ' parallel' : (model.steps[index - 1].status === 'done' ? ' done' : '')}`} aria-hidden="true"></span>` : nothing}
          <button
            type="button"
            class="step-dot"
            role="tab"
            data-step-id=${step.id}
            data-status=${step.status}
            data-blocked=${step.blocked ? 'true' : 'false'}
            aria-current=${step.active ? 'step' : 'false'}
            aria-label=${step.title || step.id}
            title=${step.title || step.id}
            @click=${() => this.selectStep(step.id)}
          ></button>
        </span>`)}
      </div>
    </div>`;
  }

  render() {
    const card = buildTodoWidgetCard(this.items, this.todoId, {
      workspaceName: this.workspaceName,
      workspaceFolder: this.workspaceFolder,
      workspaceId: this.workspaceId,
      workspaceFile: this.workspaceFile,
    });
    const detail = this._detail;
    const title = detail?.title || (card.found ? card.title : '') || t('chatWidgets.todo.untitled');
    const bodyText = typeof detail?.body === 'string' ? detail.body.trim() : '';
    const planText = typeof detail?.plan?.markdown === 'string' ? detail.plan.markdown.trim() : '';
    const stepper = buildTodoStepperModel(this.items, this.todoId);
    // The lifecycle track already shows the status, so the status chip would only repeat it.
    const showStatusChip = stepper.mode !== 'lifecycle';

    return html`<cr-sheet
      ?open=${this.open}
      .heading=${title}
      .closeLabel=${t('chatWidgets.todo.previewClose')}
      @cr-sheet-close=${() => { this.open = false; }}
    >
      <div slot="top">${this.renderStepper(stepper)}</div>

      ${card.found ? html`<div class="meta">
        ${showStatusChip ? html`<span class="chip status" data-status=${card.status}>${card.statusKey ? t(card.statusKey) : card.status}</span>` : nothing}
        ${card.priorityKey ? html`<span class="chip">${t('chatWidgets.todo.priority', { priority: t(card.priorityKey) })}</span>` : nothing}
        <span class="chip plan-state" data-plan=${card.plan}>${t('chatWidgets.todo.planLabel', { state: card.planInherited ? t('chatWidgets.todo.planInherited') : t(card.planKey) })}</span>
        ${card.progress.total ? html`<span class="chip">${t('chatWidgets.todo.progress', { done: String(card.progress.done), total: String(card.progress.total) })}</span>` : nothing}
        <cr-todo-review-badge compact .item=${card.item} ?hasChildren=${card.progress.total > 0}></cr-todo-review-badge>
        <span class="chip mono" title=${card.id}>#${card.id.slice(0, 8)}</span>
      </div>` : nothing}

      ${this._loadingDetail && !detail ? html`<p class="muted">${t('chatWidgets.loading')}</p>` : nothing}
      ${this._detailError ? html`<p class="error" role="alert">${t('chatWidgets.todo.loadError')}</p>` : nothing}

      ${detail ? html`
        <section class="section">
          <div class="section-head"><h3 class="section-title">${t('chatWidgets.todo.description')}</h3></div>
          ${bodyText
            ? html`<div class="md-box">${unsafeHTML(renderMarkdownHtml(bodyText))}</div>`
            : html`<p class="muted">${t('chatWidgets.todo.noDescription')}</p>`}
        </section>
        ${planText ? html`<section class="section">
          <div class="section-head">
            <h3 class="section-title">Plan</h3>
            <button type="button" class="toggle-link" @click=${() => { this._planRaw = !this._planRaw; }}>
              ${t(this._planRaw ? 'chatWidgets.todo.planFormatted' : 'chatWidgets.todo.planSource')}
            </button>
          </div>
          ${this._planRaw
            ? html`<pre class="md-raw">${planText}</pre>`
            : html`<div class="md-box">${unsafeHTML(renderMarkdownHtml(planText))}</div>`}
        </section>` : nothing}
      ` : nothing}

      ${this._actionError ? html`<p class="error" role="alert">${this._actionError}</p>` : nothing}

      <div slot="footer" class="footer-bar">
        ${card.found && card.canApprovePlan ? html`<cr-bar-button variant="primary" ?disabled=${Boolean(this._busyAction)} @click=${() => void this._runAction('approve')}>${t('chatWidgets.todo.approvePlan')}</cr-bar-button>` : nothing}
        ${card.found && card.canSetReady ? html`<cr-bar-button ?disabled=${Boolean(this._busyAction)} @click=${() => void this._runAction('ready')}>${t('chatWidgets.todo.setReady')}</cr-bar-button>` : nothing}
        ${card.found && card.canDefer ? html`<cr-bar-button ?disabled=${Boolean(this._busyAction)} @click=${() => void this._runAction('defer')}>${t('chatWidgets.todo.defer')}</cr-bar-button>` : nothing}
        <cr-bar-button class="open-full-btn" data-todo-preview-open-full @click=${() => void this._openInFullTodoPanel()}>
          ${t('chatWidgets.todo.openFullTodo')} ↗
        </cr-bar-button>
      </div>
    </cr-sheet>`;
  }
}

if (!customElements.get('cr-todo-preview-sheet')) customElements.define('cr-todo-preview-sheet', CrTodoPreviewSheet);

/** @type {CrTodoPreviewSheet | null} */
let sharedSheet = null;

/**
 * Opens the shared Todo preview sheet mounted on `document.body`.
 *
 * @param {Parameters<CrTodoPreviewSheet['openPreview']>[0]} options
 */
export function openTodoPreviewSheet(options) {
  if (typeof document === 'undefined') return;
  if (!sharedSheet || !sharedSheet.isConnected) {
    sharedSheet = /** @type {CrTodoPreviewSheet} */ (document.createElement('cr-todo-preview-sheet'));
    document.body.appendChild(sharedSheet);
  }
  sharedSheet.openPreview(options);
}

export { CrTodoPreviewSheet };
