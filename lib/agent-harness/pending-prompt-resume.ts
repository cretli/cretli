/**
 * Resume idle harness rooms after the update gate releases.
 */

const roomSources: Set<() => Iterable<object>> = new Set();

export function registerPendingPromptRoomSource(getRooms: () => Iterable<object>): void {
  if (typeof getRooms !== 'function') return;
  roomSources.add(getRooms);
}

/**
 * Best-effort: drain the next queued prompt on every registered room.
 */
export function resumePendingPromptQueues(): void {
  for (const getRooms of roomSources) {
    let rooms: Iterable<any> | undefined;
    try {
      rooms = getRooms();
    } catch {
      continue;
    }
    if (!rooms) continue;
    for (const room of rooms) {
      if (!room || typeof room !== 'object') continue;
      try {
        if (typeof room.drainQueue === 'function') {
          room.drainQueue();
        } else if (typeof room.drainNextPendingPrompt === 'function') {
          room.drainNextPendingPrompt();
        }
      } catch {
        // resume is best effort
      }
    }
  }
}

/**
 * Chats whose agent is blocked on a human: an open question (AskUserQuestion) or a tool
 * permission prompt. A restart ends those sessions and the human's later answer has nowhere
 * to go, so the restart gate counts them like running delegations.
 */
export function listRoomsAwaitingHuman(): Array<{ chatId: string, pending: number }> {
  const out: Array<{ chatId: string, pending: number }> = [];
  for (const getRooms of roomSources) {
    let rooms: Iterable<any> | undefined;
    try {
      rooms = getRooms();
    } catch {
      continue;
    }
    if (!rooms) continue;
    for (const room of rooms) {
      const pending = room?._pendingQuestions instanceof Map ? room._pendingQuestions.size : 0;
      if (pending > 0) out.push({ chatId: String(room.chatId || ''), pending });
    }
  }
  return out;
}

export function resetPendingPromptRoomSourcesForTest(target: Set<() => Iterable<object>> = roomSources): void {
  target.clear();
}
