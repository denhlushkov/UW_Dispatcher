import type { Brand } from '../../../shared/brand.js';
import type { MonitorId, Severity, UserId } from '../../catalog/index.js';

export type IncidentId = Brand<string, 'IncidentId'>;
export type IncidentEventId = Brand<string, 'IncidentEventId'>;

export const HEALTH_STATES = ['UNKNOWN', 'OK', 'DEGRADED', 'DOWN'] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

/** Per-monitor state machine memory, persisted next to the monitor. */
export interface MonitorHealth {
  state: HealthState;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
}

export interface MonitorHealthRecord extends MonitorHealth {
  monitorId: MonitorId;
  lastCheckAt: Date | null;
}

export const INITIAL_HEALTH: MonitorHealth = {
  state: 'UNKNOWN',
  consecutiveFailures: 0,
  consecutiveSuccesses: 0,
};

export const INCIDENT_STATUSES = ['open', 'resolved'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

/** A period when the monitor was not OK. `severity` is the peak over the whole incident. */
export interface Incident {
  id: IncidentId;
  monitorId: MonitorId;
  status: IncidentStatus;
  severity: Severity;
  /** Probe error code that opened it, `SLOW`, or `monitor_paused` / `monitor_deleted` on close. */
  cause: string | null;
  openedAt: Date;
  resolvedAt: Date | null;
  acknowledgedAt: Date | null;
  acknowledgedBy: UserId | null;
}

/**
 * Facts emitted on state transitions. They are the outbox that notifications consume:
 * - `opened`    — OK/UNKNOWN -> DEGRADED | DOWN;
 * - `escalated` — an open `degraded` incident reaches DOWN;
 * - `resolved`  — DEGRADED | DOWN -> OK, or the monitor was paused/deleted.
 */
export const INCIDENT_EVENT_KINDS = ['opened', 'escalated', 'resolved'] as const;
export type IncidentEventKind = (typeof INCIDENT_EVENT_KINDS)[number];

export interface IncidentEvent {
  id: IncidentEventId;
  incidentId: IncidentId;
  monitorId: MonitorId;
  kind: IncidentEventKind;
  severity: Severity;
  occurredAt: Date;
  /** bpId of the check (or request) that caused it: traces a delivery back across processes. */
  bpId: string | null;
}
