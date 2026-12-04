import { publishNotification } from './notification-store.ts';

export function serverOpsNotification(operation: any) {
  const pending = operation.state === 'pending';
  return {
    category: 'system',
    severity: ['failed', 'timeout'].includes(operation.state) || operation.result?.rebootRequired ? 'warning' : 'info',
    title: pending ? 'Server operation awaiting approval' : `Server operation: ${operation.state}`,
    body: `${operation.hostId}: ${operation.verb}${operation.arg ? ` ${operation.arg}` : ''}`,
    actionUrl: `/?serverOperation=${encodeURIComponent(operation.id)}`,
    fingerprint: `server-ops:${operation.id}:${operation.state}`,
  };
}
export async function publishServerOperation(operation: any, options: any = {}) {
  if (operation.state === 'pending' && operation.requestedBy === 'human') return null;
  return publishNotification(serverOpsNotification(operation), options);
}
