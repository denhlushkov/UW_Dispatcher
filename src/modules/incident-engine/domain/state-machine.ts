import type { HealthPolicy, Severity } from '../../catalog/index.js';
import type { CheckOutcome } from '../../probes/index.js';
import type { HealthState, Incident, MonitorHealth } from './health-state.js';

/** What has to happen to incidents as a consequence of one check. */
export type IncidentEffect =
  | { kind: 'opened'; severity: Severity }
  | { kind: 'escalated'; severity: 'down' }
  | { kind: 'resolved'; severity: Severity };

export interface Evaluation {
  health: MonitorHealth;
  effect: IncidentEffect | null;
}

/** UNKNOWN is only the state before the first check: no transition ever leads back to it. */
type EvaluatedState = Exclude<HealthState, 'UNKNOWN'>;

function nextState(
  current: HealthState,
  outcome: CheckOutcome,
  failures: number,
  successes: number,
  policy: Pick<HealthPolicy, 'failureThreshold' | 'recoveryThreshold'>,
): EvaluatedState {
  const failState: EvaluatedState = failures >= policy.failureThreshold ? 'DOWN' : 'DEGRADED';
  switch (current) {
    case 'UNKNOWN':
    case 'OK':
      if (outcome === 'up') return 'OK';
      return outcome === 'slow' ? 'DEGRADED' : failState;
    case 'DEGRADED':
      if (outcome === 'up') return successes >= policy.recoveryThreshold ? 'OK' : 'DEGRADED';
      return outcome === 'slow' ? 'DEGRADED' : failState;
    case 'DOWN':
      if (outcome === 'up') return successes >= policy.recoveryThreshold ? 'OK' : 'DOWN';
      return outcome === 'slow' ? 'DEGRADED' : 'DOWN';
  }
}

/**
 * Effects are derived from the new state *and the open incident*, not from the old state:
 * the incident is what notifications are about, so a stale or missing incident is repaired
 * instead of producing a second `opened`. Peak severity never goes down (DOWN -> DEGRADED is
 * silent, G3).
 */
function effectOf(
  state: EvaluatedState,
  incident: Pick<Incident, 'severity'> | null,
): IncidentEffect | null {
  switch (state) {
    case 'OK':
      return incident ? { kind: 'resolved', severity: incident.severity } : null;
    case 'DEGRADED':
      return incident ? null : { kind: 'opened', severity: 'degraded' };
    case 'DOWN':
      if (!incident) return { kind: 'opened', severity: 'down' };
      return incident.severity === 'degraded' ? { kind: 'escalated', severity: 'down' } : null;
  }
}

/**
 * The OK -> DEGRADED -> DOWN state machine (spec SC-03, FR-05, FR-06) as a pure function:
 * counters first (`up`: successes+1, failures=0; `slow`: both 0; `fail`: failures+1,
 * successes=0), then the transition table, then the incident effect.
 */
export function evaluate(
  health: MonitorHealth,
  incident: Pick<Incident, 'severity'> | null,
  outcome: CheckOutcome,
  policy: Pick<HealthPolicy, 'failureThreshold' | 'recoveryThreshold'>,
): Evaluation {
  const consecutiveFailures = outcome === 'fail' ? health.consecutiveFailures + 1 : 0;
  const consecutiveSuccesses = outcome === 'up' ? health.consecutiveSuccesses + 1 : 0;
  const state = nextState(health.state, outcome, consecutiveFailures, consecutiveSuccesses, policy);
  return {
    health: { state, consecutiveFailures, consecutiveSuccesses },
    effect: effectOf(state, incident),
  };
}
