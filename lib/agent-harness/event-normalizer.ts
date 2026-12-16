/**
 * Maps OpenRouter / agent-loop events to SDK-shaped chat events for rich view + history.
 */

/**
 * Pure token/chunk increment — append to the current assistant item.
 *
 */
export function buildAssistantDeltaEvent(delta: string): Record<string, unknown> {
  const text = typeof delta === 'string' ? delta : '';
  return {
    type: 'assistant',
    streamTextMode: 'delta',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  };
}

/**
 * Full text so far for one assistant item — replace/grow via snapshot merge.
 */
export function buildAssistantSnapshotEvent(fullText: string): Record<string, unknown> {
  const text = typeof fullText === 'string' ? fullText : '';
  return {
    type: 'assistant',
    streamTextMode: 'snapshot',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  };
}

export function buildAssistantFullEvent(fullText: string): Record<string, unknown> {
  return buildAssistantSnapshotEvent(fullText);
}

export interface ToolCallEventInput {
  callId: string;
  name: string;
  status: string;
  args?: Record<string, unknown>;
  result?: unknown;
  /** MCP Apps View of this call; only the public keys reach the event. */
  ui?: Record<string, unknown> | null;
}

/** Public `tool_call.ui` keys (docs/mcp-apps.md). Server-side fields such as the hash stay out. */
const TOOL_CALL_UI_KEYS = ['uri', 'mediaUrl', 'widgetId', 'csp', 'permissions', 'prefersBorder', 'visibility'] as const;

/** Copies the public `ui` keys; returns null without a `ui://` uri and a sidecar reference. */
export function buildToolCallUi(ui: unknown): Record<string, unknown> | null {
  if (!ui || typeof ui !== 'object' || Array.isArray(ui)) return null;
  const source = ui as Record<string, unknown>;
  if (typeof source.uri !== 'string' || !source.uri.startsWith('ui://')) return null;
  if (typeof source.mediaUrl !== 'string' || !source.mediaUrl) return null;
  const out: Record<string, unknown> = {};
  for (const key of TOOL_CALL_UI_KEYS) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

export function buildToolCallEvent(input: ToolCallEventInput): Record<string, unknown> {
  const event: Record<string, unknown> = {
    type: 'tool_call',
    name: input.name,
    status: input.status,
    call_id: input.callId,
  };
  if (input.args && typeof input.args === 'object') {
    event.args = input.args;
  }
  if (input.result !== undefined) {
    event.result = input.result;
  }
  // Without a View the event keeps exactly its previous shape (no `ui` key at all).
  const ui = buildToolCallUi(input.ui);
  if (ui) event.ui = ui;
  return event;
}

export function buildUserEvent(text: string): Record<string, unknown> {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
    },
  };
}
