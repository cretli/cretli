import { countTodoItemsByReviewState, parseReviewListFilter } from '../todoReviewBadge.js';
import { t } from '../../../i18n/index.js';
import { CrDropdownMenu } from '../../../components/ui/cr-dropdown-menu.js';
import {
  filterTodoItemsByRootStatus,
  serializeTodoRootStatusFilter,
  TODO_INTEGRATION_FILTERS,
  TODO_INTEGRATION_PENDING_FILTERS,
  TODO_ITEM_STATUSES,
  TODO_SORT_MODES,
  parseTodoSortMode,
} from '../todoTreeView.js';
import { countTodoItemsByIntegrationState } from '../services/todoIntegrationRules.js';
import { toggleBatchSelectionMode } from '../services/todoBatchFlow.js';
import {
  isIntegrationPendingSelection,
  loadIntegrationFilter,
  loadReviewFilter,
  loadStatusFilter,
  loadTodoSort,
  saveIntegrationFilter,
  saveReviewFilter,
  saveTodoSort,
  scheduleTodoViewMemoryCapture,
  statusFilterStorageKey,
} from '../services/todoPanelContext.js';
import { S, todoList } from '../state/todoPanelState.js';
import { syncBatchSelectTrigger } from './todoBatchView.js';
import { renderList } from './todoListRender.js';
import { createSpan } from './todoDomBuild.js';
import { crConfirm } from '../../../lib/crDialogs.js';

export function createFilterCountEl(count) {
  const el = document.createElement('span');
  el.className = 'todo-filter-count';
  el.textContent = String(count);
  return el;
}

export function integrationFilterLabel(filter) {
  if (filter === 'no_code_changes') return t('todo.integrationNoCodeDetail');
  return t(`todo.integrationFilter${filter.charAt(0).toUpperCase()}${filter.slice(1)}`);
}

export function reviewFilterLabel(filter) {
  return t(filter === 'stale' ? 'todo.filterReviewStale' : 'todo.filterReviewNone');
}

export function saveStatusFilter() {
  try {
    localStorage.setItem(
      statusFilterStorageKey(),
      JSON.stringify(serializeTodoRootStatusFilter(todoList.rootStatus.get()))
    );
  } catch {
    // Private mode can reject storage; filtering still works for this view.
  }
}

/**
 * @param {'idea' | 'ready' | 'doing' | 'done' | 'deferred'} status
 * @returns {string}
 */
export function todoStatusLabelKey(status) {
  if (status === 'ready') return 'todo.statusReady';
  if (status === 'doing') return 'todo.statusDoing';
  if (status === 'done') return 'todo.statusDone';
  if (status === 'deferred') return 'todo.statusDeferred';
  return 'todo.statusIdea';
}

export function formatStatusFilterTriggerLabel() {
  const parts = todoList.rootStatus.get()
    ? TODO_ITEM_STATUSES.filter((status) => todoList.rootStatus.get().has(status)).map((status) =>
      t(todoStatusLabelKey(status))
    )
    : [];
  if (todoList.review.get()) parts.push(reviewFilterLabel(todoList.review.get()));
  if (isIntegrationPendingSelection(todoList.integration.get())) parts.push(integrationFilterLabel('pending'));
  else if (todoList.integration.get().size) parts.push([...todoList.integration.get()].map(integrationFilterLabel).join(', '));
  return parts.length ? parts.join(', ') : t('todo.filterStatusAll');
}

export function syncStatusFilterTriggerLabel() {
  if (!S.statusFilterTrigger) return;
  const labelEl = S.statusFilterTrigger.querySelector('.todo-status-filter-trigger-label');
  const text = formatStatusFilterTriggerLabel();
  if (labelEl) labelEl.textContent = text;
  else S.statusFilterTrigger.append(text);
  S.statusFilterTrigger.title = t('todo.filterStatusTitle');
  S.statusFilterTrigger.setAttribute('aria-label', t('todo.filterStatusAria'));
  S.onTodoViewOptionsChanged?.();
}

export function renderStatusFilterMenuItems() {
  const entry = S.statusFilterMenu;
  if (!entry) return;
  entry.menu.items = statusFilterMenuItems();
}

/** Status, review and integration rows shared by the filter dropdowns. */
export function statusFilterMenuItems() {
  const showAll = !todoList.rootStatus.get();
  const selected = todoList.rootStatus.get() || new Set(TODO_ITEM_STATUSES);
  const items = [
    {
      kind: 'checkbox',
      group: 'status',
      value: 'all',
      label: t('todo.filterStatusAll'),
      checked: showAll,
      count: S.latestItems.length,
    },
    ...TODO_ITEM_STATUSES.map((status) => ({
      kind: 'checkbox',
      group: 'status',
      value: status,
      label: t(todoStatusLabelKey(status)),
      checked: !showAll && selected.has(status),
      count: filterTodoItemsByRootStatus(S.latestItems, new Set([status])).length,
    })),
    { kind: 'heading', label: t('todo.filterReviewHeading') },
    ...['none', 'stale'].map((filter) => ({
      kind: 'checkbox',
      group: 'review',
      value: filter,
      label: reviewFilterLabel(filter),
      checked: todoList.review.get() === filter,
      count: countTodoItemsByReviewState(S.latestItems, filter),
    })),
    { kind: 'heading', label: t('todo.integrationFilterHeading') },
    ...['all', 'pending', ...TODO_INTEGRATION_FILTERS].map((filter) => ({
      kind: 'checkbox',
      group: 'integration',
      value: filter,
      label: integrationFilterLabel(filter),
      checked: filter === 'all'
        ? todoList.integration.get().size === 0
        : filter === 'pending'
          ? isIntegrationPendingSelection(todoList.integration.get())
          : todoList.integration.get().has(filter),
      count: filter === 'pending'
        ? TODO_INTEGRATION_PENDING_FILTERS.reduce((sum, key) => sum + countTodoItemsByIntegrationState(S.latestItems, key), 0)
        : countTodoItemsByIntegrationState(S.latestItems, filter),
    })),
  ];
  return items;
}

export function applyStatusFilterSelection(id, checked) {
  if (id === 'all') {
    todoList.setRootStatus(null);
  } else {
    const current = todoList.rootStatus.get() ? new Set(todoList.rootStatus.get()) : new Set();
    if (checked) current.add(id);
    else current.delete(id);
    if (current.size === 0 || current.size >= TODO_ITEM_STATUSES.length) {
      todoList.setRootStatus(null);
    } else {
      todoList.setRootStatus(current);
    }
  }
  saveStatusFilter();
  syncStatusFilterTriggerLabel();
  renderStatusFilterMenuItems();
  if (S.latestItems.length || S.listEl?.querySelector('.todo-empty')) {
    renderList({ items: S.latestItems });
  }
  scheduleTodoViewMemoryCapture();
}

export function openUsageDialog() {
  if (!S.usageDialog) {
    const dialog = document.createElement('cr-dialog');
    dialog.className = 'todo-usage-dialog';
    dialog.closable = true;
    dialog.closeLabel = t('todo.closeEditor');
    dialog.style.setProperty('--cr-dialog-max-width', '60rem');
    const section = document.createElement('cr-todo-usage');
    section.todoId = '';
    dialog.appendChild(section);
    // Closing stops fetching and aborts any request still in flight.
    dialog.addEventListener('cr-dialog-close', () => {
      section.active = false;
    });
    document.body.appendChild(dialog);
    S.usageDialog = dialog;
    S.usageSection = section;
  }
  S.usageDialog.heading = t('todo.usageDialogHeading');
  S.usageSection.active = true;
  S.usageSection.refresh();
  S.usageDialog.show();
}

export function ensureUsageUi() {
  const anchor = document.getElementById('todo-new-open-btn');
  if (!anchor || document.getElementById('todo-usage-open-btn')) return;
  const btn = document.createElement('cr-icon-button');
  btn.id = 'todo-usage-open-btn';
  btn.setAttribute('title', t('todo.usageOpenTitle'));
  btn.setAttribute('aria-label', t('todo.usageOpenTitle'));
  const icon = document.createElement('span');
  icon.className = 'mdi mdi-chart-box-outline';
  icon.setAttribute('aria-hidden', 'true');
  btn.appendChild(icon);
  btn.addEventListener('click', openUsageDialog);
  anchor.after(btn);
  window.addEventListener('cretli-active-workspace-changed', () => {
    if (S.usageSection?.active) S.usageSection.refresh();
  });
  window.addEventListener('cr-lang-changed', () => {
    btn.setAttribute('title', t('todo.usageOpenTitle'));
    btn.setAttribute('aria-label', t('todo.usageOpenTitle'));
    if (S.usageDialog) S.usageDialog.heading = t('todo.usageDialogHeading');
  });
}

export function ensureStatusFilterUi(toolbar) {
  if (!(toolbar instanceof HTMLElement) || S.statusFilterMenu) return;
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'todo-status-filter-trigger';
  trigger.setAttribute('aria-haspopup', 'menu');
  const triggerIcon = document.createElement('span');
  triggerIcon.className = 'mdi mdi-filter-variant';
  triggerIcon.setAttribute('aria-hidden', 'true');
  const triggerLabel = document.createElement('span');
  triggerLabel.className = 'todo-status-filter-trigger-label';
  trigger.append(triggerIcon, triggerLabel);
  S.statusFilterTrigger = trigger;
  const menu = new CrDropdownMenu();
  menu.className = 'todo-status-filter-panel';
  menu.minWidthPx = 220;
  menu.maxHeightPx = 320;
  document.body.appendChild(menu);
  /** @type {{ api: { isOpen: () => boolean, close: (reason?: string) => void }, menu: CrDropdownMenu }} */
  const entry = {
    api: {
      isOpen: () => menu.isOpen(),
      close: (reason) => menu.close(reason),
    },
    menu,
  };
  S.statusFilterMenu = entry;
  menu.addEventListener('cr-menu-toggle', (event) => {
    applyStatusFilterToggle(/** @type {CustomEvent<{ value: string, checked: boolean, item: { group?: string } }>} */ (event).detail);
  });
  trigger.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (menu.isOpen()) {
      menu.close();
      return;
    }
    renderStatusFilterMenuItems();
    void menu.show(trigger);
  });
  loadStatusFilter();
  loadReviewFilter();
  loadIntegrationFilter();
  syncStatusFilterTriggerLabel();
  const refreshBtn = document.getElementById('todo-refresh-btn');
  if (refreshBtn?.parentNode) {
    refreshBtn.parentNode.insertBefore(trigger, refreshBtn.nextSibling);
  } else {
    toolbar.appendChild(trigger);
  }
  ensureTodoSortUi(trigger);
  ensureTodoSearchUi(toolbar, trigger);
}

/**
 * Apply one status / review / integration checkbox of a filter dropdown.
 *
 * @param {{ value: string, checked: boolean, item?: { group?: string } }} detail
 */
export function applyStatusFilterToggle({ value, checked, item }) {
  if (item?.group === 'review') {
    const filter = parseReviewListFilter(value);
    // The two review filters are mutually exclusive; unchecking clears it.
    todoList.setReview(checked ? filter : '');
    saveReviewFilter();
    syncStatusFilterTriggerLabel();
    renderStatusFilterMenuItems();
    if (S.latestItems.length || S.listEl?.querySelector('.todo-empty')) renderList({ items: S.latestItems });
    scheduleTodoViewMemoryCapture();
    return;
  }
  if (item?.group === 'integration') {
    if (value === 'all') {
      todoList.setIntegration([]);
    } else if (value === 'pending') {
      todoList.setIntegration(checked ? TODO_INTEGRATION_PENDING_FILTERS : []);
    } else {
      todoList.setIntegrationChecked(value, checked);
    }
    saveIntegrationFilter();
    syncStatusFilterTriggerLabel();
    renderStatusFilterMenuItems();
    if (S.latestItems.length || S.listEl?.querySelector('.todo-empty')) renderList({ items: S.latestItems });
    scheduleTodoViewMemoryCapture();
    return;
  }
  if (item?.group === 'status') {
    applyStatusFilterSelection(value, checked);
  }
}

/** @param {string} mode */
function todoSortLabel(mode) {
  return t(`todo.sort${mode.charAt(0).toUpperCase()}${mode.slice(1)}`);
}

export function syncTodoSortTrigger() {
  const trigger = S.sortTrigger;
  if (!trigger) return;
  const labelEl = trigger.querySelector('.todo-status-filter-trigger-label');
  if (labelEl) labelEl.textContent = todoSortLabel(S.todoSort);
  trigger.title = t('todo.sortTitle');
  trigger.setAttribute('aria-label', `${t('todo.sortTitle')}: ${todoSortLabel(S.todoSort)}`);
  trigger.classList.toggle('todo-sort-trigger--active', S.todoSort !== 'manual');
  S.onTodoViewOptionsChanged?.();
}

export function renderTodoSortMenuItems() {
  const entry = S.sortMenu;
  if (!entry) return;
  entry.menu.value = S.todoSort;
  entry.menu.items = todoSortMenuItems();
}

/** @param {string} value */
export function applyTodoSort(value) {
  S.todoSort = parseTodoSortMode(value);
  saveTodoSort();
  syncTodoSortTrigger();
  if (S.latestItems.length || S.listEl?.querySelector('.todo-empty')) renderList({ items: S.latestItems });
  scheduleTodoViewMemoryCapture();
}

/** Sort radio rows; `prefix` keeps their values apart inside a combined menu. */
export function todoSortMenuItems(prefix = '') {
  return TODO_SORT_MODES.map((mode) => ({
    kind: /** @type {const} */ ('radio'),
    value: prefix + mode,
    label: todoSortLabel(mode),
    checked: S.todoSort === mode,
    dataset: { sortMode: mode },
  }));
}

/**
 * Sort dropdown next to the filter trigger. Sorting reorders root trees only;
 * children keep their sequential execution order.
 *
 * @param {HTMLElement} anchor
 */
export function ensureTodoSortUi(anchor) {
  if (S.sortMenu) return;
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'todo-status-filter-trigger todo-sort-trigger';
  trigger.setAttribute('aria-haspopup', 'menu');
  const label = document.createElement('span');
  label.className = 'todo-status-filter-trigger-label';
  trigger.append(createSpan('mdi mdi-sort', true), label);
  S.sortTrigger = trigger;
  const menu = new CrDropdownMenu();
  menu.className = 'todo-status-filter-panel';
  menu.minWidthPx = 200;
  menu.maxHeightPx = 320;
  document.body.appendChild(menu);
  const entry = {
    api: {
      isOpen: () => menu.isOpen(),
      close: (reason) => menu.close(reason),
    },
    menu,
  };
  S.sortMenu = entry;
  menu.addEventListener('cr-menu-select', (event) => {
    applyTodoSort(/** @type {CustomEvent<{ value: string }>} */ (event).detail.value);
  });
  trigger.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (menu.isOpen()) {
      menu.close();
      return;
    }
    renderTodoSortMenuItems();
    void menu.show(trigger);
  });
  loadTodoSort();
  syncTodoSortTrigger();
  anchor.parentNode?.insertBefore(trigger, anchor.nextSibling);
}

/**
 * Toolbar toggle for the bulk "integrate with agent" selection mode. On touch it
 * is also reachable by long-pressing an eligible row.
 *
 * @param {HTMLElement} toolbar
 */
export function ensureBatchSelectionUi(toolbar) {
  if (!(toolbar instanceof HTMLElement) || document.getElementById('todo-batch-select-btn')) return;
  const btn = document.createElement('cr-icon-button');
  btn.id = 'todo-batch-select-btn';
  btn.className = 'todo-batch-select-trigger';
  btn.setAttribute('aria-pressed', 'false');
  const icon = document.createElement('span');
  icon.className = 'mdi mdi-checkbox-multiple-marked-outline';
  icon.setAttribute('aria-hidden', 'true');
  btn.appendChild(icon);
  btn.addEventListener('click', () => toggleBatchSelectionMode());
  const refreshBtn = document.getElementById('todo-refresh-btn');
  if (refreshBtn?.parentNode) {
    refreshBtn.parentNode.insertBefore(btn, refreshBtn.nextSibling);
  } else {
    toolbar.appendChild(btn);
  }
  syncBatchSelectTrigger();
}

const TODO_SEARCH_DEBOUNCE_MS = 150;

/**
 * Search button next to the filter trigger; the input row opens below the toolbar.
 *
 * @param {HTMLElement} toolbar
 * @param {HTMLElement} anchor
 */
export function ensureTodoSearchUi(toolbar, anchor) {
  if (toolbar.querySelector('.todo-search-btn')) return;
  const button = document.createElement('cr-icon-button');
  button.className = 'todo-search-btn';
  button.setAttribute('aria-label', t('todo.search'));
  button.title = t('todo.search');
  button.appendChild(createSpan('mdi mdi-magnify', true));
  const wrap = document.createElement('div');
  wrap.id = 'todo-search-row';
  wrap.className = 'todo-search panel-toolbar';
  wrap.hidden = true;
  const field = document.createElement('div');
  field.className = 'todo-search-field';
  const input = document.createElement('cr-bar-input');
  input.setAttribute('type', 'text');
  input.setAttribute('placeholder', t('todo.searchPlaceholder'));
  input.setAttribute('aria-label', t('todo.search'));
  const clear = document.createElement('cr-icon-button');
  clear.className = 'todo-search-clear';
  clear.setAttribute('aria-label', t('todo.searchClear'));
  clear.title = t('todo.searchClear');
  clear.appendChild(createSpan('mdi mdi-close', true));
  clear.hidden = true;
  field.append(input, clear);
  const useFilters = document.createElement('cr-checkbox');
  useFilters.className = 'todo-search-use-filters';
  useFilters.checked = S.todoSearchUseFilters;
  useFilters.setAttribute('aria-label', t('todo.searchUseFilters'));
  useFilters.textContent = t('todo.searchUseFilters');
  wrap.append(field, useFilters);
  let typingTimer = 0;
  const filterList = () => {
    clearTimeout(typingTimer);
    typingTimer = 0;
    if (S.latestItems.length || S.listEl?.querySelector('.todo-empty')) renderList({ items: S.latestItems });
    scheduleTodoViewMemoryCapture();
  };
  const readQuery = () => {
    S.todoSearchQuery = String(input.value || '');
    clear.hidden = !S.todoSearchQuery;
    button.classList.toggle('todo-search-btn--active', !!S.todoSearchQuery.trim());
  };
  const apply = () => {
    readQuery();
    filterList();
  };
  // Typing repaints the list once the keys pause; clear and close apply at once.
  input.addEventListener('input', () => {
    readQuery();
    clearTimeout(typingTimer);
    typingTimer = window.setTimeout(filterList, TODO_SEARCH_DEBOUNCE_MS);
  });
  clear.addEventListener('click', () => {
    input.value = '';
    apply();
    input.focus?.();
  });
  useFilters.addEventListener('cr-change', () => {
    S.todoSearchUseFilters = useFilters.checked;
    apply();
  });
  button.addEventListener('click', () => {
    wrap.hidden = !wrap.hidden;
    if (wrap.hidden) {
      input.value = '';
      apply();
    } else {
      input.focus?.();
    }
  });
  anchor.parentNode?.insertBefore(button, anchor.nextSibling);
  toolbar.insertAdjacentElement('afterend', wrap);
}

/**
 * @param {string} message
 * @returns {Promise<boolean>}
 */
export function confirmAction(message) {
  return crConfirm(message);
}
