import { html, render } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/index.js';

const label = key => t(`settings.catalog.${key}`);

function showFiles() {
  const panel = /** @type {any} */ (document.createElement('cr-fs-picker'));
  panel.mode = 'file';
  panel.heading = t('fsPicker.chooseFile');
  panel.startPath = 'example';
  panel.previewFiles = ['README.md', 'index.html'];
  document.body.append(panel);
  panel.openPicker();
}

function showOverlay(tag, key) {
  const panel = document.createElement(tag);
  panel.heading = label(key);
  panel.closeLabel = label('close');
  panel.closable = true;
  panel.textContent = label('sample');
  panel.addEventListener(`${tag}-close`, () => panel.remove(), { once: true });
  document.body.append(panel);
  panel.show();
}

export function renderCatalog(host) {
  const options = ['first', 'second', 'disabled'].map(value => ({
    value, label: label(value), disabled: value === 'disabled',
  }));
  const card = (key, content) => html`<section class="cr-card">
    <h4>${label(key)}</h4>${content}
  </section>`;
  const toggle = ({ currentTarget }) => {
    currentTarget.setAttribute('aria-pressed', String(currentTarget.getAttribute('aria-pressed') !== 'true'));
  };
  const root = document.createElement('div');
  // Sample edits must stay out of the surrounding Settings change handlers.
  for (const type of ['input', 'change', 'cr-change', 'cr-tabs-change']) {
    root.addEventListener(type, event => event.stopPropagation());
  }
  root.className = 'ui-catalog-grid';
  render(html`
    <p class="cr-hint">${label('sample')}</p>
    ${card('actions', html`
      <div class="ui-catalog-row">
        <cr-bar-button variant="primary" @click=${() => showOverlay('cr-dialog', 'dialog')}>${label('dialog')}</cr-bar-button>
        <cr-bar-button @click=${() => showOverlay('cr-sheet', 'sheet')}>${label('sheet')}</cr-bar-button>
        <cr-bar-button @click=${showFiles}>${t('fsPicker.chooseFile')}</cr-bar-button>
        <cr-bar-button disabled>${label('disabled')}</cr-bar-button>
      </div>
      <div class="ui-catalog-row">
        <cr-icon-button aria-label=${label('filter')} aria-pressed="true" @click=${toggle}><span class="mdi mdi-filter-outline"></span></cr-icon-button>
        <cr-icon-button aria-label=${label('search')} disabled><span class="mdi mdi-magnify"></span></cr-icon-button>
        <cr-bar-button @click=${e => /** @type {any} */ (root.querySelector('cr-dropdown-menu')).show(e.currentTarget)}>${label('menu')}</cr-bar-button>
        <cr-dropdown-menu role-type="listbox" .items=${options} value="first" aria-label=${label('menu')}
          @cr-menu-select=${e => { e.currentTarget.value = e.detail.value; }}></cr-dropdown-menu>
      </div>`)}
    ${card('fields', html`
      <cr-form-field>
        <span slot="label">${label('search')}</span>
        <cr-bar-input type="search" aria-label=${label('search')} placeholder=${label('search')}></cr-bar-input>
      </cr-form-field>
      <cr-bar-select .options=${options} value="first" aria-label=${label('choices')}></cr-bar-select>
      <cr-searchable-select .options=${options} value="second" .searchThreshold=${0} aria-label=${label('search')}></cr-searchable-select>
      <cr-bar-textarea rows="2" placeholder=${label('sample')} aria-label=${label('fields')}></cr-bar-textarea>`)}
    ${card('choices', html`
      <cr-switch checked>${label('filter')}</cr-switch>
      <cr-checkbox checked>${label('first')}</cr-checkbox>
      <cr-checkbox disabled>${label('disabled')}</cr-checkbox>
      <div class="ui-catalog-row">${options.map(o => html`<cr-radio name="catalog-choice" value=${o.value}
        ?checked=${o.value === 'first'} ?disabled=${o.disabled}>${o.label}</cr-radio>`)}</div>
      <cr-swipe-picker .items=${options.slice(0, 2)} value="first" label=${label('choices')}></cr-swipe-picker>`)}
    ${card('navigation', html`
      <cr-tabs transient class="cr-tabs" role="tablist" aria-label=${label('navigation')}>
        ${options.slice(0, 2).map(o => html`<button type="button" class="cr-tab" role="tab" data-tab=${o.value}>${o.label}</button>`)}
      </cr-tabs>
      <cr-segmented-control compact value="first" aria-label=${label('choices')}>
        ${options.slice(0, 2).map(o => html`<button type="button" value=${o.value}>${o.label}</button>`)}
      </cr-segmented-control>
      <cr-collapsible><span slot="heading">${label('info')}</span>${label('sample')}</cr-collapsible>`)}
    ${card('feedback', html`
      <div class="ui-catalog-row">
        <cr-scope-badge label=${label('info')}></cr-scope-badge>
        <cr-badge tone="success">${label('success')}</cr-badge>
        <cr-badge tone="warn">${label('warning')}</cr-badge>
        <cr-badge tone="error">${label('error')}</cr-badge>
      </div>
      <cr-alert tone="info">${label('sample')}</cr-alert>
      <cr-meter value="65" label=${label('feedback')}></cr-meter>
      <cr-countdown-bar held label=${label('info')}></cr-countdown-bar>
      <cr-skeleton lines="2"></cr-skeleton>`)}
    ${card('emoji', html`<cr-emoji-picker></cr-emoji-picker>`)}
  `, root);
  host.replaceChildren(root);
}
