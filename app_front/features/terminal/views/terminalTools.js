import { html, render } from 'lit';
import { t } from '../../../i18n/index.js';
import { crPrompt } from '../../../lib/crDialogs.js';
import { getTerminalReadOnly } from '../services/terminalSettings.js';
import { sendSequenceToTerminalState } from '../services/inputDispatch.js';
import { findTerminal, terminalState, terminals } from '../state/terminalStore.js';
import { getQuickCommands } from '../components/quickCommands.js';

const keys = [
  ['Esc', '\x1b'], ['Tab', '\t'], ['Ctrl+C', '\x03'], ['↑', '\x1b[A'], ['↓', '\x1b[B'],
  ['←', '\x1b[D'], ['→', '\x1b[C'], ['Ctrl+R', '\x12'], ['Ctrl+L', '\x0c'],
];

export function switchDraft(bar, previous, next) {
  if (!bar?.input || !bar.setValue || previous === next) return;
  if (previous) previous.draft = bar.input.value;
  bar.setValue(next?.draft || '', { focus: false });
}

export function paintSessions(select, refresh) {
  const host = document.getElementById('terminal-sessions');
  if (!host) return;
  const active = findTerminal(terminalState.activeId);
  const pending = terminals.find(row => row !== active && row.adminPending);
  async function rename() {
    if (!active) return;
    const value = await crPrompt(t('terminal.rename'), { defaultValue: active.title });
    const name = value?.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!name || !terminals.includes(active)) return;
    active.title = name;
    refresh();
  }
  render(html`
    <div class="terminal-strip" role="group" aria-label=${t('terminal.listAria')}>
      ${terminals.map(row => html`
        <cr-bar-button variant=${row === active ? 'primary' : 'default'}
          aria-current=${row === active ? 'true' : 'false'}
          title=${row.title} @click=${() => select(row.id)}>
          <span class="terminal-dot" data-state=${row._connectionStatus}
            aria-label=${t('terminal.' + (row._connectionStatus || 'disconnected') + 'State')} role="img"></span>
          <span class="terminal-name">${row.title}</span>
          ${row.unread ? html`<span class="terminal-unread" role="img"
            aria-label=${t('terminal.newOutput')} title=${t('terminal.newOutput')}>●</span>` : ''}
        </cr-bar-button>`)}
    </div>
    ${pending ? html`<cr-bar-button class="terminal-pending" @click=${() => select(pending.id)}
      title=${pending.title} aria-label=${t('terminal.adminRequest') + ' · ' + pending.title}>
      <span class="mdi mdi-key-outline" aria-hidden="true"></span> Admin
    </cr-bar-button>` : ''}
    <cr-icon-button title=${t('terminal.rename')} aria-label=${t('terminal.rename')} @click=${rename}>
      <span class="mdi mdi-pencil-outline" aria-hidden="true"></span>
    </cr-icon-button>`, host);
  const tab = host.querySelector('[aria-current=true]');
  if (tab && tab.parentElement.clientWidth) {
    const strip = tab.parentElement;
    const delta = tab.getBoundingClientRect().left - strip.getBoundingClientRect().left;
    if (delta < 0 || delta + tab.offsetWidth > strip.clientWidth) strip.scrollLeft += delta;
  }
}

export function mountTerminalKeys(wrap, bar) {
  const host = document.createElement('div');
  host.className = 'terminal-tools';
  wrap.prepend(host);
  let snippets = false;
  function notice(key) {
    host.querySelector('[role=status]').textContent = key ? t('terminal.' + key) : '';
  }
  function send(seq) {
    if (getTerminalReadOnly()) return notice('locked');
    const target = findTerminal(terminalState.activeId);
    notice(sendSequenceToTerminalState(target, seq, {focus:false}) ? '' : 'disconnectedState');
  }
  function insert(value) {
    if (getTerminalReadOnly()) return notice('locked');
    if (bar.input.value.trim()) return notice('draftBusy');
    bar.setValue(value, {focus:true});
    notice(value === 'cadmin ' ? 'adminHint' : '');
  }
  bar.root.addEventListener('input', () => notice(''));
  function draw() {
    render(html`
      <div class="terminal-strip" @mousedown=${e => e.preventDefault()}>
        <cr-icon-button title=${t('terminal.snippets')} aria-label=${t('terminal.snippets')}
          @click=${() => { snippets = !snippets; draw(); }}>
          <span class=${snippets ? 'mdi mdi-keyboard' : 'mdi mdi-flash'}></span>
        </cr-icon-button>
        ${snippets ? getQuickCommands().map(cmd => html`
          <cr-bar-button title=${cmd} @click=${() => insert(cmd)}><span class="terminal-name">${cmd}</span></cr-bar-button>`)
          : keys.map(([label, seq]) => html`<cr-bar-button @click=${() => send(seq)}>${label}</cr-bar-button>`)}
        <cr-bar-button title=${t('terminal.adminHint')} @click=${() => insert('cadmin ')}>
          <span class="mdi mdi-key-outline"></span> cadmin
        </cr-bar-button>
      </div>
      <div class="cr-hint" role="status"></div>`, host);
  }
  draw();
}

export function mountJumpToBottom(term, wrap) {
  const button = document.createElement('cr-icon-button');
  button.className = 'terminal-jump-end';
  button.title = t('terminal.jumpEnd');
  button.setAttribute('aria-label', button.title);
  button.textContent = '↓';
  button.addEventListener('click', () => term.scrollToBottom());
  wrap.append(button);
  function sync() {
    const { viewportY, baseY } = term.buffer.active;
    button.hidden = viewportY >= baseY;
  }
  term.onScroll(sync);
  term.onResize(sync);
  term.buffer.onBufferChange(sync);
  sync();
}
