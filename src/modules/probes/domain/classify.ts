import type { HealthPolicy, ProbeTarget } from '../../catalog/index.js';
import type { CheckOutcome, ProbeErrorCode } from './check-result.js';

/** What the network told us, before any business interpretation. */
export type ProbeObservation =
  | { kind: 'response'; status: number; latencyMs: number }
  | { kind: 'error'; errorCode: Exclude<ProbeErrorCode, 'UNEXPECTED_STATUS'>; latencyMs: number };

export interface Classification {
  outcome: CheckOutcome;
  errorCode: ProbeErrorCode | null;
}

/**
 * FR-04: expected status within `degradedLatencyMs` -> up; expected but slower -> slow;
 * network/TLS/timeout error or any other status -> fail.
 */
export function classify(
  observation: ProbeObservation,
  target: Pick<ProbeTarget, 'expectedStatus'>,
  policy: Pick<HealthPolicy, 'degradedLatencyMs'>,
): Classification {
  if (observation.kind === 'error') return { outcome: 'fail', errorCode: observation.errorCode };
  if (!target.expectedStatus.includes(observation.status)) {
    return { outcome: 'fail', errorCode: 'UNEXPECTED_STATUS' };
  }
  return observation.latencyMs <= policy.degradedLatencyMs
    ? { outcome: 'up', errorCode: null }
    : { outcome: 'slow', errorCode: null };
}
