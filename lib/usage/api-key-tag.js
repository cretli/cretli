import { createHash } from 'node:crypto';

// Only the opaque tag crosses the accounting boundary, even for injected recorders.
export function apiKeyTag(key) {
  const value = String(key || '').trim();
  return value ? createHash('sha256').update('cretli-usage-v1\0').update(value).digest('hex').slice(0, 12) : undefined;
}
