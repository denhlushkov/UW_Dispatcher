import type { AttemptOutcome, RetryPolicy } from './delivery.js';

/** Result of one send, as every channel sender reports it (senders never throw). */
export interface SendOutcome {
  kind: AttemptOutcome;
  status: number | null;
  error: string | null;
}

/**
 * spec §7: 2xx delivered; 408, 429 and 5xx may succeed later; any other status will not
 * (wrong URL, revoked token, rejected payload), so retrying only delays the dead letter.
 */
export function classifyHttpStatus(status: number): AttemptOutcome {
  if (status >= 200 && status < 300) return 'success';
  if (status === 408 || status === 429 || status >= 500) return 'retryable';
  return 'fatal';
}

/**
 * Full jitter (spec SC-05): `random(0, min(maxDelay, base * 2^(attempt - 1)))`.
 * `random` is a number in [0, 1), injected so that the function stays pure.
 */
export function backoffDelayMs(attempt: number, policy: RetryPolicy, random: number): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  return Math.floor(random * ceiling);
}

export type DeliveryDecision =
  { status: 'delivered' } | { status: 'retry_scheduled'; delayMs: number } | { status: 'dead' };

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
