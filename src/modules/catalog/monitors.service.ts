import type { Logger } from '../../platform/logger.js';
import { NotFoundError, ValidationError, type FieldIssue } from '../../shared/errors.js';
import { currentUserId } from './actor.js';
import type { Subscription } from './domain/alert-channel.js';
import {
  monitorSettingsIssues,
  type HttpMethod,
  type Monitor,
  type MonitorId,
  type MonitorSettings,
} from './domain/monitor.js';
import type { MonitorChangedHandler, MonitorsRepository, SubscriptionInput } from './ports.js';

export interface CreateMonitorInput extends MonitorSettings {
  subscriptions: readonly SubscriptionInput[];
}

/** Flat partial update as it comes from the API; merged over the current settings. */
export interface MonitorPatch {
  name?: string;
  url?: string;
  method?: HttpMethod;
  expectedStatus?: readonly number[];
  timeoutMs?: number;
  intervalSeconds?: number;
  degradedLatencyMs?: number;
  failureThreshold?: number;
  recoveryThreshold?: number;
}

function assertValid(
  settings: MonitorSettings,
  subscriptions: readonly SubscriptionInput[] = [],
): void {
  const issues: FieldIssue[] = monitorSettingsIssues(settings);
  const channelIds = subscriptions.map((subscription) => subscription.channelId);
  if (new Set(channelIds).size !== channelIds.length) {
    issues.push({ path: 'channels', message: 'each channel may be listed once' });
  }
  if (issues.length > 0) throw new ValidationError('invalid monitor settings', issues);
}

function applyPatch(current: MonitorSettings, patch: MonitorPatch): MonitorSettings {
  return {
    name: patch.name ?? current.name,
    intervalSeconds: patch.intervalSeconds ?? current.intervalSeconds,
    target: {
      url: patch.url ?? current.target.url,
      method: patch.method ?? current.target.method,
      expectedStatus: patch.expectedStatus ?? current.target.expectedStatus,
      timeoutMs: patch.timeoutMs ?? current.target.timeoutMs,
    },
    policy: {
      degradedLatencyMs: patch.degradedLatencyMs ?? current.policy.degradedLatencyMs,
      failureThreshold: patch.failureThreshold ?? current.policy.failureThreshold,
      recoveryThreshold: patch.recoveryThreshold ?? current.policy.recoveryThreshold,
    },
  };
}

/**
 * Monitor configuration (FR-02, SC-02, SC-06). Every user-facing method acts on behalf of
 * the current actor and sees only their monitors; methods marked "internal" serve other
 * modules and the scheduler and are not reachable from HTTP routes.
 */
export class MonitorsService {
  constructor(
    private readonly monitors: MonitorsRepository,
    private readonly onChanged: MonitorChangedHandler,
    private readonly logger: Logger,
  ) {}

  async create(input: CreateMonitorInput): Promise<Monitor> {
    const { subscriptions, ...settings } = input;
    assertValid(settings, subscriptions);
    const monitor = await this.monitors.create(currentUserId(), settings, subscriptions);
    this.logger.info({ monitorId: monitor.id }, 'monitor created');
    await this.publish(monitor, 'active');
    return monitor;
  }

  list(): Promise<Monitor[]> {
    return this.monitors.listByOwner(currentUserId());
  }

  /** Access check for this and other modules: a foreign monitor is "not found" (NFR-08). */
  async requireOwned(id: MonitorId): Promise<Monitor> {
    const monitor = await this.monitors.getOwned(currentUserId(), id);
    if (!monitor) throw new NotFoundError('monitor');
    return monitor;
  }

  async update(id: MonitorId, expectedVersion: number, patch: MonitorPatch): Promise<Monitor> {
    const current = await this.requireOwned(id);
    const settings = applyPatch(current, patch);
    assertValid(settings);
    const updated = await this.monitors.update(currentUserId(), id, expectedVersion, settings);
    if (!updated) throw new NotFoundError('monitor');
    this.logger.info({ monitorId: id, version: updated.version }, 'monitor updated');
    await this.publish(updated, updated.paused ? 'paused' : 'active');
    return updated;
  }

  pause(id: MonitorId): Promise<Monitor> {
    return this.setPaused(id, true);
  }

  resume(id: MonitorId): Promise<Monitor> {
    return this.setPaused(id, false);
  }

  async remove(id: MonitorId): Promise<void> {
    const deleted = await this.monitors.softDelete(currentUserId(), id);
    if (!deleted) throw new NotFoundError('monitor');
    this.logger.info({ monitorId: id }, 'monitor deleted');
    await this.publish(deleted, 'deleted');
  }

  async subscriptions(id: MonitorId): Promise<Subscription[]> {
    await this.requireOwned(id);
    return this.monitors.listSubscriptions(id);
  }

  async replaceSubscriptions(
    id: MonitorId,
    subscriptions: readonly SubscriptionInput[],
  ): Promise<Subscription[]> {
    const monitor = await this.requireOwned(id);
    assertValid(monitor, subscriptions);
    const saved = await this.monitors.replaceSubscriptions(currentUserId(), id, subscriptions);
    this.logger.info({ monitorId: id, subscriptions: saved.length }, 'subscriptions replaced');
    return saved;
  }

  // ---------- internal API (other modules, scheduler) ----------

  findActive(id: MonitorId): Promise<Monitor | null> {
    return this.monitors.findActive(id);
  }

  getMany(ids: readonly MonitorId[]): Promise<Monitor[]> {
    return ids.length === 0 ? Promise.resolve([]) : this.monitors.getMany(ids);
  }

  listSchedulable(): Promise<Pick<Monitor, 'id' | 'intervalSeconds'>[]> {
    return this.monitors.listSchedulable();
  }

  subscriptionsFor(monitorIds: readonly MonitorId[]): Promise<Subscription[]> {
    return monitorIds.length === 0
      ? Promise.resolve([])
      : this.monitors.subscriptionsFor(monitorIds);
  }

  private async setPaused(id: MonitorId, paused: boolean): Promise<Monitor> {
    const result = await this.monitors.setPaused(currentUserId(), id, paused);
    if (!result) throw new NotFoundError('monitor');
    if (result.changed) {
      this.logger.info({ monitorId: id, paused }, paused ? 'monitor paused' : 'monitor resumed');
      await this.publish(result.monitor, paused ? 'paused' : 'active');
    }
    return result.monitor;
  }

  /**
   * Best effort by design (SC-02): the change is already committed, and a failed
   * propagation (e.g. Redis down) is repaired by `reconcile-schedules`. So it is logged,
   * not thrown — the API response must not depend on Redis.
   */
  private async publish(monitor: Monitor, status: 'active' | 'paused' | 'deleted'): Promise<void> {
    try {
      await this.onChanged({
        monitorId: monitor.id,
        intervalSeconds: monitor.intervalSeconds,
        status,
      });
    } catch (error) {
      this.logger.warn(
        { err: error, monitorId: monitor.id },
        'monitor change not propagated; reconcile will repair it',
      );
    }
  }
}
