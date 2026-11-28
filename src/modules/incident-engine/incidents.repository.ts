import type { MonitorId, Severity, UserId } from '../catalog/index.js';
import type { Database, Queryable } from '../../platform/db/database.js';
import type {
  HealthState,
  Incident,
  IncidentEvent,
  IncidentEventId,
  IncidentEventKind,
  IncidentId,
  IncidentStatus,
  MonitorHealthRecord,
} from './domain/health-state.js';
import type { IncidentEffect } from './domain/state-machine.js';
import type { AppliedCheck, Decide, IncidentsRepository, PendingEvent } from './ports.js';

interface HealthRow {
  monitor_id: string;
  state: HealthState;
  consecutive_failures: number;
  consecutive_successes: number;
  last_check_at: Date | null;
}

interface IncidentRow {
  id: string;
  monitor_id: string;
  status: IncidentStatus;
  severity: Severity;
  cause: string | null;
  opened_at: Date;
  resolved_at: Date | null;
  acknowledged_at: Date | null;
  acknowledged_by: string | null;
}

interface EventRow {
  id: string;
  incident_id: string;
  monitor_id: string;
  kind: IncidentEventKind;
  severity: Severity;
  occurred_at: Date;
  bp_id: string | null;
}

function toHealth(row: HealthRow): MonitorHealthRecord {
  return {
    monitorId: row.monitor_id as MonitorId,
    state: row.state,
    consecutiveFailures: row.consecutive_failures,
    consecutiveSuccesses: row.consecutive_successes,
    lastCheckAt: row.last_check_at,
  };
}

function toIncident(row: IncidentRow): Incident {
  return {
    id: row.id as IncidentId,
    monitorId: row.monitor_id as MonitorId,
    status: row.status,
    severity: row.severity,
    cause: row.cause,
    openedAt: row.opened_at,
    resolvedAt: row.resolved_at,
    acknowledgedAt: row.acknowledged_at,
    acknowledgedBy: row.acknowledged_by as UserId | null,
  };
}

function toEvent(row: EventRow): IncidentEvent {
  return {
    id: row.id as IncidentEventId,
    incidentId: row.incident_id as IncidentId,
    monitorId: row.monitor_id as MonitorId,
    kind: row.kind,
    severity: row.severity,
    occurredAt: row.occurred_at,
    bpId: row.bp_id,
  };
}

/** UNIQUE(incident_id, kind) makes a re-processed check a no-op instead of a second event. */
async function recordEvent(
  tx: Queryable,
  incident: IncidentRow,
  kind: IncidentEventKind,
  severity: Severity,
  at: Date,
  bpId: string | null,
): Promise<IncidentEvent | null> {
  const [row] = await tx.query(
    'event.insert',
    (sql) => sql<EventRow[]>`
      insert into incident_events (incident_id, monitor_id, kind, severity, occurred_at, bp_id)
      values (${incident.id}, ${incident.monitor_id}, ${kind}, ${severity}, ${at}, ${bpId})
      on conflict (incident_id, kind) do nothing
      returning *`,
  );
  return row ? toEvent(row) : null;
}

/** Persists one effect decided by the state machine; no decisions are made here. */
async function applyEffect(
  tx: Queryable,
  effect: IncidentEffect,
  open: IncidentRow | undefined,
  check: { monitorId: MonitorId; checkedAt: Date; cause: string | null },
): Promise<IncidentRow | undefined> {
  switch (effect.kind) {
    case 'opened': {
      const [row] = await tx.query(
        'incident.open',
        (sql) => sql<IncidentRow[]>`
          insert into incidents (monitor_id, status, severity, cause, opened_at)
          values (${check.monitorId}, 'open', ${effect.severity}, ${check.cause}, ${check.checkedAt})
          returning *`,
      );
      return row;
    }
    case 'escalated': {
      if (!open) return undefined;
      const [row] = await tx.query(
        'incident.escalate',
        (sql) =>
          sql<
            IncidentRow[]
          >`update incidents set severity = 'down' where id = ${open.id} returning *`,
      );
      return row;
    }
    case 'resolved': {
      if (!open) return undefined;
      const [row] = await tx.query(
        'incident.resolve',
        (sql) => sql<IncidentRow[]>`
          update incidents set status = 'resolved', resolved_at = ${check.checkedAt}
          where id = ${open.id} returning *`,
      );
      return row;
    }
  }
}

class PgIncidents implements IncidentsRepository {
  constructor(private readonly db: Database) {}

  /**
   * SC-03 as one transaction. The health row is the serialisation point: `FOR UPDATE` makes
   * overlapping checks of one monitor take turns, and the `checked_at` guard drops results
   * that arrive out of order or twice (at-least-once jobs).
   */
  applyCheck(
    check: { monitorId: MonitorId; checkedAt: Date; cause: string | null; bpId: string | null },
    decide: Decide,
  ): Promise<AppliedCheck | null> {
    return this.db.transaction('incidents.apply-check', async (tx) => {
      await tx.query(
        'health.ensure',
        (sql) => sql`
          insert into monitor_health (monitor_id, state) values (${check.monitorId}, 'UNKNOWN')
          on conflict (monitor_id) do nothing`,
      );
      const [health] = await tx.query(
        'health.lock',
        (sql) =>
          sql<
            HealthRow[]
          >`select * from monitor_health where monitor_id = ${check.monitorId} for update`,
      );
      if (!health) throw new Error('monitor_health row vanished inside the transaction');
      if (health.last_check_at !== null && check.checkedAt <= health.last_check_at) return null;

      const [open] = await tx.query(
        'incident.open-of',
        (sql) => sql<IncidentRow[]>`
          select * from incidents where monitor_id = ${check.monitorId} and status = 'open'`,
      );
      const evaluation = decide(toHealth(health), open ? toIncident(open) : null);
      const [saved] = await tx.query(
        'health.save',
        (sql) => sql<HealthRow[]>`
          update monitor_health set
            state = ${evaluation.health.state},
            consecutive_failures = ${evaluation.health.consecutiveFailures},
            consecutive_successes = ${evaluation.health.consecutiveSuccesses},
            last_check_at = ${check.checkedAt},
            version = version + 1
          where monitor_id = ${check.monitorId}
          returning *`,
      );
      if (!saved) throw new Error('monitor_health update returned no row');
      if (!evaluation.effect) {
        return { health: toHealth(saved), incident: open ? toIncident(open) : null, event: null };
      }
      const incident = await applyEffect(tx, evaluation.effect, open, check);
      if (!incident) return { health: toHealth(saved), incident: null, event: null };
      const event = await recordEvent(
        tx,
        incident,
        evaluation.effect.kind,
        evaluation.effect.severity,
        check.checkedAt,
        check.bpId,
      );
      return { health: toHealth(saved), incident: toIncident(incident), event };
    });
  }

  closeOpen(close: {
    monitorId: MonitorId;
    cause: string;
    at: Date;
    bpId: string | null;
  }): Promise<IncidentEvent | null> {
    return this.db.transaction('incidents.close-open', async (tx) => {
      await tx.query(
        'health.reset',
        (sql) => sql`
          update monitor_health set state = 'UNKNOWN', consecutive_failures = 0,
            consecutive_successes = 0, version = version + 1
          where monitor_id = ${close.monitorId}`,
      );
      const [incident] = await tx.query(
        'incident.resolve',
        (sql) => sql<IncidentRow[]>`
          update incidents set status = 'resolved', resolved_at = ${close.at}, cause = ${close.cause}
          where monitor_id = ${close.monitorId} and status = 'open'
          returning *`,
      );
      if (!incident) return null;
      return recordEvent(tx, incident, 'resolved', incident.severity, close.at, close.bpId);
    });
  }

  async healthOf(monitorIds: readonly MonitorId[]): Promise<MonitorHealthRecord[]> {
    const rows = await this.db.query(
      'health.of',
      (sql) =>
        sql<
          HealthRow[]
        >`select * from monitor_health where monitor_id = any(${[...monitorIds]}::uuid[])`,
    );
    return rows.map(toHealth);
  }

  async openFor(monitorIds: readonly MonitorId[]): Promise<Incident[]> {
    const rows = await this.db.query(
      'incidents.open-for',
      (sql) => sql<IncidentRow[]>`
        select * from incidents where monitor_id = any(${[...monitorIds]}::uuid[]) and status = 'open'`,
    );
    return rows.map(toIncident);
  }

  async list(filter: {
    monitorIds: readonly MonitorId[];
    status?: IncidentStatus;
    limit: number;
  }): Promise<Incident[]> {
    const rows = await this.db.query(
      'incidents.list',
      (sql) => sql<IncidentRow[]>`
        select * from incidents
        where monitor_id = any(${[...filter.monitorIds]}::uuid[])
          ${filter.status === undefined ? sql`` : sql`and status = ${filter.status}`}
        order by opened_at desc
        limit ${filter.limit}`,
    );
    return rows.map(toIncident);
  }

  async get(id: IncidentId): Promise<Incident | null> {
    const [row] = await this.db.query(
      'incidents.get',
      (sql) => sql<IncidentRow[]>`select * from incidents where id = ${id}`,
    );
    return row ? toIncident(row) : null;
  }

  async eventsOf(incidentIds: readonly IncidentId[]): Promise<IncidentEvent[]> {
    const rows = await this.db.query(
      'events.of-incidents',
      (sql) => sql<EventRow[]>`
        select * from incident_events where incident_id = any(${[...incidentIds]}::uuid[])
        order by occurred_at`,
    );
    return rows.map(toEvent);
  }

  async acknowledge(id: IncidentId, by: UserId, at: Date): Promise<Incident | null> {
    const [row] = await this.db.query(
      'incidents.acknowledge',
      (sql) => sql<IncidentRow[]>`
        update incidents set acknowledged_at = coalesce(acknowledged_at, ${at}),
          acknowledged_by = coalesce(acknowledged_by, ${by})
        where id = ${id}
        returning *`,
    );
    return row ? toIncident(row) : null;
  }

  async countOpenedBetween(monitorId: MonitorId, from: Date, to: Date): Promise<number> {
    const [row] = await this.db.query(
      'incidents.count-opened',
      (sql) => sql<{ n: number }[]>`
        select count(*)::int as n from incidents
        where monitor_id = ${monitorId} and opened_at >= ${from} and opened_at < ${to}`,
    );
    return row?.n ?? 0;
  }

  async monitorsWithOpenIncidents(): Promise<MonitorId[]> {
    const rows = await this.db.query(
      'incidents.open-monitors',
      (sql) =>
        sql<{ monitor_id: string }[]>`select monitor_id from incidents where status = 'open'`,
    );
    return rows.map((row) => row.monitor_id as MonitorId);
  }

  async pendingEvents(limit: number): Promise<PendingEvent[]> {
    const rows = await this.db.query(
      'outbox.pending',
      (sql) => sql<(EventRow & { acknowledged: boolean })[]>`
        select e.*, (i.acknowledged_at is not null) as acknowledged
        from incident_events e join incidents i on i.id = e.incident_id
        where e.dispatched_at is null
        order by e.occurred_at
        limit ${limit}`,
    );
    return rows.map((row) => ({ event: toEvent(row), acknowledged: row.acknowledged }));
  }

  async markDispatched(ids: readonly IncidentEventId[], at: Date): Promise<void> {
    await this.db.query(
      'outbox.mark-dispatched',
      (sql) => sql`
        update incident_events set dispatched_at = ${at}
        where id = any(${[...ids]}::uuid[]) and dispatched_at is null`,
    );
  }

  async getEvents(ids: readonly IncidentEventId[]): Promise<IncidentEvent[]> {
    const rows = await this.db.query(
      'events.get-many',
      (sql) => sql<EventRow[]>`select * from incident_events where id = any(${[...ids]}::uuid[])`,
    );
    return rows.map(toEvent);
  }
}

export function createPgIncidents(db: Database): IncidentsRepository {
  return new PgIncidents(db);
}
