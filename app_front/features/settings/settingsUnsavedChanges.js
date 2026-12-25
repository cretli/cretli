/**
 * Unsaved-changes guard for the Settings forms that have an explicit Save.
 *
 * Leaving such a form (another settings tab or panel, browser back/forward, or
 * a folder/workspace switch) asks "stay or discard" in a cr-dialog; reload and
 * tab close use the native browser prompt. Auto-saving controls are not guarded.
 *
 * Forms that keep their own draft register exact `isDirty` / `discard`
 * callbacks. Footer and in-card forms are tracked generically: the values
 * captured before the first edit are the baseline, a form is dirty while an
 * edited control differs from it, and only a successful request started by the
 * form's own button moves the baseline. Secret inputs are never copied: only
 * whether they are empty is remembered.
 */
import { remapSettingsTab } from '../../../lib/spa-routes.js';
import { resolveSettingsSectionTab } from './settingsEmbeddedPanels.js';
import { footerMatchesTab } from './settingsFooters.js';
import { inCardFormOfButton, inCardFormOfControl } from './settingsInCardForms.js';
import { getViewContextRuntimeScope } from '../../app/appShell/viewContextBridge.js';
import { onCretliApiWrite } from '../../lib/cretliApiRequest.js';
import { t } from '../../i18n/index.js';

const CONTROLS = 'input, textarea, select, cr-bar-input, cr-bar-textarea, cr-bar-select, cr-searchable-select, cr-checkbox';
/** View-only controls: they filter or browse and are never part of what Save writes. */
const VIEW_CONTROL = /(-search|-sort)$|^chat-quick-replies-scope$/;
/** Buttons that edit a draft without firing an input event. */
const DRAFT_BUTTON = /(-toggle-all-btn|-toggle-all|-clear-btn|-models-clear|-reset)$/;
const SECRET_CONTROL = /api-key|speech-key|-key-input$|secret$|passphrase/;

/** @typedef {{ isDirty: (tab: string) => boolean, discard: (tab: string) => void }} SettingsUnsavedForm */
/** @typedef {{ tab: string, baseline: Map<string, unknown>, changed: Set<string> }} TrackedForm */

/** @type {Map<string, Map<string, SettingsUnsavedForm>>} tab -> owner -> form */
const registered = new Map();
/** @type {Map<string, TrackedForm>} form id -> state */
const tracked = new Map();

/**
 * @param {readonly string[]} tabs settings tab ids owned by the form
 * @param {SettingsUnsavedForm} form
 * @param {{ owner?: string }} [options] a second draft on the same tab names itself
 */
export function registerSettingsUnsavedForm(tabs, form, options = {}) {
  for (const tab of tabs) {
    if (!registered.has(tab)) registered.set(tab, new Map());
    registered.get(tab).set(options.owner || 'main', form);
  }
}

/** @param {string} tab @returns {Element[]} a tab can be split over several sections */
function sectionsFor(tab) {
  return [...(globalThis.document?.querySelectorAll(`#settings-panel .settings-section[data-settings-tab="${tab}"]`) || [])];
}

function isViewControl(element) {
  return VIEW_CONTROL.test(element.id || '') || element.getAttribute?.('type') === 'search';
}

function isSecret(element) {
  return element.type === 'password' || SECRET_CONTROL.test(element.id || '');
}

/** @param {any} element @param {number} index */
function controlKey(element, index) {
  const model = element.dataset?.modelValue || (element.type === 'checkbox' ? element.getAttribute('value') : '');
  if (model) return `model:${model}`;
  return element.id || `${element.localName}:${index}`;
}

function isToggle(element) {
  return element.localName === 'cr-checkbox' || element.type === 'checkbox' || element.type === 'radio';
}

/** @param {any} element @returns {unknown} */
function controlValue(element) {
  if (isToggle(element)) return !!element.checked;
  if (isSecret(element)) return element.value ? 'set' : '';
  return element.value;
}

/** @param {ParentNode} section @returns {Array<[string, any]>} */
function listControls(section) {
  return [...section.querySelectorAll(CONTROLS)]
    .filter((element) => !isViewControl(element) && /** @type {any} */ (element).type !== 'file')
    .map((element, index) => [controlKey(element, index), element]);
}

/** A footer form is the whole section, minus what its own in-card buttons save. */
function formIdOf(element, tab, footerForm) {
  return inCardFormOfControl(element) || (footerForm ? `footer:${tab}` : '');
}

function isFooterForm(tab) {
  if (registered.get(tab)?.has('main')) return false;
  return [...(globalThis.document?.querySelectorAll('#settings-panel [data-settings-footer-for]') || [])]
    .some((footer) => footerMatchesTab(footer.getAttribute('data-settings-footer-for'), tab));
}

/** @param {string} tab @returns {Map<string, Map<string, any>>} form id -> control key -> element */
function formControls(tab) {
  const forms = new Map();
  const footerForm = isFooterForm(tab);
  for (const section of sectionsFor(tab)) {
    for (const [key, element] of listControls(section)) {
      const id = formIdOf(element, tab, footerForm);
      if (!id) continue;
      if (!forms.has(id)) forms.set(id, new Map());
      forms.get(id).set(key, element);
    }
  }
  return forms;
}

/** @param {Map<string, any>} controls */
function valuesOf(controls) {
  return new Map([...controls].map(([key, element]) => [key, controlValue(element)]));
}

/** An edited control that is hidden right now (filtered list) still counts. */
function isFormDirty(form, controls) {
  return [...form.changed].some((key) => {
    const element = controls?.get(key);
    return !element || controlValue(element) !== form.baseline.get(key);
  });
}

function trackedState(id, tab) {
  if (!tracked.has(id)) tracked.set(id, { tab, baseline: new Map(), changed: new Set() });
  return tracked.get(id);
}

/** Take the loaded values as the baseline while a form is clean. */
function captureBaselines(tab) {
  for (const [id, controls] of formControls(tab)) {
    const form = trackedState(id, tab);
    if (!isFormDirty(form, controls)) {
      form.baseline = valuesOf(controls);
      form.changed.clear();
      continue;
    }
    for (const [key, value] of valuesOf(controls)) if (!form.baseline.has(key)) form.baseline.set(key, value);
  }
}

/** @param {string} tab @returns {Array<[TrackedForm, Map<string, any>]>} */
function dirtyForms(tab) {
  const controls = formControls(tab);
  return [...tracked]
    .filter(([id, form]) => form.tab === tab && isFormDirty(form, controls.get(id)))
    .map(([id, form]) => [form, controls.get(id) || new Map()]);
}

/** Put the baseline back and let the panel re-read its draft from the events. */
function restoreForm(form, controls) {
  for (const key of [...form.changed]) {
    const element = controls.get(key);
    if (!element || controlValue(element) === form.baseline.get(key)) continue;
    const prop = isToggle(element) ? 'checked' : 'value';
    element[prop] = isSecret(element) && !isToggle(element) ? '' : form.baseline.get(key);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }
  form.changed.clear();
}

/** @param {string} tab */
function ownForms(tab) {
  return [...(registered.get(tab)?.values() || [])].filter((form) => form.isDirty(tab));
}

function isTabDirty(tab) {
  return ownForms(tab).length > 0 || dirtyForms(tab).length > 0;
}

function discardTab(tab) {
  for (const form of ownForms(tab)) form.discard(tab);
  for (const [form, controls] of dirtyForms(tab)) restoreForm(form, controls);
}

export function hasUnsavedSettings() {
  const tabs = new Set([...registered.keys(), ...[...tracked.values()].map((form) => form.tab)]);
  return [...tabs].some(isTabDirty);
}

/** @type {Promise<boolean> | null} */
let pendingPrompt = null;

/** @returns {Promise<boolean>} true when the user chose to discard */
function askDiscard() {
  const dialog = /** @type {any} */ (document.createElement('cr-dialog'));
  dialog.id = 'settings-unsaved-dialog';
  dialog.heading = t('settings.unsavedTitle');
  const body = document.createElement('p');
  body.textContent = t('settings.unsavedBody');
  const actions = document.createElement('div');
  actions.slot = 'actions';
  actions.className = 'cr-row';
  const button = (labelKey, variant) => {
    const element = /** @type {any} */ (document.createElement('cr-bar-button'));
    if (variant) element.variant = variant;
    element.textContent = t(labelKey);
    actions.append(element);
    return element;
  };
  const stay = button('settings.unsavedStay', 'primary');
  const discard = button('settings.unsavedDiscard', '');
  stay.dataset.unsaved = 'stay';
  discard.dataset.unsaved = 'discard';
  dialog.append(body, actions);
  document.body.append(dialog);
  return new Promise((resolve) => {
    let answer = false;
    // Escape and the backdrop close the dialog, which means "stay".
    dialog.addEventListener('cr-dialog-close', () => {
      resolve(answer);
      queueMicrotask(() => dialog.remove());
    }, { once: true });
    stay.addEventListener('click', () => dialog.hide());
    discard.addEventListener('click', () => { answer = true; dialog.hide(); });
    dialog.show();
    void Promise.resolve(stay.updateComplete).then(() => stay.shadowRoot?.querySelector('button')?.focus());
  });
}

function activeSettingsPanel() {
  const panel = globalThis.document?.getElementById('settings-panel');
  return panel?.classList.contains('active') ? panel : null;
}

/** Several tabs can share one section (Watcher, Usage); forms are keyed by the section. */
function activeSectionTab(panel) {
  return resolveSettingsSectionTab(panel.dataset.activeSettingsTab || '');
}

/**
 * @param {string} tab
 * @returns {true | Promise<boolean>} synchronous `true` when nothing would be lost
 */
function confirmDiscardOf(tab, shownTab) {
  if (pendingPrompt) return Promise.resolve(false);
  if (!isTabDirty(tab)) return true;
  pendingPrompt = askDiscard().then((discard) => {
    pendingPrompt = null;
    if (discard) discardTab(tab);
    // Controls that moved before navigating (harness picker) resync to the kept tab.
    else window.dispatchEvent(new CustomEvent('cr-settings-tab-changed', { detail: { tabId: shownTab } }));
    return discard;
  });
  return pendingPrompt;
}

/** @param {any} route */
function contextKey(route) {
  return `${route?.context?.workspaceKey || ''}|${route?.context?.folderKey || ''}`;
}

/**
 * Gate of every SPA navigation.
 *
 * @param {{ panel?: string, settingsTab?: string, context?: object }} next destination route
 * @param {{ context?: object } | null} [current] route on screen
 * @returns {true | Promise<boolean>}
 */
export function confirmSettingsLeave(next, current = null) {
  const panel = activeSettingsPanel();
  if (!panel) return true;
  const tab = activeSectionTab(panel);
  // The settings list (no tab) keeps the form mounted, so nothing is lost there.
  if (next?.panel === 'settings') {
    const target = remapSettingsTab(next.settingsTab || '') && resolveSettingsSectionTab(next.settingsTab || '');
    // Another folder or workspace reloads the form even on the same tab.
    const keys = [contextKey(next), contextKey(current)];
    const sameContext = !current || keys.includes('|') || keys[0] === keys[1];
    if ((!target || target === tab) && sameContext) return true;
  }
  return confirmDiscardOf(tab, panel.dataset.activeSettingsTab);
}

/**
 * Wrap the folder/workspace switch of the app shell: the dialog opens before the
 * header, the selector, the address or the form change.
 *
 * @template {(file: string, folder: string, ...rest: any[]) => Promise<any>} T
 * @param {T} switchNow
 * @param {(file: string, folder: string) => string} resolveFolder
 * @returns {T}
 */
export function guardSettingsContextSwitch(switchNow, resolveFolder) {
  return /** @type {T} */ ((file, folder, ...rest) => {
    const panel = activeSettingsPanel();
    const shown = getViewContextRuntimeScope();
    const target = resolveFolder(String(file || '').trim(), String(folder || '').trim());
    const unchanged = String(file || '').trim() === shown.workspaceFile
      && (!target || target === shown.workspaceFolder);
    const decision = !panel || unchanged ? true : confirmDiscardOf(activeSectionTab(panel), panel.dataset.activeSettingsTab);
    if (decision === true) return switchNow(file, folder, ...rest);
    return decision.then((discard) => (discard ? switchNow(file, folder, ...rest) : false));
  });
}

let initialized = false;
let writeListenerBound = false;

export function initSettingsUnsavedChanges() {
  const panel = globalThis.document?.getElementById('settings-panel');
  if (!panel || initialized) return;
  initialized = true;

  const tabOf = (target) => (target instanceof Element
    ? target.closest('.settings-section[data-settings-tab]')?.getAttribute('data-settings-tab') || ''
    : '');
  /** Button whose click is being dispatched right now. */
  let armed = null;
  /** @type {Map<unknown, any>} request id -> the click that sent it */
  const pending = new Map();

  const touch = (event) => {
    const tab = tabOf(event.target);
    if (tab) captureBaselines(tab);
  };
  for (const type of ['pointerdown', 'keydown', 'focusin']) panel.addEventListener(type, touch, true);

  // A scoped footer saves just its named form, even inside a shared section.
  const scopedFooters = new Map(Array.from(panel.querySelectorAll('[data-dirty-form]'),
    (footer) => [footer.getAttribute('data-dirty-form'), footer]));
  const onEdit = (event) => {
    const element = /** @type {any} */ (event.target);
    const tab = tabOf(element);
    if (!tab || isViewControl(element)) return;
    for (const [id, controls] of formControls(tab)) {
      for (const [key, candidate] of controls) {
        if (candidate !== element) continue;
        const form = tracked.get(id);
        // Without a baseline the user never touched the form: a programmatic load.
        if (!form?.baseline.has(key)) return;
        form.changed.add(key);
        scopedFooters.get(id)?.toggleAttribute('data-dirty', isFormDirty(form, controls));
        for (const click of [armed, ...pending.values()]) if (click?.id === id) click.edited.add(key);
        return;
      }
    }
  };
  for (const type of ['input', 'change', 'cr-change']) panel.addEventListener(type, onEdit, true);

  panel.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('button, cr-bar-button') : null;
    if (!button) return;
    const inFooter = !!button.closest('[data-settings-footer-for]');
    const tab = inFooter ? activeSectionTab(panel) : tabOf(button);
    if (!tab) return;
    const inCard = !inFooter || scopedFooters.has(button.id) ? inCardFormOfButton(button) : null;
    const draft = inCard ? inCard.reset : DRAFT_BUTTON.test(button.id || '');
    const id = inCard?.id || ((inFooter || draft) && isFooterForm(tab) ? `footer:${tab}` : '');
    if (!id) return;
    const form = trackedState(id, tab);
    const before = valuesOf(formControls(tab).get(id) || new Map());
    const click = { id, tab, draft, values: before, edited: new Set(), wrote: false };
    armed = click;
    // Requests of this click start before the next task, so nothing else can claim them.
    setTimeout(() => {
      if (armed === click) armed = null;
      if (!draft || click.wrote) return;
      const after = valuesOf(formControls(tab).get(id) || new Map());
      const moved = [...before.keys()].filter((key) => after.has(key) && after.get(key) !== before.get(key));
      if (moved.length === 0) return;
      if (!isFormDirty(form, formControls(tab).get(id))) {
        form.baseline = new Map(before);
        form.changed.clear();
      }
      for (const key of moved) form.changed.add(key);
    }, 0);
  }, true);

  if (!writeListenerBound) {
    writeListenerBound = true;
    onCretliApiWrite((write) => {
      if (write.phase === 'start') {
        if (!armed || armed.wrote) return;
        armed.wrote = true;
        pending.set(write.id, armed);
        return;
      }
      const click = pending.get(write.id);
      if (!click) return;
      pending.delete(write.id);
      const form = tracked.get(click.id);
      if (!write.ok || !form) return;
      const controls = formControls(click.tab).get(click.id) || new Map();
      // A reset reloads other values; whatever it shows now is the saved state.
      const saved = click.draft ? valuesOf(controls) : click.values;
      for (const [key, value] of saved) {
        if (click.edited.has(key)) continue;
        const element = controls.get(key);
        form.baseline.set(key, element && isSecret(element) && !isToggle(element) ? '' : value);
        form.changed.delete(key);
      }
      scopedFooters.get(click.id)?.toggleAttribute('data-dirty', isFormDirty(form, controls));
    });
  }

  window.addEventListener('beforeunload', (event) => {
    if (!hasUnsavedSettings()) return;
    event.preventDefault();
    event.returnValue = '';
  });
}
