import { notificationFingerprintWithEpisode } from './notification-producers.ts';
import { publishNotification } from './notification-store.ts';

export const SERVER_AUDIT_NOTIFICATION_CATEGORY = 'system';

export async function publishServerAuditFindings(result: { opened?: any[]; reopened?: any[] }, options: { publish?: typeof publishNotification } = {}) {
  const publish = options.publish || publishNotification;
  let published = 0;
  for (const finding of [...(result?.opened || []), ...(result?.reopened || [])]) {
    if (!['critical', 'high'].includes(finding?.severity)) continue;
    const hostId = String(finding.hostId || '');
    const ruleId = String(finding.ruleId || '');
    const detail = String(finding.key || finding.id || '');
    const input = {
      category: SERVER_AUDIT_NOTIFICATION_CATEGORY,
      severity: finding.severity === 'critical' ? 'error' : 'important',
      title: String(finding.title || 'Server audit finding'),
      body: `${hostId}: ${finding.title || ruleId}`,
      actionUrl: '',
      fingerprint: notificationFingerprintWithEpisode(`server-audit:${hostId}:${ruleId}:${detail}`, finding.episodeId),
    };
    const created = await publish(input);
    if (created?.created) published += 1;
  }
  return { published };
}
