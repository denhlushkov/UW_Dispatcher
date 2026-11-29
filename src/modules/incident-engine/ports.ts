import type { Monitor, MonitorId, UserId } from '../catalog/index.js';
import type {
  Incident,
  IncidentEvent,
  IncidentEventId,
  IncidentId,
  IncidentStatus,
  MonitorHealth,
  MonitorHealthRecord,
} from './domain/health-state.js';
import type { Evaluation } from './domain/state-machine.js';

/** The pure decision applied inside the repository's transaction (see `applyCheck`). */
export type Decide = (health: MonitorHealth, openIncident: Incident | null) => Evaluation;

export interface AppliedCheck {
  health: MonitorHealthRecord;
  incident: Incident | null;
  event: IncidentEvent | null;
}

export interface PendingEvent {
  event: IncidentEvent;
  /** Acknowledged incidents get no deliveries for `escalated` (SC-04). */
  acknowledged: boolean;
}

export interface IncidentsRepository {
  /**
   * SC-03 in ONE transaction: lazily create and lock the monitor's health row, read its open
   * incident, call `decide` (pure), persist health + incident change + outbox event.
   * Returns null — and changes nothing — when the result is stale (`checkedAt <= lastCheckAt`).
   */
  applyCheck(
    check: { monitorId: MonitorId; checkedAt: Date; cause: string | null; bpId: string | null },
    decide: Decide,
  ): Promise<AppliedCheck | null>;
  /** Resolves the open incident (if any) and resets health to UNKNOWN, in one transaction. */
  closeOpen(close: {
    monitorId: MonitorId;
    cause: string;
    at: Date;
    bpId: string | null;
  }): Promise<IncidentEvent | null>;
  healthOf(monitorIds: readonly MonitorId[]): Promise<MonitorHealthRecord[]>;
  openFor(monitorIds: readonly MonitorId[]): Promise<Incident[]>;
  /** Newest first. */
  list(filter: {
    monitorIds: readonly MonitorId[];
    status?: IncidentStatus;
    limit: number;
  }): Promise<Incident[]>;
  get(id: IncidentId): Promise<Incident | null>;
  eventsOf(incidentIds: readonly IncidentId[]): Promise<IncidentEvent[]>;
  /** Idempotent: a second acknowledge keeps the first timestamp and user. */
  acknowledge(id: IncidentId, by: UserId, at: Date): Promise<Incident | null>;
  countOpenedBetween(monitorId: MonitorId, from: Date, to: Date): Promise<number>;
  monitorsWithOpenIncidents(): Promise<MonitorId[]>;
  /** Outbox: undispatched events, oldest first. */
  pendingEvents(limit: number): Promise<PendingEvent[]>;
  markDispatched(ids: readonly IncidentEventId[], at: Date): Promise<void>;
  getEvents(ids: readonly IncidentEventId[]): Promise<IncidentEvent[]>;
}

/** What incident-engine needs from catalog (structurally satisfied by MonitorsService). */
export interface MonitorAccess {
  requireOwned(id: MonitorId): Promise<Monitor>;
  list(): Promise<Monitor[]>;
  getMany(ids: readonly MonitorId[]): Promise<Monitor[]>;
}
