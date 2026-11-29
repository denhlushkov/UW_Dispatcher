import { describe, expect, it } from 'vitest';

import type { CheckOutcome } from '../../probes/index.js';
import {
  HEALTH_STATES,
  INITIAL_HEALTH,
  type HealthState,
  type MonitorHealth,
} from './health-state.js';
import { evaluate, type IncidentEffect } from './state-machine.js';

/**
 * The state machine is the module covered completely (Lab 3): every cell of the transition
 * table in spec §5 SC-03, both sides of every threshold, every counter rule and every
 * (new state x open incident) effect. The expectations are written from the spec, not from
 * the implementation.
 */
const F = 3; // failureThreshold
const R = 2; // recoveryThreshold
const policy = { failureThreshold: F, recoveryThreshold: R };

function health(
  state: HealthState,
  consecutiveFailures = 0,
  consecutiveSuccesses = 0,
): MonitorHealth {
  return { state, consecutiveFailures, consecutiveSuccesses };
}

describe('counters (spec SC-03 "Лічильники")', () => {
  const start = health('DEGRADED', 2, 1);

  it('up: successes + 1, failures reset', () => {
    expect(evaluate(start, null, 'up', policy).health).toMatchObject({
      consecutiveFailures: 0,
      consecutiveSuccesses: 2,
    });
  });

  it('slow: both counters reset', () => {
    expect(evaluate(start, null, 'slow', policy).health).toMatchObject({
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
    });
  });

  it('fail: failures + 1, successes reset', () => {
    expect(evaluate(start, null, 'fail', policy).health).toMatchObject({
      consecutiveFailures: 3,
      consecutiveSuccesses: 0,
    });
  });

  it('does not mutate its input', () => {
    const input = health('OK', 1, 1);
    evaluate(input, null, 'fail', policy);
    expect(input).toEqual(health('OK', 1, 1));
  });
});

describe('transition table (spec SC-03), thresholds F=3, R=2', () => {
  // [current state, failures before, successes before, outcome, expected state]
  const table: [HealthState, number, number, CheckOutcome, HealthState][] = [
    // UNKNOWN and OK behave identically
    ...(['UNKNOWN', 'OK'] as const).flatMap(
      (s): [HealthState, number, number, CheckOutcome, HealthState][] => [
        [s, 0, 0, 'up', 'OK'],
        [s, 0, 5, 'up', 'OK'],
        [s, 0, 0, 'slow', 'DEGRADED'],
        [s, 0, 0, 'fail', 'DEGRADED'], // failures 1 < F
        [s, F - 2, 0, 'fail', 'DEGRADED'], // failures F-1 < F
        [s, F - 1, 0, 'fail', 'DOWN'], // failures F >= F
        [s, F + 4, 0, 'fail', 'DOWN'],
      ],
    ),
    // DEGRADED
    ['DEGRADED', 0, 0, 'up', 'DEGRADED'], // successes 1 < R
    ['DEGRADED', 0, R - 1, 'up', 'OK'], // successes R >= R
    ['DEGRADED', 0, R + 3, 'up', 'OK'],
    ['DEGRADED', 2, 1, 'slow', 'DEGRADED'],
    ['DEGRADED', F - 2, 0, 'fail', 'DEGRADED'],
    ['DEGRADED', F - 1, 0, 'fail', 'DOWN'],
    // DOWN
    ['DOWN', F, 0, 'up', 'DOWN'], // successes 1 < R
    ['DOWN', 0, R - 1, 'up', 'OK'],
    ['DOWN', F, 0, 'slow', 'DEGRADED'], // no event, see effects
    ['DOWN', F, 0, 'fail', 'DOWN'],
    ['DOWN', 0, 1, 'fail', 'DOWN'], // failures reset by a success, still DOWN
  ];

  it.each(table)(
    '%s (failures %i, successes %i) + %s -> %s',
    (state, failures, successes, outcome, expected) => {
      expect(evaluate(health(state, failures, successes), null, outcome, policy).health.state).toBe(
        expected,
      );
    },
  );

  it('the table covers every state x outcome', () => {
    const covered = new Set(table.map(([state, , , outcome]) => `${state}:${outcome}`));
    for (const state of HEALTH_STATES) {
      for (const outcome of ['up', 'slow', 'fail'] as const)
        expect(covered).toContain(`${state}:${outcome}`);
    }
  });

  it('with failureThreshold 1 the first failure is DOWN', () => {
    expect(
      evaluate(INITIAL_HEALTH, null, 'fail', { failureThreshold: 1, recoveryThreshold: 1 }).health
        .state,
    ).toBe('DOWN');
  });

  it('with recoveryThreshold 1 the first success after DOWN is OK', () => {
    expect(
      evaluate(health('DOWN', 4, 0), { severity: 'down' }, 'up', {
        failureThreshold: 3,
        recoveryThreshold: 1,
      }).health.state,
    ).toBe('OK');
  });
});

describe('incident effects (spec SC-03 "Події")', () => {
  const effect = (
    from: MonitorHealth,
    incident: { severity: 'degraded' | 'down' } | null,
    outcome: CheckOutcome,
  ): IncidentEffect | null => evaluate(from, incident, outcome, policy).effect;

  it('UNKNOWN/OK -> DEGRADED without an incident opens a degraded incident', () => {
    expect(effect(INITIAL_HEALTH, null, 'slow')).toEqual({ kind: 'opened', severity: 'degraded' });
    expect(effect(health('OK'), null, 'fail')).toEqual({ kind: 'opened', severity: 'degraded' });
  });

  it('straight to DOWN without an incident opens a down incident', () => {
    expect(effect(health('OK', F - 1), null, 'fail')).toEqual({ kind: 'opened', severity: 'down' });
  });

  it('reaching DOWN with an open degraded incident escalates it', () => {
    expect(effect(health('DEGRADED', F - 1), { severity: 'degraded' }, 'fail')).toEqual({
      kind: 'escalated',
      severity: 'down',
    });
  });

  it('staying DOWN with a down incident emits nothing (no repeated escalation)', () => {
    expect(effect(health('DOWN', F), { severity: 'down' }, 'fail')).toBeNull();
  });

  it('DOWN -> DEGRADED keeps the peak severity and is silent (G3)', () => {
    const result = evaluate(health('DOWN', F), { severity: 'down' }, 'slow', policy);
    expect(result.health.state).toBe('DEGRADED');
    expect(result.effect).toBeNull();
  });

  it('staying DEGRADED with an open incident emits nothing', () => {
    expect(effect(health('DEGRADED', 1), { severity: 'degraded' }, 'fail')).toBeNull();
    expect(effect(health('DEGRADED', 0, 0), { severity: 'degraded' }, 'up')).toBeNull();
  });

  it('returning to OK resolves the incident with its peak severity', () => {
    expect(effect(health('DEGRADED', 0, R - 1), { severity: 'degraded' }, 'up')).toEqual({
      kind: 'resolved',
      severity: 'degraded',
    });
    expect(effect(health('DOWN', 0, R - 1), { severity: 'down' }, 'up')).toEqual({
      kind: 'resolved',
      severity: 'down',
    });
  });

  it('OK without an incident stays quiet', () => {
    expect(effect(health('OK', 0, 7), null, 'up')).toBeNull();
    expect(effect(INITIAL_HEALTH, null, 'up')).toBeNull();
  });

  it('repairs inconsistent memory: DOWN health but no incident opens one; OK with a stray incident resolves it', () => {
    expect(effect(health('DOWN', F), null, 'fail')).toEqual({ kind: 'opened', severity: 'down' });
    expect(effect(health('DEGRADED', 1), null, 'fail')).toEqual({
      kind: 'opened',
      severity: 'degraded',
    });
    expect(effect(health('OK'), { severity: 'degraded' }, 'up')).toEqual({
      kind: 'resolved',
      severity: 'degraded',
    });
  });
});

describe('scenarios', () => {
  function run(outcomes: CheckOutcome[]): { states: HealthState[]; events: string[] } {
    let current: MonitorHealth = INITIAL_HEALTH;
    let incident: { severity: 'degraded' | 'down' } | null = null;
    const states: HealthState[] = [];
    const events: string[] = [];
    for (const outcome of outcomes) {
      const { health: next, effect } = evaluate(current, incident, outcome, policy);
      current = next;
      states.push(next.state);
      if (effect) {
        events.push(`${effect.kind}:${effect.severity}`);
        incident = effect.kind === 'resolved' ? null : { severity: effect.severity };
      }
    }
    return { states, events };
  }

  it('outage: degraded -> escalated -> resolved, one event each', () => {
    expect(run(['up', 'fail', 'fail', 'fail', 'fail', 'up', 'up'])).toEqual({
      states: ['OK', 'DEGRADED', 'DEGRADED', 'DOWN', 'DOWN', 'DOWN', 'OK'],
      events: ['opened:degraded', 'escalated:down', 'resolved:down'],
    });
  });

  it('flapping below the thresholds opens one incident and does not spam (G3)', () => {
    expect(run(['up', 'fail', 'up', 'fail', 'up', 'fail', 'up', 'up']).events).toEqual([
      'opened:degraded',
      'resolved:degraded',
    ]);
  });

  it('a single slow response opens a degraded incident that recovery closes', () => {
    expect(run(['slow', 'up', 'up'])).toEqual({
      states: ['DEGRADED', 'DEGRADED', 'OK'],
      events: ['opened:degraded', 'resolved:degraded'],
    });
  });
});
