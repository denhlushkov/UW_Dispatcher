import {
  currentUserId,
  type Monitor,
  type MonitorChanged,
  type MonitorId,
} from '../catalog/index.js';
import type { CheckResult } from '../probes/index.js';
import type { Clock } from '../../platform/clock.js';
import { currentBpId } from '../../platform/context.js';
import type { Logger } from '../../platform/logger.js';
import { NotFoundError } from '../../shared/errors.js';
import type {
  Incident,
  IncidentEvent,
  IncidentEventId,
  IncidentId,
  IncidentStatus,
  MonitorHealthRecord,
} from './domain/health-state.js';
import { evaluate } from './domain/state-machine.js';
import type { IncidentsRepository, MonitorAccess, PendingEvent } from './ports.js';

export interface IncidentDetails {
  incident: Incident;
  events: IncidentEvent[];
}

/**
 * Incident lifecycle (FR-05, FR-06, SC-03, SC-06, SC-07) and the outbox read side for
 * notifications (SC-04). The decision is the pure `evaluate`; this service wires it into
 * the repository transaction and checks access.
 */
export class IncidentsService {
  constructor(
    private readonly store: IncidentsRepository,
    private readonly monitors: MonitorAccess,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  /** Plugged into probes as its CheckResultHandler. */
  async handleCheckResult(result: CheckResult, monitor: Monitor): Promise<void> {
    const cause = result.errorCode ?? (result.outcome === 'slow' ? 'SLOW' : null);
    const applied = await this.store.applyCheck(
      { monitorId: result.monitorId, checkedAt: result.checkedAt, cause, bpId: currentBpId() },
      (health, incident) => evaluate(health, incident, result.outcome, monitor.policy),
    );
    if (!applied) {
      this.logger.info(
        { monitorId: result.monitorId, checkedAt: result.checkedAt },
        'stale check result ignored',
      );
      return;
    }
    const { health, event } = applied;
    this.logger.debug({ monitorId: result.monitorId, state: health.state }, 'health evaluated');
    if (event) {
      this.logger.info(
        {
          monitorId: result.monitorId,
          incidentId: event.incidentId,
          kind: event.kind,
          severity: event.severity,
        },
        `incident ${event.kind}`,
      );
    }
  }

  /** Plugged into catalog's MonitorChanged port: pausing or deleting closes the incident. */
  async onMonitorChanged(change: MonitorChanged): Promise<void> {
    if (change.status === 'active') return;
    await this.close(change.monitorId, `monitor_${change.status}`);
  }

  /** Repairs a missed `onMonitorChanged`: open incidents of inactive monitors get closed. */
  async closeInactive(): Promise<number> {
    const monitorIds = await this.store.monitorsWithOpenIncidents();
    if (monitorIds.length === 0) return 0;
    const inactive = (await this.monitors.getMany(monitorIds)).filter(
      (m) => m.paused || m.deletedAt !== null,
    );
    for (const monitor of inactive) {
      await this.close(
        monitor.id,
        monitor.deletedAt === null ? 'monitor_paused' : 'monitor_deleted',
      );
    }
    return inactive.length;
  }

  // ---------- user-facing ----------

  async list(filter: {
    status?: IncidentStatus;
    monitorId?: MonitorId;
    limit: number;
  }): Promise<Incident[]> {
    const monitorIds =
      filter.monitorId === undefined
        ? (await this.monitors.list()).map((m) => m.id)
        : [(await this.monitors.requireOwned(filter.monitorId)).id];
    if (monitorIds.length === 0) return [];
    return this.store.list({
      monitorIds,
      limit: filter.limit,
      ...(filter.status === undefined ? {} : { status: filter.status }),
    });
  }

  async get(id: IncidentId): Promise<IncidentDetails> {
    const incident = await this.requireVisible(id);
    return { incident, events: await this.store.eventsOf([incident.id]) };
  }

  async acknowledge(id: IncidentId): Promise<Incident> {
    await this.requireVisible(id);
    const acknowledged = await this.store.acknowledge(id, currentUserId(), this.clock.now());
    if (!acknowledged) throw new NotFoundError('incident');
    this.logger.info({ incidentId: id }, 'incident acknowledged');
    return acknowledged;
  }

  // ---------- internal API (API read models, notifications) ----------

  healthOf(monitorIds: readonly MonitorId[]): Promise<MonitorHealthRecord[]> {
    return monitorIds.length === 0 ? Promise.resolve([]) : this.store.healthOf(monitorIds);
  }

  openFor(monitorIds: readonly MonitorId[]): Promise<Incident[]> {
    return monitorIds.length === 0 ? Promise.resolve([]) : this.store.openFor(monitorIds);
  }

  countOpenedBetween(monitorId: MonitorId, from: Date, to: Date): Promise<number> {
    return this.store.countOpenedBetween(monitorId, from, to);
  }

  pendingEvents(limit: number): Promise<PendingEvent[]> {
    return this.store.pendingEvents(limit);
  }

  markDispatched(ids: readonly IncidentEventId[]): Promise<void> {
    return ids.length === 0 ? Promise.resolve() : this.store.markDispatched(ids, this.clock.now());
  }

  getEvents(ids: readonly IncidentEventId[]): Promise<IncidentEvent[]> {
    return ids.length === 0 ? Promise.resolve([]) : this.store.getEvents(ids);
  }

  private async close(monitorId: MonitorId, cause: string): Promise<void> {
    const event = await this.store.closeOpen({
      monitorId,
      cause,
      at: this.clock.now(),
      bpId: currentBpId(),
    });
    if (event)
      this.logger.info(
        { monitorId, incidentId: event.incidentId, cause },
        'incident resolved by monitor change',
      );
  }

  /** A foreign incident is reported as missing, with the incident's own name (NFR-08). */
  private async requireVisible(id: IncidentId): Promise<Incident> {
    const incident = await this.store.get(id);
    if (!incident) throw new NotFoundError('incident');
    try {
      await this.monitors.requireOwned(incident.monitorId);
    } catch (error) {
      throw error instanceof NotFoundError ? new NotFoundError('incident') : error;
    }
    return incident;
  }
}
