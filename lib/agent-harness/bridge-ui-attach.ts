/**
 * Attaching the MCP Apps View of a bridge tool call to a normalized `tool_call` event.
 * Dependency-free on purpose: the event normalizers import it, and they must stay loadable without
 * the settings / widget stores (the resolver with those dependencies is `bridge-ui-resolver.ts`).
 */

/** Returns the `ui` of a completed tool event, or null. */
export type BridgeUiResolver = (event: { callId: string; name: string; args?: unknown }) => Record<string, unknown> | null;

/** Adds `ui` to a completed `tool_call` event when the resolver claims a View for it. */
export function attachBridgeUi(event: Record<string, unknown>, resolveUi?: BridgeUiResolver | null): Record<string, unknown> {
  if (!resolveUi || event.type !== 'tool_call' || event.status !== 'completed' || event.ui !== undefined) return event;
  const ui = resolveUi({
    callId: typeof event.call_id === 'string' ? event.call_id : '',
    name: typeof event.name === 'string' ? event.name : '',
    args: event.args,
  });
  return ui ? { ...event, ui } : event;
}
