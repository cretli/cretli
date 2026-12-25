import '../../../components/ui/cr-badge.js';
import '../../../components/ui/cr-bar-button.js';
import '../../../components/ui/cr-bar-input.js';
import '../../../components/ui/cr-bar-select.js';
import '../../../components/ui/cr-checkbox.js';
import '../../../components/ui/cr-dialog.js';
import { t } from '../../../i18n/index.js';

/**
 * Attach a shared close handler so action clicks and Escape/backdrop dismissal
 * settle the dialog once and restore focus cleanly through `dialog.hide()`.
 *
 * @template T
 * @param {any} dialog
 * @param {(value: T) => void} resolve
 * @param {T} dismissValue
 * @returns {(value: T) => void}
 */
function bindDialogResolver(dialog, resolve, dismissValue) {
  let settled = false;
  const finish = (/** @type {T} */ value) => {
    if (settled) return;
    settled = true;
    dialog.removeEventListener('cr-dialog-close', onClose);
    if (dialog.open) dialog.hide();
    dialog.remove();
    resolve(value);
  };
  const onClose = () => finish(dismissValue);
  dialog.addEventListener('cr-dialog-close', onClose);
  return finish;
}

/** @type {any} */
let errorDialog = null;

/** Show full TODO errors and optional prepare output as text in one scrollable dialog. */
export function showTodoError(message, prepareDetails = null, retry = null) {
  const dialog = /** @type {any} */ (errorDialog || document.createElement('cr-dialog'));
  dialog.heading = t(prepareDetails ? 'todo.worktreePrepareErrorTitle' : 'todo.error');
  dialog.variant = 'error';
  dialog.closable = true;
  dialog.closeLabel = t('settings.close');
  dialog.style.setProperty('--cr-dialog-max-width', '48rem');
  const content = document.createElement('div');
  content.style.cssText = 'max-height: 60dvh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere;';
  const messageBlock = document.createElement('p');
  messageBlock.textContent = message;
  messageBlock.style.color = 'var(--cr-error)';
  messageBlock.setAttribute('role', 'alert');
  content.appendChild(messageBlock);
  if (prepareDetails) {
    const details = prepareDetails;
    /** @type {HTMLElement} */
    let technical = content;
    if (details.diagnosis === 'missing_build_tools') {
      messageBlock.textContent = t('todo.worktreeBuildTools');
      const command = document.createElement('code');
      command.textContent = 'sudo apt install build-essential';
      const copy = document.createElement('cr-bar-button');
      copy.textContent = t('common.copy');
      copy.style.marginInlineStart = 'var(--cr-space-2)';
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(command.textContent);
          copy.textContent = t('common.copied');
        } catch {
          copy.textContent = t('todo.copyFailed');
        }
      });
      const disclosure = document.createElement('details');
      disclosure.className = 'cr-disclosure';
      disclosure.style.marginBlockStart = 'var(--cr-space-3)';
      const summary = document.createElement('summary');
      summary.textContent = t('todo.worktreeTechnicalDetails');
      disclosure.appendChild(summary);
      content.append(command, copy, disclosure);
      technical = disclosure;
    }
    const addRow = (label, value) => {
      if (!value) return;
      const row = document.createElement('p');
      const heading = document.createElement('strong');
      heading.textContent = `${label}: `;
      const text = document.createElement('code');
      text.textContent = value;
      text.style.overflowWrap = 'anywhere';
      row.append(heading, text);
      technical.appendChild(row);
    };
    const command = Array.isArray(details.command) ? details.command.map(String) : [];
    if (details.stage === 'preflight') addRow(t('todo.worktreePrepareStage'), t('todo.worktreePreparePreflight'));
    addRow(t('todo.worktreePrepareCommand'), command.length ? JSON.stringify(command) : '—');
    addRow(t('todo.worktreePrepareDirectory'), String(details.cwd || ''));
    addRow(t('todo.worktreePrepareExit'), [details.exitCode, details.signal].filter(Boolean).join(' / '));
    const output = [
      details.stderr ? `stderr:\n${details.stderr}` : '',
      details.stdout ? `stdout:\n${details.stdout}` : '',
    ].filter(Boolean).join('\n\n') || t('todo.worktreePrepareNoOutput');
    const outputLabel = document.createElement('strong');
    outputLabel.textContent = t('todo.worktreePrepareOutput');
    const outputBlock = document.createElement('pre');
    outputBlock.className = 'todo-dialog-code';
    outputBlock.textContent = output;
    outputBlock.style.maxHeight = '18rem';
    technical.append(outputLabel, outputBlock);
  }
  dialog.replaceChildren(content);
  const actions = document.createElement('div');
  actions.setAttribute('slot', 'actions');
  actions.className = 'todo-dialog-actions';
  const close = document.createElement('cr-bar-button');
  close.textContent = t('common.close');
  close.addEventListener('click', () => dialog.hide(), { once: true });
  actions.appendChild(close);
  if (prepareDetails && retry) {
    const again = document.createElement('cr-bar-button');
    again.setAttribute('variant', 'primary');
    again.textContent = t('todo.worktreeRetry');
    again.addEventListener('click', () => {
      dialog.hide();
      void retry();
    }, { once: true });
    actions.appendChild(again);
  }
  dialog.appendChild(actions);
  if (!errorDialog) {
    document.body.appendChild(dialog);
    errorDialog = dialog;
    dialog.addEventListener('cr-dialog-close', () => {
      dialog.remove();
      errorDialog = null;
    }, { once: true });
  }
  if (!dialog.open) dialog.show();
}

/** Ask the operator how to handle a dirty logical worktree before retrying. */
export function chooseDirtyWorktreePolicy(paths) {
  return new Promise((resolve) => {
    const dialog = /** @type {any} */ (document.createElement('cr-dialog'));
    dialog.className = 'todo-dirty-worktree-dialog';
    dialog.heading = t('todo.worktreeDirtyChoiceTitle');
    dialog.closable = true;
    dialog.closeLabel = t('common.close');
    dialog.style.setProperty('--cr-dialog-max-width', '42rem');
    const finish = bindDialogResolver(dialog, resolve, null);

    const content = document.createElement('div');
    content.className = 'todo-dialog-body';
    const description = document.createElement('p');
    description.className = 'todo-dialog-lead';
    description.textContent = t('todo.worktreeDirtyChoiceHint');
    const list = document.createElement('pre');
    list.className = 'todo-dialog-code';
    list.textContent = paths.map((file) => String(file)).join('\n');
    list.style.maxHeight = '12rem';
    content.append(description, list);
    dialog.appendChild(content);

    const actions = document.createElement('div');
    actions.setAttribute('slot', 'actions');
    actions.className = 'todo-dialog-actions';
    const addAction = (label, value, { variant = '', cancel = false } = {}) => {
      const button = /** @type {any} */ (document.createElement('cr-bar-button'));
      if (variant) button.setAttribute('variant', variant);
      if (cancel) button.className = 'todo-dialog-action-cancel';
      button.textContent = label;
      button.addEventListener('click', () => finish(value), { once: true });
      actions.appendChild(button);
      return button;
    };
    addAction(t('todo.worktreeDirtyCommit'), null, { cancel: true });
    addAction(t('todo.worktreeDirtyHead'), 'head');
    const primary = addAction(t('todo.worktreeDirtySnapshot'), 'snapshot', { variant: 'primary' });
    dialog.appendChild(actions);
    document.body.appendChild(dialog);
    dialog.show();
    void Promise.resolve(primary.updateComplete).then(() => primary.focus());
  });
}

/**
 * Offer navigation to the active chat or an explicit human override.
 *
 * @param {string} chatId
 * @param {{ mode?: string, chatTitle?: string }} [details]
 * @returns {Promise<'open' | 'force' | null>}
 */
export function chooseActiveTodoStart(chatId, details = {}) {
  return new Promise((resolve) => {
    const cleanId = String(chatId || '').trim();
    const shortId = cleanId.slice(0, 8);
    const mode = ['plan', 'refine', 'full'].includes(String(details?.mode || ''))
      ? String(details.mode)
      : '';
    const modeLabel = mode ? t(`chatWidgets.todo.feedback.activeMode.${mode}`) : '';
    const chatTitle = String(details?.chatTitle || '').trim();

    const dialog = /** @type {any} */ (document.createElement('cr-dialog'));
    dialog.className = 'todo-active-start-dialog';
    dialog.heading = t('todo.startAlreadyActiveTitle');
    dialog.closable = true;
    dialog.closeLabel = t('common.close');
    dialog.style.setProperty('--cr-dialog-max-width', '30rem');
    const finish = bindDialogResolver(dialog, resolve, null);

    const body = document.createElement('div');
    body.className = 'todo-dialog-body';
    const message = document.createElement('p');
    message.className = 'todo-dialog-lead';
    message.textContent = t('todo.startAlreadyActiveMessage');
    body.appendChild(message);

    if (shortId) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'todo-active-chat-card';
      card.dataset.action = 'open-chat-card';
      card.title = cleanId;

      const iconWrap = document.createElement('span');
      iconWrap.className = 'todo-active-chat-icon';
      iconWrap.setAttribute('aria-hidden', 'true');
      const icon = document.createElement('span');
      icon.className = 'mdi mdi-chat-processing-outline';
      iconWrap.appendChild(icon);

      const textWrap = document.createElement('span');
      textWrap.className = 'todo-active-chat-main';
      const titleEl = document.createElement('span');
      titleEl.className = 'todo-active-chat-title';
      titleEl.textContent = chatTitle || modeLabel || t('todo.openActiveChat');
      textWrap.appendChild(titleEl);
      if (chatTitle && modeLabel) {
        const subEl = document.createElement('span');
        subEl.className = 'todo-active-chat-sub';
        subEl.textContent = modeLabel;
        textWrap.appendChild(subEl);
      }

      const badge = document.createElement('cr-badge');
      badge.setAttribute('mono', '');
      badge.setAttribute('outlined', '');
      badge.className = 'todo-active-chat-badge';
      badge.textContent = `#${shortId}`;

      const chevron = document.createElement('span');
      chevron.className = 'mdi mdi-chevron-right todo-active-chat-chevron';
      chevron.setAttribute('aria-hidden', 'true');

      card.append(iconWrap, textWrap, badge, chevron);
      card.addEventListener('click', () => finish('open'), { once: true });
      body.appendChild(card);
    }
    dialog.appendChild(body);

    const actions = document.createElement('div');
    actions.setAttribute('slot', 'actions');
    actions.className = 'todo-dialog-actions';

    const cancelBtn = /** @type {any} */ (document.createElement('cr-bar-button'));
    cancelBtn.className = 'todo-dialog-action-cancel';
    cancelBtn.dataset.action = 'cancel';
    cancelBtn.textContent = t('common.cancel');
    cancelBtn.addEventListener('click', () => finish(null), { once: true });

    const forceBtn = /** @type {any} */ (document.createElement('cr-bar-button'));
    forceBtn.dataset.action = 'force';
    forceBtn.textContent = t('todo.startAnyway');
    forceBtn.addEventListener('click', () => finish('force'), { once: true });

    const openBtn = /** @type {any} */ (document.createElement('cr-bar-button'));
    openBtn.setAttribute('variant', 'primary');
    openBtn.dataset.action = 'open';
    const openIcon = document.createElement('span');
    openIcon.className = 'mdi mdi-chat-outline';
    openIcon.setAttribute('aria-hidden', 'true');
    openBtn.append(openIcon, document.createTextNode(t('todo.openActiveChat')));
    openBtn.addEventListener('click', () => finish('open'), { once: true });

    actions.append(cancelBtn, forceBtn, openBtn);
    dialog.appendChild(actions);
    document.body.appendChild(dialog);
    dialog.show();
    void Promise.resolve(openBtn.updateComplete).then(() => openBtn.focus());
  });
}

/**
 * Asks for the optional revisit date and reason of a deferral.
 *
 * @param {boolean} offerMoveToLater Show the "move to later" option (leaves that have a parent).
 * @returns {Promise<{ deferredUntil: string, deferredReason: string, moveToLater: boolean } | null>} `null` = cancelled.
 */
export function askDeferDetails(offerMoveToLater = false) {
  return new Promise((resolve) => {
    const dialog = /** @type {any} */ (document.createElement('cr-dialog'));
    dialog.heading = t('todo.deferDialogTitle');
    dialog.closable = true;
    dialog.closeLabel = t('common.close');
    dialog.style.setProperty('--cr-dialog-max-width', '28rem');
    const finish = bindDialogResolver(dialog, resolve, null);
    const content = document.createElement('div');
    content.className = 'todo-defer-form cr-form';
    const hint = document.createElement('p');
    hint.className = 'cr-hint';
    hint.textContent = t('todo.deferDialogHint');
    const dateField = document.createElement('label');
    dateField.className = 'cr-field';
    const dateLabel = document.createElement('span');
    dateLabel.className = 'cr-field-label';
    dateLabel.textContent = t('todo.deferUntilLabel');
    // The inner control lives in shadow DOM, so the outer label text is repeated as aria-label.
    const dateInput = /** @type {any} */ (document.createElement('cr-bar-input'));
    dateInput.type = 'date';
    dateInput.setAttribute('aria-label', t('todo.deferUntilLabel'));
    dateField.append(dateLabel, dateInput);
    const reasonField = document.createElement('label');
    reasonField.className = 'cr-field';
    const reasonLabel = document.createElement('span');
    reasonLabel.className = 'cr-field-label';
    reasonLabel.textContent = t('todo.deferReasonLabel');
    const reasonInput = /** @type {any} */ (document.createElement('cr-bar-input'));
    reasonInput.type = 'text';
    reasonInput.maxLength = 500;
    reasonInput.setAttribute('aria-label', t('todo.deferReasonLabel'));
    reasonField.append(reasonLabel, reasonInput);
    const laterCheck = /** @type {any} */ (document.createElement('cr-checkbox'));
    laterCheck.setAttribute('aria-label', t('todo.deferMoveToLater'));
    const laterText = document.createElement('span');
    laterText.textContent = t('todo.deferMoveToLater');
    laterCheck.appendChild(laterText);
    content.append(hint, dateField, reasonField);
    if (offerMoveToLater) content.append(laterCheck);
    dialog.appendChild(content);
    const actions = document.createElement('div');
    actions.setAttribute('slot', 'actions');
    actions.className = 'todo-dialog-actions';
    const cancel = document.createElement('cr-bar-button');
    cancel.textContent = t('todo.deferCancel');
    cancel.addEventListener('click', () => finish(null));
    const confirm = document.createElement('cr-bar-button');
    confirm.setAttribute('variant', 'primary');
    confirm.textContent = t('todo.deferConfirm');
    confirm.addEventListener('click', () => {
      // A date-only value means the end of that local day, so "today" is not overdue at once.
      const day = dateInput.value ? new Date(`${dateInput.value}T23:59:59`) : null;
      finish({
        deferredUntil: day && Number.isFinite(day.getTime()) ? day.toISOString() : '',
        deferredReason: reasonInput.value.trim(),
        moveToLater: offerMoveToLater && Boolean(laterCheck.checked),
      });
    });
    actions.append(cancel, confirm);
    dialog.appendChild(actions);
    document.body.appendChild(dialog);
    dialog.show();
  });
}

/**
 * Asks which project (registered workspace) a todo should move to.
 *
 * @param {{ value: string, label: string }[]} options Candidate projects, the current one already excluded.
 * @returns {Promise<string | null>} The chosen workspace ref, or `null` when cancelled.
 */
export function askTargetProject(options) {
  return new Promise((resolve) => {
    const dialog = /** @type {any} */ (document.createElement('cr-dialog'));
    dialog.heading = t('todo.moveProjectDialogTitle');
    dialog.closable = true;
    dialog.closeLabel = t('common.close');
    dialog.style.setProperty('--cr-dialog-max-width', '28rem');
    const finish = bindDialogResolver(dialog, resolve, null);
    const content = document.createElement('div');
    content.className = 'cr-form todo-dialog-body';
    const hint = document.createElement('p');
    hint.className = 'cr-hint';
    hint.textContent = t('todo.moveProjectDialogHint');
    const select = /** @type {any} */ (document.createElement('cr-bar-select'));
    select.options = options;
    select.value = options[0]?.value || '';
    select.setAttribute('aria-label', t('todo.moveProjectTargetLabel'));
    content.append(hint, select);
    dialog.appendChild(content);
    const actions = document.createElement('div');
    actions.setAttribute('slot', 'actions');
    actions.className = 'todo-dialog-actions';
    const cancel = document.createElement('cr-bar-button');
    cancel.textContent = t('todo.deferCancel');
    cancel.addEventListener('click', () => finish(null));
    const confirm = document.createElement('cr-bar-button');
    confirm.setAttribute('variant', 'primary');
    confirm.textContent = t('todo.moveProjectConfirm');
    confirm.addEventListener('click', () => finish(String(select.value || '') || null));
    actions.append(cancel, confirm);
    dialog.appendChild(actions);
    document.body.appendChild(dialog);
    dialog.show();
  });
}
