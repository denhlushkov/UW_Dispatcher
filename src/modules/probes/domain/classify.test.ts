import { describe, expect, it } from 'vitest';

import { classify } from './classify.js';

/** FR-04: up / slow / fail from status, latency and error type. */
describe('classify', () => {
  const target = { expectedStatus: [200, 204] };
  const policy = { degradedLatencyMs: 500 };

  it('expected status within the latency budget is up', () => {
    expect(classify({ kind: 'response', status: 200, latencyMs: 10 }, target, policy)).toEqual({
      outcome: 'up',
      errorCode: null,
    });
  });

  it('exactly at the budget is still up (<=)', () => {
    expect(
      classify({ kind: 'response', status: 204, latencyMs: 500 }, target, policy).outcome,
    ).toBe('up');
  });

  it('expected status but slower than the budget is slow', () => {
    expect(classify({ kind: 'response', status: 200, latencyMs: 501 }, target, policy)).toEqual({
      outcome: 'slow',
      errorCode: null,
    });
  });

  it('a status outside expectedStatus is fail, however fast', () => {
    expect(classify({ kind: 'response', status: 500, latencyMs: 1 }, target, policy)).toEqual({
      outcome: 'fail',
      errorCode: 'UNEXPECTED_STATUS',
    });
    expect(
      classify({ kind: 'response', status: 201, latencyMs: 1 }, target, policy).errorCode,
    ).toBe('UNEXPECTED_STATUS');
  });

  it.each(['TIMEOUT', 'DNS', 'CONNECTION', 'TLS'] as const)(
    'network error %s is fail with that code',
    (errorCode) => {
      expect(classify({ kind: 'error', errorCode, latencyMs: 5000 }, target, policy)).toEqual({
        outcome: 'fail',
        errorCode,
      });
    },
  );
});
