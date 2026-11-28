import { randomUUID } from 'node:crypto';

import type { Clock } from '../../platform/clock.js';
import { defer } from '../../shared/defer.js';
import { ConflictError, NotFoundError } from '../../shared/errors.js';
import type {
  AlertChannel,
  ChannelConfig,
  ChannelId,
  Subscription,
} from './domain/alert-channel.js';
import type { Monitor, MonitorId, MonitorSettings, UserId } from './domain/monitor.js';
import type { User } from './domain/user.js';
import type {
  ChannelsRepository,
  MonitorsRepository,
  SubscriptionInput,
  UsersRepository,
} from './ports.js';

type MonitorRow = Monitor;
type ChannelRow = AlertChannel & { deletedAt: Date | null };

function toMonitor(row: MonitorRow): Monitor {
  return structuredClone(row);
}

function toChannel({ deletedAt: _deletedAt, ...channel }: ChannelRow): AlertChannel {
  return structuredClone(channel);
}

/**
 * In-memory catalog storage for the prototype mode. It mirrors the DB constraints that carry
 * business invariants — unique names among live rows, subscriptions only to the owner's own
 * channels (composite FK) — so services behave identically on both storages.
 */
class MemoryCatalog {
  readonly users = new Map<UserId, User & { apiKeyHash: string }>();
  readonly monitors = new Map<MonitorId, MonitorRow>();
  readonly channels = new Map<ChannelId, ChannelRow>();
  /** Keyed by `${monitorId}:${channelId}`, the primary key of monitor_channels. */
  readonly subscriptions = new Map<string, Subscription>();

  constructor(readonly clock: Clock) {}

  liveMonitor(id: MonitorId, ownerId?: UserId): MonitorRow | null {
    const monitor = this.monitors.get(id);
    if (monitor?.deletedAt !== null) return null;
    return ownerId === undefined || monitor.ownerId === ownerId ? monitor : null;
  }

  assertMonitorNameFree(ownerId: UserId, name: string, exceptId?: MonitorId): void {
    for (const m of this.monitors.values()) {
      if (m.ownerId === ownerId && m.deletedAt === null && m.name === name && m.id !== exceptId) {
        throw new ConflictError('a monitor with this name already exists');
      }
    }
  }

  assertChannelsOwned(ownerId: UserId, subscriptions: readonly SubscriptionInput[]): void {
    for (const { channelId } of subscriptions) {
      const channel = this.channels.get(channelId);
      if (channel?.deletedAt !== null || channel.ownerId !== ownerId) {
        throw new NotFoundError('channel');
      }
    }
  }

  writeSubscriptions(monitorId: MonitorId, inputs: readonly SubscriptionInput[]): Subscription[] {
    for (const [key, subscription] of this.subscriptions) {
      if (subscription.monitorId === monitorId) this.subscriptions.delete(key);
    }
    const saved = inputs.map((input) => ({ ...input, monitorId }));
    for (const s of saved) this.subscriptions.set(`${monitorId}:${s.channelId}`, s);
    return saved.map((s) => ({ ...s }));
  }
}

class MemoryUsers implements UsersRepository {
  constructor(private readonly db: MemoryCatalog) {}

  create(user: { email: string; apiKeyHash: string }): Promise<User> {
    return defer(() => {
      for (const existing of this.db.users.values()) {
        // citext in PostgreSQL: emails are unique regardless of case.
        if (existing.email.toLowerCase() === user.email.toLowerCase()) {
          throw new ConflictError('email is already registered');
        }
      }
      const row = { ...user, id: randomUUID() as UserId, createdAt: this.db.clock.now() };
      this.db.users.set(row.id, row);
      return { id: row.id, email: row.email, createdAt: row.createdAt };
    });
  }

  findIdByApiKeyHash(apiKeyHash: string): Promise<UserId | null> {
    return defer(
      () => [...this.db.users.values()].find((u) => u.apiKeyHash === apiKeyHash)?.id ?? null,
    );
  }

  get(id: UserId): Promise<User | null> {
    return defer(() => {
      const user = this.db.users.get(id);
      return user ? { id: user.id, email: user.email, createdAt: user.createdAt } : null;
    });
  }
}

class MemoryMonitors implements MonitorsRepository {
  constructor(private readonly db: MemoryCatalog) {}

  create(
    ownerId: UserId,
    settings: MonitorSettings,
    subscriptions: readonly SubscriptionInput[],
  ): Promise<Monitor> {
    return defer(() => {
      this.db.assertMonitorNameFree(ownerId, settings.name);
      this.db.assertChannelsOwned(ownerId, subscriptions);
      const now = this.db.clock.now();
      const row: MonitorRow = {
        ...structuredClone(settings),
        id: randomUUID() as MonitorId,
        ownerId,
        paused: false,
        version: 1,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      this.db.monitors.set(row.id, row);
      this.db.writeSubscriptions(row.id, subscriptions);
      return toMonitor(row);
    });
  }

  listByOwner(ownerId: UserId): Promise<Monitor[]> {
    return defer(() =>
      [...this.db.monitors.values()]
        .filter((m) => m.ownerId === ownerId && m.deletedAt === null)
        .map(toMonitor),
    );
  }

  getOwned(ownerId: UserId, id: MonitorId): Promise<Monitor | null> {
    return defer(() => {
      const row = this.db.liveMonitor(id, ownerId);
      return row ? toMonitor(row) : null;
    });
  }

  findActive(id: MonitorId): Promise<Monitor | null> {
    return defer(() => {
      const row = this.db.liveMonitor(id);
      return row ? toMonitor(row) : null;
    });
  }

  getMany(ids: readonly MonitorId[]): Promise<Monitor[]> {
    return defer(() =>
      ids.flatMap((id) => {
        const row = this.db.monitors.get(id);
        return row ? [toMonitor(row)] : [];
      }),
    );
  }

  update(
    ownerId: UserId,
    id: MonitorId,
    expectedVersion: number,
    settings: MonitorSettings,
  ): Promise<Monitor | null> {
    return defer(() => {
      const row = this.db.liveMonitor(id, ownerId);
      if (!row) return null;
      if (row.version !== expectedVersion) {
        throw new ConflictError(
          `stale version ${expectedVersion}: current version is ${row.version}`,
        );
      }
      this.db.assertMonitorNameFree(ownerId, settings.name, id);
      Object.assign(row, structuredClone(settings), {
        version: row.version + 1,
        updatedAt: this.db.clock.now(),
      });
      return toMonitor(row);
    });
  }

  setPaused(
    ownerId: UserId,
    id: MonitorId,
    paused: boolean,
  ): Promise<{ monitor: Monitor; changed: boolean } | null> {
    return defer(() => {
      const row = this.db.liveMonitor(id, ownerId);
      if (!row) return null;
      const changed = row.paused !== paused;
      if (changed)
        Object.assign(row, { paused, version: row.version + 1, updatedAt: this.db.clock.now() });
      return { monitor: toMonitor(row), changed };
    });
  }

  softDelete(ownerId: UserId, id: MonitorId): Promise<Monitor | null> {
    return defer(() => {
      const row = this.db.liveMonitor(id, ownerId);
      if (!row) return null;
      row.deletedAt = this.db.clock.now();
      this.db.writeSubscriptions(id, []);
      return toMonitor(row);
    });
  }

  listSchedulable(): Promise<Pick<Monitor, 'id' | 'intervalSeconds'>[]> {
    return defer(() =>
      [...this.db.monitors.values()]
        .filter((m) => m.deletedAt === null && !m.paused)
        .map(({ id, intervalSeconds }) => ({ id, intervalSeconds })),
    );
  }

  listSubscriptions(monitorId: MonitorId): Promise<Subscription[]> {
    return this.subscriptionsFor([monitorId]);
  }

  replaceSubscriptions(
    ownerId: UserId,
    monitorId: MonitorId,
    subscriptions: readonly SubscriptionInput[],
  ): Promise<Subscription[]> {
    return defer(() => {
      if (!this.db.liveMonitor(monitorId, ownerId)) throw new NotFoundError('monitor');
      this.db.assertChannelsOwned(ownerId, subscriptions);
      return this.db.writeSubscriptions(monitorId, subscriptions);
    });
  }

  subscriptionsFor(monitorIds: readonly MonitorId[]): Promise<Subscription[]> {
    return defer(() => {
      const wanted = new Set(monitorIds);
      return [...this.db.subscriptions.values()]
        .filter((s) => wanted.has(s.monitorId))
        .map((s) => ({ ...s }));
    });
  }
}

class MemoryChannels implements ChannelsRepository {
  constructor(private readonly db: MemoryCatalog) {}

  create(ownerId: UserId, name: string, config: ChannelConfig): Promise<AlertChannel> {
    return defer(() => {
      for (const c of this.db.channels.values()) {
        if (c.ownerId === ownerId && c.deletedAt === null && c.name === name) {
          throw new ConflictError('a channel with this name already exists');
        }
      }
      const row: ChannelRow = {
        id: randomUUID() as ChannelId,
        ownerId,
        name,
        config: structuredClone(config),
        enabled: true,
        createdAt: this.db.clock.now(),
        deletedAt: null,
      };
      this.db.channels.set(row.id, row);
      return toChannel(row);
    });
  }

  listByOwner(ownerId: UserId): Promise<AlertChannel[]> {
    return defer(() =>
      [...this.db.channels.values()]
        .filter((c) => c.ownerId === ownerId && c.deletedAt === null)
        .map(toChannel),
    );
  }

  softDelete(ownerId: UserId, id: ChannelId): Promise<boolean> {
    return defer(() => {
      const row = this.db.channels.get(id);
      if (row?.deletedAt !== null || row.ownerId !== ownerId) return false;
      row.deletedAt = this.db.clock.now();
      for (const [key, s] of this.db.subscriptions) {
        if (s.channelId === id) this.db.subscriptions.delete(key);
      }
      return true;
    });
  }

  getMany(ids: readonly ChannelId[]): Promise<AlertChannel[]> {
    return defer(() =>
      ids.flatMap((id) => {
        const row = this.db.channels.get(id);
        return row?.deletedAt === null ? [toChannel(row)] : [];
      }),
    );
  }

  listIdsByOwner(ownerId: UserId): Promise<ChannelId[]> {
    return defer(() =>
      [...this.db.channels.values()].filter((c) => c.ownerId === ownerId).map((c) => c.id),
    );
  }
}

export interface CatalogRepositories {
  users: UsersRepository;
  monitors: MonitorsRepository;
  channels: ChannelsRepository;
}

export function createMemoryCatalog(clock: Clock): CatalogRepositories {
  const db = new MemoryCatalog(clock);
  return {
    users: new MemoryUsers(db),
    monitors: new MemoryMonitors(db),
    channels: new MemoryChannels(db),
  };
}
