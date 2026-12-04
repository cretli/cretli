import { CrDropdownMenu } from '../../components/ui/cr-dropdown-menu.js';
import { t } from '../../i18n/index.js';
import { createWorkspaceMarkerElement } from './sidebarWorkspaceMarker.js';

/**
 * Workspace row passed via `items`: a menu option plus workspace-specific fields.
 * @typedef {import('../../components/ui/cr-dropdown-menu.js').CrDropdownMenuItem & {
 *   chatCount?: number,
 *   visible?: boolean,
 *   isScopeAll?: boolean,
 * }} CrWorkspaceMenuItem
 */

/** Leading icon of the "all workspaces" scope row. */
function scopeAllIcon() {
  const icon = document.createElement('span');
  icon.className = 'mdi mdi-folder-multiple-outline';
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

/**
 * Workspace navigation menu built on the shared `cr-dropdown-menu` primitive.
 * Mounted in body so the sidebar cannot clip it.
 */
class CrWorkspaceMenu extends CrDropdownMenu {
  constructor() {
    super();
    /** @type {'menu' | 'listbox'} */
    this.roleType = 'listbox';
    this.focusSelectedOnOpen = true;
    this.triggerKeyboardNavigation = false;
    this.hapticOnSelect = true;
    this.addEventListener('cr-menu-select', (event) => {
      const value = /** @type {CustomEvent<{ value: string }>} */ (event).detail.value;
      if (value === this.value) return;
      this.dispatchEvent(new CustomEvent('cr-workspace-change', {
        detail: { value },
        bubbles: true,
        composed: true,
      }));
    });
    this.addEventListener('cr-menu-toggle', (event) => {
      const { value, checked } = /** @type {CustomEvent<{ value: string, checked: boolean }>} */ (event).detail;
      this.dispatchEvent(new CustomEvent('cr-workspace-visibility-change', {
        detail: { value, visible: checked === true },
        bubbles: true,
        composed: true,
      }));
    });
  }

  getListAriaLabel() {
    return t('workspace.quickSwitchAria');
  }

  getEmptyText() {
    return t('workspace.none');
  }

  /** @returns {import('../../components/ui/cr-dropdown-menu.js').CrDropdownMenuItem[]} */
  getRenderItems() {
    /** @type {CrWorkspaceMenuItem[]} */
    const raw = Array.isArray(this.items) ? this.items : [];
    return raw.map((item) => ({
      ...item,
      kind: /** @type {const} */ ('option'),
      leading: () => (item.isScopeAll ? scopeAllIcon() : createWorkspaceMarkerElement(item)),
      count: typeof item.chatCount === 'number' ? item.chatCount : item.count,
      trailingCheckbox: typeof item.visible === 'boolean'
        ? {
          checked: item.visible,
          ariaLabel: t('workspace.toggleSidebarVisibilityAria', { name: item.label || '' }),
          title: t(item.visible ? 'workspace.hideInSidebarTitle' : 'workspace.showInSidebarTitle'),
        }
        : item.trailingCheckbox,
    }));
  }
}

if (!customElements.get('cr-workspace-menu')) customElements.define('cr-workspace-menu', CrWorkspaceMenu);
export { CrWorkspaceMenu };
