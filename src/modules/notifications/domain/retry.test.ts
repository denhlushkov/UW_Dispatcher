import { describe, expect, it } from 'vitest';

import { DEFAULT_RETRY_POLICY } from './delivery.js';
import { backoffDelayMs, classifyHttpStatus, decideAfterAttempt } from './retry.js';

/** FR-08, spec SC-05 and §7: which responses are retried, how long to wait, when to give up. */
describe('classifyHttpStatus', () => {
  it.each([
    [199, 'fatal'],
    [200, 'success'],
    [204, 'success'],
    [299, 'success'],
    [300, 'fatal'],
    [301, 'fatal'],
    [400, 'fatal'],
    [401, 'fatal'],
    [404, 'fatal'],
    [407, 'fatal'],
    [408, 'retryable'],
    [409, 'fatal'],
    [428, 'fatal'],
    [429, 'retryable'],
    [430, 'fatal'],
    [499, 'fatal'],
    [500, 'retryable'],
    [503, 'retryable'],
    [599, 'retryable'],
  ] as const)('%i -> %s', (status, expected) => {
    expect(classifyHttpStatus(status)).toBe(expected);
  });
});

describe('backoffDelayMs (full jitter)', () => {
  const policy = { maxAttempts: 8, baseDelayMs: 1000, maxDelayMs: 10_000 };

  it('the ceiling doubles per attempt: base * 2^(attempt-1)', () => {
    // random just below 1 shows the ceiling (floor of 0.9999 x ceiling)
    expect([1, 2, 3, 4].map((attempt) => backoffDelayMs(attempt, policy, 0.9999))).toEqual([
      999, 1999, 3999, 7999,
    ]);
  });

  it('the ceiling is capped at maxDelayMs', () => {
    expect(backoffDelayMs(5, policy, 0.9999)).toBe(9999);
    expect(backoffDelayMs(30, policy, 0.9999)).toBe(9999);
  });

  it('jitter spans the whole range from 0', () => {
    expect(backoffDelayMs(3, policy, 0)).toBe(0);
    expect(backoffDelayMs(3, policy, 0.5)).toBe(2000);
  });

  it('defaults of spec SC-05 give about an hour of backoff ceilings', () => {
    const ceilings = Array.from({ length: DEFAULT_RETRY_POLICY.maxAttempts - 1 }, (_, i) =>
      Math.min(DEFAULT_RETRY_POLICY.maxDelayMs, DEFAULT_RETRY_POLICY.baseDelayMs * 2 ** i),
    );
    expect(DEFAULT_RETRY_POLICY).toEqual({
      maxAttempts: 14,
      baseDelayMs: 2000,
      maxDelayMs: 600_000,
    });
    // 2+4+…+512 s, then 600 s four times: 3422 s ~ 57 min (8 attempts gave only 254 s)
    expect(ceilings.reduce((a, b) => a + b, 0)).toBe(3_422_000);
  });
});

describe('decideAfterAttempt', () => {
  const policy = { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 60_000 };

  it('success is delivered regardless of the attempt number', () => {
    expect(decideAfterAttempt('success', 1, policy, 0.5)).toEqual({ status: 'delivered' });
    expect(decideAfterAttempt('success', 3, policy, 0.5)).toEqual({ status: 'delivered' });
  });

  it('fatal is dead at once', () => {
    expect(decideAfterAttempt('fatal', 1, policy, 0.5)).toEqual({ status: 'dead' });
  });

  it('retryable is rescheduled with the backoff of this attempt', () => {
    expect(decideAfterAttempt('retryable', 1, policy, 0.5)).toEqual({
      status: 'retry_scheduled',
      delayMs: 500,
    });
    expect(decideAfterAttempt('retryable', 2, policy, 0.5)).toEqual({
      status: 'retry_scheduled',
      delayMs: 1000,
    });
  });

  it('retryable on the last allowed attempt is dead (attempts >= maxAttempts)', () => {
    expect(decideAfterAttempt('retryable', 3, policy, 0.5)).toEqual({ status: 'dead' });
    expect(decideAfterAttempt('retryable', 4, policy, 0.5)).toEqual({ status: 'dead' });
  });
});
