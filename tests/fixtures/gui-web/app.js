/** Renders the list, detail and save-count views; the server owns the state. */
'use strict';

const view = document.getElementById('view');
let state = { records: [], mutationCount: 0 };

function node(tag, text, attributes = {}) {
  const element = document.createElement(tag);
  element.textContent = text;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

async function post(path, payload) {
  const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  if (response.ok) state = await response.json();
  return response.ok;
}

function renderList() {
  const form = document.createElement('form');
  const input = node('input', '', { type: 'text', 'aria-label': 'Note', name: 'note' });
  form.append(input, node('button', 'Save', { type: 'submit' }));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (input.value && await post('/api/save', { text: input.value })) location.hash = 'saves';
  });
  // Two identically labelled buttons on purpose: acting on either is ambiguous.
  const duplicates = document.createElement('p');
  for (let i = 0; i < 2; i += 1) {
    const button = node('button', 'Archive', { type: 'button' });
    button.addEventListener('click', () => post('/api/archive', {}));
    duplicates.append(button);
  }
  const list = document.createElement('ul');
  for (const record of state.records) {
    const item = document.createElement('li');
    item.style.padding = '12px';
    item.append(node('a', `${record.id} — ${record.text}`, { href: `#record/${record.id}` }));
    list.append(item);
  }
  view.replaceChildren(form, duplicates, list);
}

async function render() {
  const [route, id] = location.hash.slice(1).split('/');
  if (route === 'record') await post('/api/select', { id });
  else state = await (await fetch('/api/state')).json();
  const record = state.records.find((entry) => entry.id === id);
  if (route === 'record' && record) view.replaceChildren(node('h1', `Detail ${record.id}`), node('p', record.text));
  else if (route === 'saves') {
    const last = state.records.at(-1);
    view.replaceChildren(node('h1', `Saves: ${state.mutationCount}`), node('p', `Last record: ${last.id} — ${last.text}`));
  } else renderList();
}

window.addEventListener('hashchange', render);
render();
