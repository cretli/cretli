/**
 * Ordering metadata the SDK rich view needs from a transport frame. Split out
 * of chatTransport.js; pure, no transport state.
 *
 * @param {Record<string, unknown> | null | undefined} msg
 * @returns {{ historySeq: number, roomEventSeq: number, eventStreamId: string }}
 */
export function readSdkViewOrderMeta(msg) {
  const eventStreamId = typeof msg?.eventStreamId === 'string' ? msg.eventStreamId.trim() : '';
  return {
    historySeq: Number(msg?.historySeq) || 0,
    roomEventSeq: Number(msg?.roomEventSeq) || 0,
    eventStreamId,
  };
}
