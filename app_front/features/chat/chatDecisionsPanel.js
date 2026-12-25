/**
 * "Decisions" tab of the chat side panel: every pending card of the active chat with its full
 * question, an answer action (the live decision card dialog) and archiving of stale questions.
 * The document and side effects are injected so tests can drive it without a browser.
 */
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { decisionDismissRequest, formatDecisionSendError } from '../decisions/decisionLogic.js';

/**
 * @param {{
 *   root: HTMLElement,
 *   getChatId: () => string,
 *   getDecisions: (chatId: string) => any[],
 *   isLoaded: () => boolean,
 *   subscribe: (listener: () => void) => () => void,
 *   onAnswer: (chatId: string, decisionId: string) => void,
 *   onArchived: (decisionId: string) => void,
 *   onRefresh: () => void,
 *   fetchImpl?: typeof cretliApiFetch,
 *   doc?: Document,
 * }} deps
 */
export function createChatDecisionsPanel(deps) {
  const { root } = deps;
  const doc = deps.doc || document;
  const fetchImpl = deps.fetchImpl || cretliApiFetch;
  /** @type {Set<string>} ids with an archive request in flight */
  const archiving = new Set();
  let shownChatId = '';
  let message = '';

  const make = (tag, className = '', text = '') => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const button = (label, action, onClick) => {
    const node = make('cr-bar-button', '', label);
    node.dataset.decisionAction = action;
    node.addEventListener('click', onClick);
    return node;
  };

  async function archive(card) {
    if (archiving.has(card.id)) return;
    const chatId = shownChatId;
    archiving.add(card.id);
    message = '';
    render();
    let failure = '';
    try {
      const { url, init } = decisionDismissRequest(card);
      const response = await fetchImpl(url, init);
      if (response.ok) deps.onArchived(card.id);
      else {
        const body = await response.json().catch(() => ({}));
        failure = formatDecisionSendError(response.status, body, t) || t('decisions.dismissError');
      }
    } catch {
      failure = t('decisions.dismissError');
    }
    archiving.delete(card.id);
    // The server state may differ from the list either way (archived, or changed meanwhile).
    deps.onRefresh();
    // A late reply must not report into another chat's list.
    if (chatId === shownChatId) message = failure;
    render();
  }

  function item(chatId, card) {
    const row = make('li', 'chat-decisions-item');
    row.dataset.decisionId = card.id;
    row.append(make('strong', 'chat-decisions-title', card.title || card.id.slice(0, 8)));
    if (card.content) row.append(make('p', 'chat-decisions-content', card.content));
    const actions = make('div', 'chat-decisions-actions');
    const answer = button(t('sendBar.decisionBannerOpen'), 'answer', () => deps.onAnswer(chatId, card.id));
    const dismiss = button(t('decisions.dismiss'), 'archive', () => void archive(card));
    if (archiving.has(card.id)) {
      answer.setAttribute('disabled', '');
      dismiss.setAttribute('disabled', '');
    }
    actions.append(answer, dismiss);
    row.append(actions);
    return row;
  }

  function render() {
    const chatId = deps.getChatId();
    if (chatId !== shownChatId) {
      shownChatId = chatId;
      message = '';
    }
    const cards = chatId ? deps.getDecisions(chatId) : [];
    const heading = make('p', 'chat-decisions-count');
    if (cards.length) heading.textContent = t('chat.decisionsCount', { count: cards.length });
    else heading.textContent = t(deps.isLoaded() ? 'chat.decisionsEmpty' : 'chat.decisionsLoading');
    const status = make('p', 'chat-settings-hint-inline', message);
    status.setAttribute('role', 'status');
    const list = make('ul', 'chat-decisions-list');
    list.append(...cards.map((card) => item(chatId, card)));
    root.replaceChildren(heading, status, list);
  }

  const unsubscribe = deps.subscribe(render);
  render();

  return { render, destroy: unsubscribe };
}
