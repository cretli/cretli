import { html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/cr-searchable-select.js';

// Keep an unconfirmed selection local to the view, separate from the shared decision record.
const selections = new WeakMap();

export function projectTodoPicker(host, card) {
  const choices = card.kind === 'project_todo_start' && card.subject?.choices;
  if (!choices) return { view: nothing, required: false, selectedTodoId: undefined };
  const key = card.id + ':' + card.revision;
  const selected = choices.find(row => row.id === selections.get(host)?.get(key));
  const options = choices.map(row => ({
    value: row.id,
    label: row.title + ' · ' + row.id.slice(0, 8),
    description: t('todo.status' + row.status[0].toUpperCase() + row.status.slice(1)),
  }));
  function change(event) {
    if (!selections.has(host)) selections.set(host, new Map());
    selections.get(host).set(key, event.detail.value);
    host.requestUpdate();
  }
  return {
    required: !selected,
    selectedTodoId: selected?.id,
    view: html`<cr-searchable-select data-project-todo-picker search-words
      aria-label=${t('decisions.pickTask')} placeholder=${t('decisions.pickTask')}
      search-placeholder=${t('decisions.searchTask')} empty-label=${t('decisions.noTask')}
      .searchThreshold=${0} .options=${options} .value=${selected?.id || ''}
      @cr-change=${change}></cr-searchable-select>
      ${selected ? html`<p class="summary">${selected.title} · ${selected.id.slice(0, 8)}</p>` : nothing}`,
  };
}
