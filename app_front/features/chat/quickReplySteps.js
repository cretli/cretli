import { t } from '../../i18n/index.js';
import { resolveEffectiveAiQuickReplySettings } from '../../../lib/chat-quick-replies.js';
import { commandIntent, nextCommandCounts } from './quickReplyFeedback.js';

import { stages, stageOf } from '../../../lib/quick-reply-stages.js';

export const stepModes = { test: 'verify', regression: 'verify', diagnose: 'verify', next: 'question' };

// Use the current rendered turn only. Never fetch history or turn a prediction into an action.
export function localNextSteps(container, chat, ai, existing, fixed, learn, observe = null) {
  if (existing.some(item => item.mode === 'answer' || item.action)) return [];
  const nodes = container.querySelectorAll('.sdk-rich-user-body, .sdk-rich-assistant-md, .sdk-rich-plan-md');
  const last = nodes[nodes.length - 1];
  if (!last || last.matches('.sdk-rich-user-body')) return [];
  const stage = stageOf(last.dataset.rawMd || last.textContent || '', last.matches('.sdk-rich-plan-md'));
  if (!stage) return [];
  let previous;
  for (let i = nodes.length - 2; i >= 0; i--) {
    if (nodes[i].matches('.sdk-rich-user-body')) {
      previous = commandIntent(nodes[i].textContent);
      break;
    }
  }
  const scores = learn && previous ? nextCommandCounts(chat, previous) : {};
  const allowed = resolveEffectiveAiQuickReplySettings(ai, chat).modes;
  const key = value => String(value).trim().toLowerCase().replace(/[.!?]+$/, '');
  const seen = new Set([...fixed, ...existing.flatMap(item => [item.text, item.label])].map(key));
  const result = [];
  for (const id of [...stages[stage]].sort((a, b) => (scores[b] || 0) - (scores[a] || 0))) {
    const mode = stepModes[id] || 'next';
    if (Array.isArray(allowed) && !allowed.includes(mode)) continue;
    const text = t('quickReplies.steps.' + id);
    // Score the first allowed prediction even if the AI or a fixed button already covers it.
    if (observe) {
      observe({ id, text, ai: existing[0]?.text });
      observe = null;
    }
    if (seen.has(key(text))) continue;
    result.push({ text, label: text, mode, source: 'ai', model: '', basis: t('quickReplies.steps.local') });
  }
  return result;
}
