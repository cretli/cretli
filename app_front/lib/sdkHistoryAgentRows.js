/** Convert Cursor Agent.messages.list rows into stored SDK history records. */
import { cloneSerializableSdkEvent } from '../../lib/persist/chat-history-validate.js';

/**
 * Builds sdk records from Agent.messages.list rows.
 *
 * @param {Array<Record<string, unknown>>} rows
 * @returns {Array<{ kind: 'sdk', event: Record<string, unknown> }>}
 */
export function sdkHistoryRecordsFromAgentMessageRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  /** @type {Array<{ kind: 'sdk', event: Record<string, unknown> }>} */
  const out = [];
  /**
   * @param {unknown} text
   * @returns {Record<string, unknown> | null}
   */
  const userEventFromText = (text) => {
    if (typeof text !== 'string' || !text.trim()) return null;
    return {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text }],
      },
    };
  };
  /**
   * @param {unknown} text
   * @returns {Record<string, unknown> | null}
   */
  const assistantEventFromText = (text) => {
    if (typeof text !== 'string' || !text.trim()) return null;
    return {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text }],
      },
    };
  };
  /**
   * @param {string} rawKey
   * @returns {string}
   */
  const normalizeToolName = (rawKey) => {
    const k = String(rawKey || '').trim();
    if (!k) return 'tool';
    const base = k.endsWith('ToolCall') ? k.slice(0, -8) : k;
    return base.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  };
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    /** @type {any} */
    const message = row.message;
    /** @type {any} */
    const turn =
      message &&
      typeof message === 'object' &&
      message.agentConversationTurn &&
      typeof message.agentConversationTurn === 'object'
        ? message.agentConversationTurn
        : null;
    if (turn) {
      const userEv = userEventFromText(turn.userMessage?.text);
      if (userEv) out.push({ kind: 'sdk', event: userEv });
      const steps = Array.isArray(turn.steps) ? turn.steps : [];
      for (const step of steps) {
        if (!step || typeof step !== 'object') continue;
        const assistantEv = assistantEventFromText(step.assistantMessage?.text);
        if (assistantEv) out.push({ kind: 'sdk', event: assistantEv });
        if (step.thinkingMessage?.text) {
          out.push({
            kind: 'sdk',
            event: { type: 'thinking', text: String(step.thinkingMessage.text) },
          });
        }
        if (step.statusMessage?.text) {
          out.push({
            kind: 'sdk',
            event: { type: 'status', status: String(step.statusMessage.text) },
          });
        }
        const tc = step.toolCall;
        if (tc && typeof tc === 'object' && !Array.isArray(tc)) {
          const keys = Object.keys(tc);
          for (const key of keys) {
            const payload = tc[key];
            if (!payload || typeof payload !== 'object') continue;
            const result = payload.result;
            const status = result && typeof result === 'object' && result.error ? 'error' : 'completed';
            out.push({
              kind: 'sdk',
              event: {
                type: 'tool_call',
                name: normalizeToolName(key),
                status,
                args: payload.args && typeof payload.args === 'object' ? payload.args : {},
                result: result && typeof result === 'object' ? result : undefined,
                call_id: typeof payload.toolCallId === 'string' ? payload.toolCallId : undefined,
              },
            });
          }
        }
      }
      continue;
    }
    const ev = cloneSerializableSdkEvent(row);
    if (!ev) continue;
    const tt = typeof ev.type === 'string' ? ev.type.toLowerCase() : '';
    if (
      tt !== 'system' &&
      tt !== 'user' &&
      tt !== 'assistant' &&
      tt !== 'thinking' &&
      tt !== 'tool_call' &&
      tt !== 'status' &&
      tt !== 'task' &&
      tt !== 'request'
    ) {
      continue;
    }
    out.push({ kind: 'sdk', event: ev });
  }
  return out;
}
