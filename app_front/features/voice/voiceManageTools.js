/**
 * `manage` voice tool: the voice side of the internal operator (ADR
 * docs/operator-internal-decision.md §10, owner amendment 2026-11-11).
 *
 * - Read-only spoken summaries: waiting-for-you digest, Watcher and cycles, todos, one tree.
 * - `ask` forwards a management question to the operator as an owner message
 *   (`source: voice`); `reply` reads the operator's short answer back.
 * - `card_read` / `card_confirm` answer a decision card: the card must be read aloud in
 *   this session, the owner must repeat its name (a bare "yes" never counts) and the
 *   driver must have spoken after the read-out. Human-only kinds additionally need the
 *   opt-in full voice authority and the voice passphrase, checked here on the client;
 *   the passphrase is captured with the model's microphone muted, is never a tool
 *   argument and never leaves this module. The resolution uses the existing human route
 *   (`POST /api/decisions/:id`) from this tab's session, marked `source: 'voice'`; the
 *   server re-checks every rule and refuses touch-only matters.
 *
 * No DOM and no network here: everything goes through `deps` (see `realtimeManageDeps.js`).
 */

import {
  classifyVoiceDecision, createVoiceDecisionWindow, spokenNameMatchesCard, verifyVoicePassphrase, voiceCardName,
} from '../../../lib/voice/voice-decision-policy.js';
import {
  buildAwaitingDigest, buildTodoSummary, buildTreeSummary, buildWatcherSummary, extractOperatorReply, matchTreeRoot, toSpokenSafe,
  VOICE_UNTRUSTED_NOTE,
} from '../../../lib/voice/voice-management-speech.js';

export const VOICE_MANAGE_ACTIONS = Object.freeze(['awaiting', 'watcher', 'todos', 'tree', 'ask', 'reply', 'card_read', 'card_confirm']);
const ASK_MAX_CHARS = 1000;
const OPTION_LABEL_CHARS = 40;

/**
 * @typedef {{ enabled: boolean, passphrase: { salt: string, hash: string, iterations: number } | null }} VoiceAuthority
 * @typedef {{ ask: (action: string, target: string) => void, consume: (action: string, target: string) => boolean }} DriverConfirm
 * @typedef {{
 *   listCards: () => Promise<Array<Record<string, any>>>,
 *   currentCardId?: () => string,
 *   workspaceLabel?: (folder: string) => string,
 *   getWatcherView: () => Promise<Record<string, any>|null>,
 *   listTodos: () => Promise<Array<Record<string, any>>>,
 *   askOperator: (text: string) => Promise<{ ok: boolean, error?: string }>,
 *   readOperatorThread: () => Promise<Array<Record<string, any>>>,
 *   getAuthority: () => Promise<VoiceAuthority>,
 *   capturePassphrase: () => Promise<string>,
 *   submitDecision: (input: { card: Record<string, any>, optionId: string, voice: Record<string, any> }) => Promise<{ ok: boolean, error?: string, code?: string, stale?: boolean }>,
 *   getActiveChatId: () => Promise<string>,
 *   audit?: (event: string, data: Record<string, unknown>) => void,
 *   now?: () => number,
 *   crypto?: Crypto,
 * }} ManageToolDeps
 */

/**
 * @param {unknown} value
 * @returns {number} 1-4 or 0
 */
function optionNumber(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 4 ? number : 0;
}

/**
 * @param {ManageToolDeps} deps
 */
export function createManageToolHandlers(deps) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const window = createVoiceDecisionWindow({ now });
  let askedAt = 0;
  const audit = (event, data) => { try { deps.audit?.(event, data); } catch { /* diagnostics only */ } };

  /** @param {Record<string, any>} card */
  async function bindingChatId(card) {
    return String(card?.subject?.chatId || '') || String(await deps.getActiveChatId() || '');
  }

  /** @param {string} code @param {string} error */
  function refuse(code, error) {
    return { ok: false, code, error };
  }

  async function pickCardToRead(text) {
    const cards = (await deps.listCards()).filter((card) => card && card.status === 'pending');
    if (cards.length === 0) return { error: refuse('no_card', 'No decision card is waiting.') };
    const spoken = String(text || '').trim();
    if (spoken) {
      const named = cards.filter((card) => spokenNameMatchesCard(spoken, card));
      if (named.length === 1) return { card: named[0] };
      if (named.length > 1) return { error: { ...refuse('ambiguous_card', 'Several cards match. Ask which one.'), candidates: named.slice(0, 3).map(voiceCardName) } };
      return { error: refuse('no_card', 'No waiting card has that name.') };
    }
    const currentId = deps.currentCardId?.() || '';
    const current = currentId ? cards.find((card) => card.id === currentId) : null;
    if (current) return { card: current };
    if (cards.length === 1) return { card: cards[0] };
    return { error: { ...refuse('ambiguous_card', 'Several cards are waiting. Ask which one, by name.'), candidates: cards.slice(0, 3).map(voiceCardName) } };
  }

  async function cardRead(args, driver) {
    const picked = await pickCardToRead(args?.text);
    if (picked.error) return picked.error;
    const card = picked.card;
    const authority = await deps.getAuthority();
    const tier = classifyVoiceDecision(card, '', { fullVoiceAuthority: authority?.enabled === true });
    const options = (Array.isArray(card.options) ? card.options : []).slice(0, 4).map((option, index) => ({
      option: index + 1,
      label: toSpokenSafe(option?.label || option?.id, OPTION_LABEL_CHARS),
    }));
    const name = voiceCardName(card);
    const base = {
      name,
      title: toSpokenSafe(card.title, 80),
      options,
      untrusted: true,
      note: VOICE_UNTRUSTED_NOTE,
    };
    if (!tier.ok && tier.tier === 'touch_only') {
      window.clear();
      return { ok: true, ...base, voice: 'touch_only', hint: 'This card can only be decided by a tap on the screen.' };
    }
    if (!tier.ok) {
      // Read-only until the owner turns full voice authority on in Settings.
      window.clear();
      return { ok: true, ...base, voice: 'touch_only', hint: 'This card needs a tap, or full voice authority turned on in Settings.' };
    }
    window.noteRead(card, { chatId: await bindingChatId(card) });
    driver?.ask('manage_card', String(card.id));
    audit('tool.manage_card_read', { kind: String(card.kind || ''), tier: tier.tier });
    return {
      ok: true,
      ...base,
      voice: tier.tier,
      hint: tier.tier === 'full_voice'
        ? `To decide, the user says the card name (${name}) and the option; then the voice passphrase when asked. Within 60 seconds.`
        : `To decide, the user says the card name (${name}) and the option within 60 seconds.`,
    };
  }

  async function cardConfirm(args, driver) {
    const open = window.current();
    if (!open) return refuse('not_read', 'Read the card first with card_read; nothing was decided.');
    // The driver must have spoken after the read-out: the model alone cannot confirm.
    if (driver && !driver.consume('manage_card', open.cardId)) {
      window.clear();
      return refuse('needs_driver', 'The user has to answer after the card was read. Read it again; nothing was decided.');
    }
    const cards = await deps.listCards();
    const card = cards.find((entry) => entry && entry.id === open.cardId && entry.status === 'pending');
    if (!card) { window.clear(); return refuse('stale', 'The card changed or was answered elsewhere. Nothing was decided.'); }
    const bound = window.check(card, { chatId: await bindingChatId(card) });
    if (bound.ok === false) { window.clear(); return refuse(bound.code, 'The card is no longer the one that was read. Nothing was decided.'); }
    if (!spokenNameMatchesCard(args?.text, card)) {
      window.clear();
      return refuse('name_mismatch', `The card name was not repeated (${voiceCardName(card)}). Nothing was decided; read the card again.`);
    }
    const number = optionNumber(args?.option);
    const option = number ? (Array.isArray(card.options) ? card.options : [])[number - 1] : null;
    if (!option?.id) return refuse('bad_option', 'Say the option number from the card.');
    const authority = await deps.getAuthority();
    const tier = classifyVoiceDecision(card, String(option.id), { fullVoiceAuthority: authority?.enabled === true });
    if (tier.ok === false) {
      window.clear();
      audit('tool.manage_card_refused', { kind: String(card.kind || ''), code: tier.code });
      return refuse(tier.code, 'This option can only be chosen by a tap on the screen. Nothing was decided.');
    }
    let passphraseVerified = false;
    if (tier.tier === 'full_voice') {
      if (!authority?.passphrase) { window.clear(); return refuse('passphrase_not_set', 'No voice passphrase is set. Nothing was decided.'); }
      let spoken = '';
      try { spoken = String(await deps.capturePassphrase() || ''); } catch { spoken = ''; }
      passphraseVerified = await verifyVoicePassphrase(spoken, authority.passphrase, { crypto: deps.crypto });
      spoken = '';
      if (!passphraseVerified) {
        window.clear();
        audit('tool.manage_card_refused', { kind: String(card.kind || ''), code: 'passphrase_wrong' });
        return refuse('passphrase_wrong', 'The voice passphrase did not match. Nothing was decided.');
      }
      // Capturing the passphrase takes time: the 60 s window and the binding must still hold.
      const again = window.check(card, { chatId: await bindingChatId(card) });
      if (again.ok === false) { window.clear(); return refuse(again.code, 'The confirmation window closed. Nothing was decided.'); }
    }
    window.clear();
    const result = await deps.submitDecision({
      card,
      optionId: String(option.id),
      voice: {
        cardId: open.cardId,
        revision: open.revision,
        workspaceFolder: open.workspaceFolder,
        chatId: open.chatId,
        readAt: open.readAt,
        readInSession: true,
        nameConfirmed: true,
        passphraseVerified,
      },
    });
    audit('tool.manage_card_confirm', { kind: String(card.kind || ''), tier: tier.tier, ok: result?.ok === true });
    if (!result?.ok) {
      return refuse(result?.stale ? 'stale' : String(result?.code || 'send_failed'), 'The decision was not accepted. Nothing changed.');
    }
    return { ok: true, decided: true, option: number, label: toSpokenSafe(option.label || option.id, OPTION_LABEL_CHARS) };
  }

  async function tree(args) {
    const items = await deps.listTodos();
    const match = matchTreeRoot(items, String(args?.text || ''));
    if (!match.root) {
      return match.candidates.length
        ? { ok: false, needsClarification: true, error: 'Several trees match. Ask which one.', candidates: match.candidates, untrusted: true }
        : refuse('not_found', 'No todo tree has that name. Say part of its title.');
    }
    return buildTreeSummary(items, match.root);
  }

  async function ask(args) {
    const text = String(args?.text || '').trim().slice(0, ASK_MAX_CHARS);
    if (!text) return refuse('text_required', 'Say the question for the operator.');
    const result = await deps.askOperator(text);
    if (!result?.ok) {
      const code = String(result?.error || 'operator_failed');
      return refuse(code, code === 'operator_disabled' ? 'The operator is turned off in Settings.' : 'The operator did not take the question.');
    }
    askedAt = now();
    audit('tool.manage_ask', { length: text.length });
    return { ok: true, forwarded: true, message: 'Sent to the operator. Ask for its reply in a moment.' };
  }

  async function reply() {
    if (!askedAt) return refuse('nothing_asked', 'Nothing was asked of the operator in this session.');
    const answer = extractOperatorReply(await deps.readOperatorThread(), askedAt);
    if (answer.pending) return { ok: true, pending: true, message: 'The operator has not answered yet.' };
    return answer;
  }

  return {
    /**
     * @param {any} args
     * @param {{ driverConfirm?: DriverConfirm }} [callOptions]
     */
    async manage(args, callOptions = {}) {
      const action = String(args?.action || '');
      if (!VOICE_MANAGE_ACTIONS.includes(action)) return refuse('bad_action', `Unknown manage action. Use one of: ${VOICE_MANAGE_ACTIONS.join(', ')}.`);
      // Any action other than the confirmation closes an open card window (card_read opens a new one).
      if (action !== 'card_confirm') window.clear();
      try {
        if (action === 'awaiting') return buildAwaitingDigest(await deps.listCards(), { workspaceLabel: deps.workspaceLabel });
        if (action === 'watcher') return buildWatcherSummary(await deps.getWatcherView());
        if (action === 'todos') return buildTodoSummary(await deps.listTodos());
        if (action === 'tree') return await tree(args);
        if (action === 'ask') return await ask(args);
        if (action === 'reply') return await reply();
        if (action === 'card_read') return await cardRead(args, callOptions.driverConfirm);
        return await cardConfirm(args, callOptions.driverConfirm);
      } catch (error) {
        if (action === 'card_confirm') window.clear();
        return refuse('failed', toSpokenSafe(error instanceof Error ? error.message : String(error), 120) || 'The action failed.');
      }
    },
    /** Another voice tool ran: the read-out -> confirmation window closes. */
    clearWindow() {
      window.clear();
    },
    /** Voice session started or ended: nothing read before counts. */
    resetSession() {
      window.reset();
      askedAt = 0;
    },
  };
}
