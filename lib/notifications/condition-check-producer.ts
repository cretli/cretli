/** Notification-center entries for settled `condition_check` rows. */
import { publishNotification } from './notification-store.ts';
import { broadcastPush } from '../push.js';

/** Settled states that produce a notification (`armed` and `cancelled` never do). */
export const CONDITION_CHECK_NOTIFIED_STATES: readonly string[] = Object.freeze(['resumed', 'blocked', 'expired']);

/** Settled `condition_check` row as read by this producer. */
export interface ConditionCheckRecord {
  id: string;
  state: string;
  title?: string;
  subjectId?: string;
  action?: { type?: string; todoId?: string; chatId?: string; brief?: string } | null;
  reason?: string;
  predicate?: { id?: string } | null;
  startedChatId?: string;
}

type PublishFn = (input: Record<string, unknown>) => Promise<{ created?: boolean } | undefined | null>;
type PushFn = (payload: Record<string, unknown>) => Promise<unknown>;

/**
 * One fingerprint per check and state: a replayed scheduler event or a second
 * tick over the same row cannot publish twice.
 *
 */
export function fingerprintConditionCheck(record: { id: string; state: string }): string {
  return `condition-check:${record.id}:${record.state}`;
}

function describe(record: ConditionCheckRecord): { severity: string; title: string; body: string } {
  const title = String(record.title || 'Scheduled check');
  if (record.state === 'resumed') {
    return {
      severity: 'info',
      title: record.action?.type === 'resume_chat' ? 'Scheduled wake-up: woke the chat' : 'Scheduled check met: started a chat',
      body: record.action?.type === 'resume_chat' ? title : `${title} (todo ${record.action?.todoId || record.subjectId || ''}).`,
    };
  }
  if (record.state === 'expired') {
    return { severity: 'info', title: 'Scheduled check expired without firing', body: record.predicate?.id
      ? `${title}: the condition was not met in time.`
      : `${title}: the chat was busy or its model was unavailable until the deadline.` };
  }
  return { severity: 'warning', title: 'Scheduled check blocked', body: `${title}: ${record.reason || 'unknown'}.` };
}

function actionUrlFor(record: ConditionCheckRecord): string {
  const chatId = record.startedChatId || record.action?.chatId;
  return chatId
    ? `/?panel=chat&chat=${encodeURIComponent(chatId)}`
    : '/?panel=settings&tab=wakeups';
}

/**
 * Publishes one `system` notification for a settled check. Never throws.
 *
 */
export async function publishConditionCheckNotification(
  input: { record?: ConditionCheckRecord } | null | undefined,
  options: { publish?: PublishFn; push?: PushFn } = {},
): Promise<{ published: boolean; reason?: string }> {
  const record = input?.record;
  if (!record || !CONDITION_CHECK_NOTIFIED_STATES.includes(record.state)) return { published: false, reason: 'not_notified_state' };
  if (record.state === 'resumed' && record.action?.type === 'notify') return { published: false, reason: 'notify_action' };
  const publish = options.publish || publishNotification;
  const push = options.push || broadcastPush;
  const { severity, title, body } = describe(record);
  const fingerprint = fingerprintConditionCheck(record);
  const actionUrl = actionUrlFor(record);
  let result: Awaited<ReturnType<PublishFn>>;
  try {
    result = await publish({ category: 'system', severity, title, body, actionUrl, fingerprint });
  } catch (error) {
    console.warn('[notifications] condition-check publish failed:', (error as Error | undefined)?.message || error);
    return { published: false, reason: 'publish_failed' };
  }
  if (!result?.created) return { published: false, reason: 'duplicate' };
  try {
    await push({ title, body, tag: fingerprint, data: { type: 'condition-check', eventId: fingerprint, url: actionUrl } });
  } catch (error) {
    console.warn('[notifications] condition-check push failed:', (error as Error | undefined)?.message || error);
  }
  return { published: true };
}

/** Durable notify action. Publication errors propagate so the scheduler refunds. */
export async function publishConditionCheckNotify(
  record: ConditionCheckRecord,
  options: { publish?: PublishFn; push?: PushFn } = {},
): Promise<void> {
  const fingerprint = `condition-check:${record.id}:notify`;
  const title = String(record.title || 'Scheduled wake-up');
  const body = String(record.action?.brief || '');
  const actionUrl = '/?panel=settings&tab=wakeups';
  const result = await (options.publish || publishNotification)({ category: 'system', severity: 'info', title, body, actionUrl, fingerprint });
  if (result?.created !== true) return;
  try {
    await (options.push || broadcastPush)({ title, body, tag: fingerprint, data: { type: 'condition-check', eventId: fingerprint, url: actionUrl } });
  } catch {
    // Push delivery is best effort; the notification is already durable.
  }
}
