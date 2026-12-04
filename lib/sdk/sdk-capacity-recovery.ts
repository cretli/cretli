export const SDK_CAPACITY_RECOVERY_MAX_RETRIES = 3;
export const SDK_CAPACITY_RETRY_BASE_DELAY_MS = 5000;

/** Only transient provider capacity errors qualify; quotas and auth need their own policy. */
export function isSdkCapacityError(message: unknown): boolean {
  const text = String(message || '').trim().toLowerCase();
  return /\bmodel\b.*\b(at capacity|overloaded|temporarily unavailable)\b/.test(text)
    || text.includes('model_capacity_exceeded');
}

export function computeCapacityRetryDelayMs(attempt: number): number {
  return SDK_CAPACITY_RETRY_BASE_DELAY_MS * Math.max(1, Number(attempt) || 1);
}

export function shouldRetrySdkCapacityRecovery(retryCount: number): boolean {
  return retryCount < SDK_CAPACITY_RECOVERY_MAX_RETRIES;
}
