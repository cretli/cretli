/**
 * Which projects a registered Android device is available in: every project, or a chosen list.
 * Shared by Settings > Android and the chat card. The element only shows the choice and emits
 * `cr-android-projects-change` with `{ projects: 'all' | string[], expectedProjects: string[] }`; the owner saves it. The server
 * refuses the change when `expectedProjects`, the list shown here, is out of date.
 */
import { LitElement, html, nothing } from 'lit';
import { live } from 'lit/directives/live.js';
import { t } from '../../i18n/index.js';
import { getWorkspaces } from '../../core/api/workspace.js';
import { chatShell } from '../chat/state/chatShellState.js';
import { folderName } from './androidLabModel.js';
import '../../components/ui/index.js';

/**
 * Checkbox rows: known projects plus folders the device already has, so a removed project can
 * still be unticked.
 * @param {Array<Record<string, any>>} workspaces @param {string[]} selected
 * @param {(key: string) => string} [preferredFolder]
 * @returns {Array<{ folder: string, name: string }>}
 */
export function projectOptions(workspaces, selected, preferredFolder = () => '') {
  const names = new Map();
  for (const row of workspaces || []) {
    const folder = String(preferredFolder(row.sidebarKey || row.workspaceFile || '') || row.workspaceFolder || row.workspaceDir || '').replace(/(.)\/$/, '$1');
    if (folder && !names.has(folder)) names.set(folder, row.name || folderName(folder));
  }
  for (const folder of selected) if (!names.has(folder)) names.set(folder, folderName(folder));
  return [...names].map(([folder, name]) => ({ folder, name })).sort((a, b) => a.name.localeCompare(b.name));
}

class CrAndroidDeviceProjects extends LitElement {
  static properties = {
    projects: { attribute: false },
    workspace: { type: String },
    disabled: { type: Boolean },
    _workspaces: { state: true },
    _failed: { state: true },
  };

  constructor() {
    super();
    /** @type {string[]} folders; empty = every project */
    this.projects = [];
    this.workspace = '';
    this.disabled = false;
    /** @type {Array<Record<string, any>> | null} */
    this._workspaces = null;
    this._failed = false;
    this.onLanguage = () => this.requestUpdate();
  }

  createRenderRoot() { return this; }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cr-lang-changed', this.onLanguage);
  }

  disconnectedCallback() {
    window.removeEventListener('cr-lang-changed', this.onLanguage);
    super.disconnectedCallback();
  }

  /** The list is read when the section opens, not for every device tile. */
  async load() {
    if (this._workspaces) return;
    this._failed = false;
    try {
      const data = await getWorkspaces();
      this._workspaces = Array.isArray(data) ? data : data?.workspaces || [];
    } catch { this._failed = true; }
  }

  /** @param {'all' | string[]} projects */
  emit(projects) {
    this.dispatchEvent(new CustomEvent('cr-android-projects-change', { detail: { projects, expectedProjects: [...(this.projects || [])] }, bubbles: true, composed: true }));
  }

  render() {
    const selected = this.projects || [];
    const all = !selected.length;
    const options = projectOptions(this._workspaces || [], selected, (key) => /** @type {(key: string) => string} */ (chatShell.getPreferredWorkspaceFolderForChat)?.(key) || '');
    const nameOf = (folder) => options.find((row) => row.folder === folder)?.name || folderName(folder);
    return html`<details class="cr-disclosure cr-disclosure--compact" data-android-device-projects @toggle=${(e) => { if (e.target.open) void this.load(); }}>
      <summary>${t('androidLab.projects.summary', { names: all ? t('androidLab.projects.all') : selected.map(nameOf).join(', ') })}</summary>
      <div class="cr-form">
        <cr-checkbox data-android-projects-all .checked=${live(all)} ?disabled=${this.disabled || (all && !this.workspace)}
          @cr-change=${(e) => this.emit(e.detail.checked ? 'all' : [this.workspace])}>${t('androidLab.projects.all')}</cr-checkbox>
        <span class="cr-hint">${t('androidLab.projects.allHint')}</span>
        ${this._failed ? html`<p class="cr-status" data-tone="error" role="alert">${t('androidLab.projects.loadFailed')}</p>` : nothing}
        ${all ? nothing : options.map(({ folder, name }) => {
          const checked = selected.includes(folder);
          // live(): a refused change must also reset the box the user has just ticked.
          // A device always belongs to at least one project.
          return html`<cr-checkbox data-android-project=${folder} title=${folder} .checked=${live(checked)} ?disabled=${this.disabled || (checked && selected.length === 1)}
            @cr-change=${(e) => this.emit(e.detail.checked ? [...selected, folder] : selected.filter((item) => item !== folder))}>${name}</cr-checkbox>`;
        })}
      </div>
    </details>`;
  }
}

if (!customElements.get('cr-android-device-projects')) customElements.define('cr-android-device-projects', CrAndroidDeviceProjects);
export { CrAndroidDeviceProjects };
