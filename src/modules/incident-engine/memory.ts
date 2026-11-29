import { randomUUID } from 'node:crypto';

import type { MonitorId, UserId } from '../catalog/index.js';
import { defer } from '../../shared/defer.js';
import {
  INITIAL_HEALTH,
  type Incident,
  type IncidentEvent,
  type IncidentEventId,
  type IncidentId,
  type IncidentStatus,
  type MonitorHealthRecord,
} from './domain/health-state.js';
import type { AppliedCheck, Decide, IncidentsRepository, PendingEvent } from './ports.js';

type EventRow = IncidentEvent & { dispatchedAt: Date | null };

/**
 * In-memory incident store. Each method body runs synchronously inside `defer`, which on a
 * single thread gives the same atomicity as the SQL transaction it stands in for.
 */
class MemoryIncidents implements IncidentsRepository {
  private readonly health = new Map<MonitorId, MonitorHealthRecord>();
  private readonly incidents = new Map<IncidentId, Incident>();
  private readonly events: EventRow[] = [];

  applyCheck(
    check: { monitorId: MonitorId; checkedAt: Date; cause: string | null; bpId: string | null },
    decide: Decide,
  ): Promise<AppliedCheck | null> {
    return defer(() => {
      const current = this.health.get(check.monitorId) ?? {
        ...INITIAL_HEALTH,
        monitorId: check.monitorId,
        lastCheckAt: null,
      };
      if (current.lastCheckAt !== null && check.checkedAt <= current.lastCheckAt) return null;
      let incident = this.openOf(check.monitorId);
      const { health, effect } = decide(current, incident ? structuredClone(incident) : null);
      const record: MonitorHealthRecord = {
        ...health,
        monitorId: check.monitorId,
        lastCheckAt: check.checkedAt,
      };
      this.health.set(check.monitorId, record);
      if (!effect)
        return {
          health: { ...record },
          incident: incident ? structuredClone(incident) : null,
          event: null,
        };

      if (effect.kind === 'opened') {
        incident = {
          id: randomUUID() as IncidentId,
          monitorId: check.monitorId,
          status: 'open',
          severity: effect.severity,
          cause: check.cause,
          openedAt: check.checkedAt,
          resolvedAt: null,
          acknowledgedAt: null,
          acknowledgedBy: null,
        };
        this.incidents.set(incident.id, incident);
      } else if (incident && effect.kind === 'escalated') {
        incident.severity = 'down';
      } else if (incident) {
        Object.assign(incident, { status: 'resolved', resolvedAt: check.checkedAt });
      }
      if (!incident) return { health: { ...record }, incident: null, event: null };
      const event = this.record(
        incident,
        effect.kind,
        effect.severity,
        check.checkedAt,
        check.bpId,
      );
      return { health: { ...record }, incident: structuredClone(incident), event };
    });
  }

  closeOpen(close: {
    monitorId: MonitorId;
    cause: string;
    at: Date;
    bpId: string | null;
  }): Promise<IncidentEvent | null> {
    return defer(() => {
      const incident = this.openOf(close.monitorId);
      const health = this.health.get(close.monitorId);
      if (health) Object.assign(health, INITIAL_HEALTH);
      if (!incident) return null;
      Object.assign(incident, { status: 'resolved', resolvedAt: close.at, cause: close.cause });
      return this.record(incident, 'resolved', incident.severity, close.at, close.bpId);
    });
  }

  healthOf(monitorIds: readonly MonitorId[]): Promise<MonitorHealthRecord[]> {
    return defer(() =>
      monitorIds.flatMap((id) => {
        const row = this.health.get(id);
        return row ? [{ ...row }] : [];
      }),
    );
  }

  openFor(monitorIds: readonly MonitorId[]): Promise<Incident[]> {
    return defer(() =>
      monitorIds.flatMap((id) => {
        const incident = this.openOf(id);
        return incident ? [structuredClone(incident)] : [];
      }),
    );
  }

  list(filter: {
    monitorIds: readonly MonitorId[];
    status?: IncidentStatus;
    limit: number;
  }): Promise<Incident[]> {
    return defer(() => {
      const wanted = new Set(filter.monitorIds);
      return [...this.incidents.values()]
        .filter(
          (i) =>
            wanted.has(i.monitorId) && (filter.status === undefined || i.status === filter.status),
        )
        .sort((a, b) => b.openedAt.getTime() - a.openedAt.getTime())
        .slice(0, filter.limit)
        .map((i) => structuredClone(i));
    });
  }

  get(id: IncidentId): Promise<Incident | null> {
    return defer(() => {
      const incident = this.incidents.get(id);
      return incident ? structuredClone(incident) : null;
    });
  }

  eventsOf(incidentIds: readonly IncidentId[]): Promise<IncidentEvent[]> {
    return defer(() => {
      const wanted = new Set(incidentIds);
      return this.events.filter((e) => wanted.has(e.incidentId)).map((e) => this.toEvent(e));
    });
  }

  acknowledge(id: IncidentId, by: UserId, at: Date): Promise<Incident | null> {
    return defer(() => {
      const incident = this.incidents.get(id);
      if (!incident) return null;
      if (incident.acknowledgedAt === null)
        Object.assign(incident, { acknowledgedAt: at, acknowledgedBy: by });
      return structuredClone(incident);
    });
  }

  countOpenedBetween(monitorId: MonitorId, from: Date, to: Date): Promise<number> {
    return defer(
      () =>
        [...this.incidents.values()].filter(
          (i) => i.monitorId === monitorId && i.openedAt >= from && i.openedAt < to,
        ).length,
    );
  }

  monitorsWithOpenIncidents(): Promise<MonitorId[]> {
    return defer(() =>
      [...this.incidents.values()].filter((i) => i.status === 'open').map((i) => i.monitorId),
    );
  }

  pendingEvents(limit: number): Promise<PendingEvent[]> {
    return defer(() =>
      this.events
        .filter((e) => e.dispatchedAt === null)
        .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
        .slice(0, limit)
        .map((e) => ({
          event: this.toEvent(e),
          acknowledged: (this.incidents.get(e.incidentId)?.acknowledgedAt ?? null) !== null,
        })),
    );
  }

  markDispatched(ids: readonly IncidentEventId[], at: Date): Promise<void> {
    return defer(() => {
      const wanted = new Set(ids);
      for (const e of this.events)
        if (wanted.has(e.id) && e.dispatchedAt === null) e.dispatchedAt = at;
    });
  }

  getEvents(ids: readonly IncidentEventId[]): Promise<IncidentEvent[]> {
    return defer(() => {
      const wanted = new Set(ids);
      return this.events.filter((e) => wanted.has(e.id)).map((e) => this.toEvent(e));
    });
  }

  private openOf(monitorId: MonitorId): Incident | null {
    for (const incident of this.incidents.values()) {
      if (incident.monitorId === monitorId && incident.status === 'open') return incident;
    }
    return null;
  }

  /** UNIQUE(incident_id, kind): a repeated event kind for the same incident is not recorded. */
  private record(
    incident: Incident,
    kind: IncidentEvent['kind'],
    severity: IncidentEvent['severity'],
    occurredAt: Date,
    bpId: string | null,
  ): IncidentEvent | null {
    if (this.events.some((e) => e.incidentId === incident.id && e.kind === kind)) return null;
    const row: EventRow = {
      id: randomUUID() as IncidentEventId,
      incidentId: incident.id,
      monitorId: incident.monitorId,
      kind,
      severity,
      occurredAt,
      bpId,
      dispatchedAt: null,
    };
    this.events.push(row);
    return this.toEvent(row);
  }

  private toEvent({ dispatchedAt: _dispatchedAt, ...event }: EventRow): IncidentEvent {
    return structuredClone(event);
  }
}

export function createMemoryIncidents(): IncidentsRepository {
  return new MemoryIncidents();
}
