/**
 * Todo controls in the sidebar mode bar: one filter icon (status, review,
 * integration, sort and list actions, like the chat filter menu) and a
 * "new task" square. The tabs move into the same bar, next to them.
 */
import { t } from '../../../i18n/index.js';
import { CrDropdownMenu } from '../../../components/ui/cr-dropdown-menu.js';
import { invalidateTodoListCache } from '../../../core/api/index.js';
import { S, todoList } from '../state/todoPanelState.js';
import { toggleBatchSelectionMode } from '../services/todoBatchFlow.js';
import { isIntegrationPendingSelection } from '../services/todoPanelContext.js';
import { refreshTodoList } from '../services/todoListRefresh.js';
import {
  applyStatusFilterToggle,
  applyTodoSort,
  openUsageDialog,
  statusFilterMenuItems,
  todoSortMenuItems,
} from './todoToolbar.js';

const SORT_PREFIX = 'sort:';
const ACTION_PREFIX = 'action:';

/** Whether the list differs from the default view (pending integration, manual order). */
function viewOptionsChanged() {
  return Boolean(todoList.rootStatus.get())
    || Boolean(todoList.review.get())
    || !isIntegrationPendingSelection(todoList.integration.get())
    || S.todoSort !== 'manual';
}

/** @returns {import('../../../components/ui/cr-dropdown-menu.js').CrDropdownMenuItem[]} */
function menuItems() {
  return [
    ...statusFilterMenuItems(),
    { kind: 'heading', label: t('todo.sortTitle') },
    ...todoSortMenuItems(SORT_PREFIX),
    { kind: 'divider' },
    {
      kind: 'option',
      value: ACTION_PREFIX + 'select',
      icon: 'mdi-checkbox-multiple-marked-outline',
      label: t(S.batchSelectionMode ? 'todo.batchSelectModeExit' : 'todo.batchSelectMode'),
      description: S.batchSelectionMode ? '' : t('todo.batchSelectLongPressHint'),
    },
    { kind: 'option', value: ACTION_PREFIX + 'refresh', icon: 'mdi-refresh', label: t('git.refreshTitle') },
    { kind: 'option', value: ACTION_PREFIX + 'usage', icon: 'mdi-chart-box-outline', label: t('todo.usageOpenTitle') },
  ];
}

/** Move the todo tabs into the mode bar, left of its action squares. */
function mountTabsInModeBar() {
  const tabs = document.getElementById('todo-tabs');
  const actions = document.querySelector('#sidebar-mode-bar .sidebar-mode-actions');
  if (tabs && actions && tabs.parentElement !== actions.parentElement) {
    actions.parentElement?.insertBefore(tabs, actions);
  }
}

export function ensureTodoModeMenu() {
  mountTabsInModeBar();
  const trigger = document.getElementById('sidebar-todo-filter-btn');
  const newBtn = document.getElementById('sidebar-todo-new-btn');
  if (!trigger || S.todoModeMenu) return;
  const menu = new CrDropdownMenu();
  menu.className = 'sidebar-filter-panel todo-mode-menu';
  menu.placement = 'bottom-end';
  menu.minWidthPx = 240;
  menu.maxHeightPx = 460;
  menu.closeOnSelect = false;
  document.body.appendChild(menu);
  S.todoModeMenu = menu;

  const sync = () => {
    trigger.classList.toggle('is-active', viewOptionsChanged() || S.batchSelectionMode === true);
    if (menu.isOpen()) menu.items = menuItems();
  };
  S.onTodoViewOptionsChanged = sync;

  menu.addEventListener('cr-menu-toggle', (event) => {
    applyStatusFilterToggle(/** @type {CustomEvent<any>} */ (event).detail);
    menu.items = menuItems();
  });
  menu.addEventListener('cr-menu-select', (event) => {
    const value = String(/** @type {CustomEvent<{ value: string }>} */ (event).detail.value || '');
    if (value.startsWith(SORT_PREFIX)) {
      applyTodoSort(value.slice(SORT_PREFIX.length));
      menu.items = menuItems();
      return;
    }
    menu.close();
    if (value === ACTION_PREFIX + 'select') toggleBatchSelectionMode();
    else if (value === ACTION_PREFIX + 'refresh') {
      // An explicit refresh must reach the server, never the short-lived list cache.
      invalidateTodoListCache();
      void refreshTodoList();
    } else if (value === ACTION_PREFIX + 'usage') openUsageDialog();
    sync();
  });
  trigger.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (menu.isOpen()) {
      menu.close();
      return;
    }
    menu.items = menuItems();
    void menu.show(trigger);
  });
  newBtn?.addEventListener('click', () => S.openNewTodoModal?.());
  sync();
}
