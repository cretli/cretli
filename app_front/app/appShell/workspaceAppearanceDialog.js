/**
 * Workspace settings card helpers split out of workspaceSettings.js: icon
 * buttons, control value reads, and the colour/icon appearance dialog with its
 * badge painter. None of them depend on the settings draft state.
 */
import { t } from '../../i18n/index.js';
import { postWorkspaceIcon } from '../../core/api/settings.js';
import { createWorkspaceIconImage, workspaceIconImageUrl } from '../../features/sidebar/sidebarWorkspaceMarker.js';

/**
 * @param {{ variant?: string, title: string, icon: string, disabled?: boolean, onClick: () => void }} options
 * @returns {HTMLElement}
 */
export function createIconButton(options) {
  const btn = /** @type {HTMLElement & { disabled?: boolean }} */ (document.createElement('cr-icon-button'));
  if (options.variant) btn.setAttribute('variant', options.variant);
  btn.title = options.title;
  btn.setAttribute('aria-label', options.title);
  if (options.disabled) btn.disabled = true;
  const icon = document.createElement('span');
  icon.className = `mdi ${options.icon}`;
  icon.setAttribute('aria-hidden', 'true');
  btn.appendChild(icon);
  btn.addEventListener('click', (event) => {
    if (btn.disabled) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    options.onClick();
  });
  return btn;
}

/**
 * @param {(Element & { value?: unknown }) | null} el
 * @returns {string}
 */
export function readControlValue(el) {
  if (!el) return '';
  return String(el.value || '').trim();
}

const WORKSPACE_COLORS = ['', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray'];

/**
 * Paints a compact color + icon marker element (used in card headers and modal preview).
 *
 * @param {HTMLElement} el
 * @param {{ color?: string, icon?: string }} appearance
 */
export function paintAppearanceBadge(el, appearance) {
  const color = String(appearance?.color || '').trim();
  const icon = String(appearance?.icon || '').trim();
  WORKSPACE_COLORS.forEach((c) => {
    if (c) el.classList.remove(`ws-color-${c}`);
  });
  if (color) el.classList.add(`ws-color-${color}`);
  const imageUrl = workspaceIconImageUrl(icon);
  el.classList.toggle('has-color', Boolean(color));
  el.classList.toggle('has-icon', Boolean(icon));
  el.classList.toggle('has-image', Boolean(imageUrl));
  if (imageUrl) {
    el.replaceChildren(createWorkspaceIconImage(imageUrl));
  } else if (icon) {
    el.textContent = icon;
  } else {
    const fallback = document.createElement('span');
    fallback.className = 'mdi mdi-folder-outline';
    fallback.setAttribute('aria-hidden', 'true');
    el.replaceChildren(fallback);
  }
}

/**
 * Opens a `<cr-dialog>` to edit workspace accent color and icon (emoji or uploaded image) with live preview.
 *
 * @param {{
 *   name: string,
 *   color: string,
 *   icon: string,
 *   onChange: (next: { color: string, icon: string }) => void,
 * }} options
 */
export function openWorkspaceAppearanceDialog({ name, color: initialColor, icon: initialIcon, onChange }) {
  let currentColor = String(initialColor || '');
  let currentIcon = String(initialIcon || '');

  const dialog = /** @type {HTMLElement & { heading: string, show: () => void, hide: () => void }} */ (
    document.createElement('cr-dialog')
  );
  dialog.heading = t('workspace.appearanceDialogTitle');
  dialog.style.setProperty('--cr-dialog-max-width', '25rem');

  const content = document.createElement('div');
  content.className = 'settings-workspace-appearance-modal';

  const preview = document.createElement('div');
  preview.className = 'settings-workspace-appearance-preview';
  const previewBadge = document.createElement('span');
  previewBadge.className = 'settings-workspace-appearance-badge';
  const previewName = document.createElement('span');
  previewName.className = 'settings-workspace-appearance-name';
  previewName.textContent = name || t('settings.workspaceTitle');
  preview.append(previewBadge, previewName);
  content.appendChild(preview);

  const colorField = document.createElement('div');
  colorField.className = 'cr-field';
  const colorLabel = document.createElement('span');
  colorLabel.className = 'cr-field-label';
  colorLabel.textContent = t('workspace.colorLabel');
  const swatches = document.createElement('div');
  swatches.className = 'settings-workspace-swatches';
  swatches.setAttribute('role', 'radiogroup');
  swatches.setAttribute('aria-label', t('workspace.colorLabel'));

  const syncPreviewAndSwatches = () => {
    paintAppearanceBadge(previewBadge, { color: currentColor, icon: currentIcon });
    swatches.querySelectorAll('button').forEach((btn) => {
      const active = (btn.dataset.color || '') === currentColor;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  };

  const emitChange = () => {
    syncPreviewAndSwatches();
    onChange({ color: currentColor, icon: currentIcon });
  };

  WORKSPACE_COLORS.forEach((key) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `settings-workspace-swatch${key ? ` ws-color-${key}` : ' is-none'}`;
    btn.dataset.color = key;
    btn.setAttribute('role', 'radio');
    btn.title = key ? t(`workspace.color.${key}`) : t('workspace.colorNone');
    btn.setAttribute('aria-label', btn.title);
    btn.addEventListener('click', () => {
      currentColor = key;
      emitChange();
    });
    swatches.appendChild(btn);
  });
  colorField.append(colorLabel, swatches);
  content.appendChild(colorField);

  const iconField = document.createElement('div');
  iconField.className = 'cr-field';
  const iconLabel = document.createElement('span');
  iconLabel.className = 'cr-field-label';
  iconLabel.textContent = t('workspace.iconLabel');
  const iconInput = /** @type {import('../../components/ui/cr-bar-input.js').CrBarInput} */ (
    document.createElement('cr-bar-input')
  );
  iconInput.setAttribute('aria-label', t('workspace.iconLabel'));
  iconInput.setAttribute('maxlength', '16');
  iconInput.placeholder = t('workspace.iconPlaceholder');
  // The text field and emoji picker only hold emoji; an image token is shown in the preview instead.
  const emojiValue = () => (workspaceIconImageUrl(currentIcon) ? '' : currentIcon);
  iconInput.value = emojiValue();

  const iconPicker = /** @type {HTMLElement & { value: string }} */ (document.createElement('cr-emoji-picker'));
  iconPicker.value = emojiValue();

  const imageRow = document.createElement('div');
  imageRow.className = 'settings-workspace-icon-image-row';
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/png,image/jpeg,image/webp';
  fileInput.hidden = true;
  const uploadBtn = document.createElement('cr-bar-button');
  uploadBtn.textContent = t('workspace.iconImageUpload');
  const removeBtn = document.createElement('cr-bar-button');
  removeBtn.textContent = t('workspace.iconImageRemove');
  const imageHint = document.createElement('span');
  imageHint.className = 'settings-workspace-icon-image-hint';
  imageHint.textContent = t('workspace.iconImageHint');
  const imageError = document.createElement('span');
  imageError.className = 'settings-workspace-icon-image-error';
  imageError.hidden = true;
  const syncImageControls = () => {
    removeBtn.style.display = workspaceIconImageUrl(currentIcon) ? '' : 'none';
  };
  uploadBtn.addEventListener('click', () => fileInput.click());
  removeBtn.addEventListener('click', () => {
    currentIcon = '';
    iconInput.value = '';
    iconPicker.value = '';
    syncImageControls();
    emitChange();
  });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    imageError.hidden = true;
    uploadBtn.setAttribute('disabled', '');
    try {
      const result = await postWorkspaceIcon(file);
      if (!result?.ok || !result.icon) throw new Error(result?.error || 'upload failed');
      currentIcon = result.icon;
      iconInput.value = '';
      iconPicker.value = '';
      syncImageControls();
      emitChange();
    } catch (err) {
      imageError.textContent = t('workspace.iconImageError', { error: String(/** @type {any} */ (err)?.message || err) });
      imageError.hidden = false;
    } finally {
      uploadBtn.removeAttribute('disabled');
    }
  });
  imageRow.append(fileInput, uploadBtn, removeBtn, imageHint, imageError);
  syncImageControls();

  iconInput.addEventListener('input', () => {
    currentIcon = readControlValue(iconInput);
    iconPicker.value = currentIcon;
    syncImageControls();
    syncPreviewAndSwatches();
  });
  iconInput.addEventListener('change', () => {
    currentIcon = readControlValue(iconInput);
    iconPicker.value = currentIcon;
    syncImageControls();
    emitChange();
  });
  iconPicker.addEventListener('cr-change', (/** @type {CustomEvent} */ ev) => {
    currentIcon = String(ev.detail?.value || '');
    iconInput.value = currentIcon;
    iconPicker.value = currentIcon;
    syncImageControls();
    emitChange();
  });
  iconField.append(iconLabel, iconInput, iconPicker, imageRow);
  content.appendChild(iconField);
  dialog.appendChild(content);

  const doneBtn = document.createElement('cr-bar-button');
  doneBtn.setAttribute('slot', 'actions');
  doneBtn.setAttribute('variant', 'primary');
  doneBtn.textContent = t('common.close');
  doneBtn.addEventListener('click', () => dialog.hide());
  dialog.appendChild(doneBtn);

  dialog.addEventListener('cr-dialog-close', () => {
    dialog.remove();
  });

  document.body.appendChild(dialog);
  syncPreviewAndSwatches();
  dialog.show();
}
