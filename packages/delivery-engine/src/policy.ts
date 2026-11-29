/**
 * Retry policy of the delivery engine: pure functions, no I/O (moved here from the app's
 * notifications domain in lab 5 together with the engine that uses them).
 */

export type AttemptOutcome = 'success' | 'retryable' | 'fatal';

/** Result of one send, as every transport reports it (transports never throw). */
export interface SendOutcome {
  kind: AttemptOutcome;
  status: number | null;
  error: string | null;
}

/** Exponential backoff with full jitter, capped; exhausted attempts => `dead`. */
export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

/** 2 s base, 10 min cap, 14 attempts: the backoff ceilings add up to ~57 min (spec SC-05). */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 14,
  baseDelayMs: 2_000,
  maxDelayMs: 600_000,
};

export type DeliveryDecision =
  { status: 'delivered' } | { status: 'retry_scheduled'; delayMs: number } | { status: 'dead' };

/**
 * 2xx delivered; 408, 429 and 5xx may succeed later; any other status will not (wrong URL,
 * revoked token, rejected payload), so retrying only delays the dead letter.
 */
export function classifyHttpStatus(status: number): AttemptOutcome {
  if (status >= 200 && status < 300) return 'success';
  if (status === 408 || status === 429 || status >= 500) return 'retryable';
  return 'fatal';
}

/** Full jitter: `random(0, min(maxDelay, base * 2^(attempt - 1)))`; `random` in [0, 1). */
export function backoffDelayMs(attempt: number, policy: RetryPolicy, random: number): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  return Math.floor(random * ceiling);
}

/** What happens to a delivery after its `attempts`-th attempt ended with `outcome`. */
export function decideAfterAttempt(
  outcome: AttemptOutcome,
  attempts: number,
  policy: RetryPolicy,
  random: number,
): DeliveryDecision {
  if (outcome === 'success') return { status: 'delivered' };
  if (outcome === 'fatal' || attempts >= policy.maxAttempts) return { status: 'dead' };
  return { status: 'retry_scheduled', delayMs: backoffDelayMs(attempts, policy, random) };
}
