import { isPgError, type Database, type Queryable } from '../../platform/db/database.js';
import { ConflictError, NotFoundError } from '../../shared/errors.js';
import type {
  AlertChannel,
  ChannelConfig,
  ChannelId,
  Subscription,
} from './domain/alert-channel.js';
import type { HttpMethod, Monitor, MonitorId, MonitorSettings, UserId } from './domain/monitor.js';
import type { User } from './domain/user.js';
import type { CatalogRepositories } from './memory.js';
import type {
  ChannelsRepository,
  MonitorsRepository,
  SubscriptionInput,
  UsersRepository,
} from './ports.js';

interface MonitorRow {
  id: string;
  owner_id: string;
  name: string;
  url: string;
  method: HttpMethod;
  expected_status: number[];
  timeout_ms: number;
  interval_seconds: number;
  degraded_latency_ms: number;
  failure_threshold: number;
  recovery_threshold: number;
  paused: boolean;
  version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

interface ChannelRow {
  id: string;
  owner_id: string;
  name: string;
  config: ChannelConfig;
  enabled: boolean;
  created_at: Date;
}

interface SubscriptionRow {
  monitor_id: string;
  channel_id: string;
  min_severity: Subscription['minSeverity'];
}

function toMonitor(row: MonitorRow): Monitor {
  return {
    id: row.id as MonitorId,
    ownerId: row.owner_id as UserId,
    name: row.name,
    target: {
      url: row.url,
      method: row.method,
      expectedStatus: row.expected_status,
      timeoutMs: row.timeout_ms,
    },
    intervalSeconds: row.interval_seconds,
    policy: {
      degradedLatencyMs: row.degraded_latency_ms,
      failureThreshold: row.failure_threshold,
      recoveryThreshold: row.recovery_threshold,
    },
    paused: row.paused,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function toChannel(row: ChannelRow): AlertChannel {
  return {
    id: row.id as ChannelId,
    ownerId: row.owner_id as UserId,
    name: row.name,
    config: row.config,
    enabled: row.enabled,
    createdAt: row.created_at,
  };
}

function toSubscription(row: SubscriptionRow): Subscription {
  return {
    monitorId: row.monitor_id as MonitorId,
    channelId: row.channel_id as ChannelId,
    minSeverity: row.min_severity,
  };
}

/** Driver errors that carry business meaning become domain errors; the rest pass through. */
function translate(error: unknown): never {
  if (isPgError(error)) {
    if (error.code === '23505' && error.constraint_name === 'users_email_key') {
      throw new ConflictError('email is already registered');
    }
    if (error.code === '23505' && error.constraint_name === 'monitors_owner_name_uq') {
      throw new ConflictError('a monitor with this name already exists');
    }
    if (error.code === '23505' && error.constraint_name === 'alert_channels_owner_name_uq') {
      throw new ConflictError('a channel with this name already exists');
    }
    // The composite FK (channel_id, owner_id): a foreign channel is "not found" (NFR-08).
    if (
      error.code === '23503' &&
      error.constraint_name?.startsWith('monitor_channels_channel_id')
    ) {
      throw new NotFoundError('channel');
    }
  }
  throw error;
}

/**
 * Subscriptions are inserted from a join with live channels of the same owner: a deleted or
 * foreign channel yields fewer rows than requested, which is reported as a missing channel.
 * The composite FK guarantees the same at the database level.
 */
async function writeSubscriptions(
  tx: Queryable,
  ownerId: UserId,
  monitorId: MonitorId,
  inputs: readonly SubscriptionInput[],
): Promise<Subscription[]> {
  await tx.query(
    'subscriptions.clear',
    (sql) => sql`delete from monitor_channels where monitor_id = ${monitorId}`,
  );
  if (inputs.length === 0) return [];
  const channelIds = inputs.map((s) => s.channelId);
  const severities = inputs.map((s) => s.minSeverity);
  const rows = await tx.query(
    'subscriptions.insert',
    (sql) => sql<SubscriptionRow[]>`
      insert into monitor_channels (monitor_id, channel_id, owner_id, min_severity)
      select ${monitorId}, c.id, c.owner_id, t.min_severity
      from unnest(${channelIds}::uuid[], ${severities}::text[]) as t(channel_id, min_severity)
      join alert_channels c on c.id = t.channel_id and c.owner_id = ${ownerId} and c.deleted_at is null
      returning monitor_id, channel_id, min_severity`,
  );
  if (rows.length !== inputs.length) throw new NotFoundError('channel');
  return rows.map(toSubscription);
}

class PgUsers implements UsersRepository {
  constructor(private readonly db: Database) {}

  async create(user: { email: string; apiKeyHash: string }): Promise<User> {
    const [row] = await this.db
      .query(
        'users.insert',
        (sql) => sql<{ id: string; email: string; created_at: Date }[]>`
          insert into users (email, api_key_hash) values (${user.email}, ${user.apiKeyHash})
          returning id, email::text as email, created_at`,
      )
      .catch(translate);
    if (!row) throw new Error('insert returned no row');
    return { id: row.id as UserId, email: row.email, createdAt: row.created_at };
  }

  async findIdByApiKeyHash(apiKeyHash: string): Promise<UserId | null> {
    const [row] = await this.db.query(
      'users.by-key',
      (sql) => sql<{ id: string }[]>`select id from users where api_key_hash = ${apiKeyHash}`,
    );
    return row ? (row.id as UserId) : null;
  }

  async get(id: UserId): Promise<User | null> {
    const [row] = await this.db.query(
      'users.get',
      (sql) => sql<{ id: string; email: string; created_at: Date }[]>`
        select id, email::text as email, created_at from users where id = ${id}`,
    );
    return row ? { id: row.id as UserId, email: row.email, createdAt: row.created_at } : null;
  }
}

class PgMonitors implements MonitorsRepository {
  constructor(private readonly db: Database) {}

  create(
    ownerId: UserId,
    settings: MonitorSettings,
    subscriptions: readonly SubscriptionInput[],
  ): Promise<Monitor> {
    const { target, policy } = settings;
    return this.db
      .transaction('monitors.create', async (tx) => {
        const [row] = await tx.query(
          'insert',
          (sql) => sql<MonitorRow[]>`
            insert into monitors (owner_id, name, url, method, expected_status, timeout_ms,
              interval_seconds, degraded_latency_ms, failure_threshold, recovery_threshold)
            values (${ownerId}, ${settings.name}, ${target.url}, ${target.method},
              ${[...target.expectedStatus]}::int[], ${target.timeoutMs}, ${settings.intervalSeconds},
              ${policy.degradedLatencyMs}, ${policy.failureThreshold}, ${policy.recoveryThreshold})
            returning *`,
        );
        if (!row) throw new Error('insert returned no row');
        const monitor = toMonitor(row);
        await writeSubscriptions(tx, ownerId, monitor.id, subscriptions);
        return monitor;
      })
      .catch(translate);
  }

  async listByOwner(ownerId: UserId): Promise<Monitor[]> {
    const rows = await this.db.query(
      'monitors.list',
      (sql) => sql<MonitorRow[]>`
        select * from monitors where owner_id = ${ownerId} and deleted_at is null order by created_at`,
    );
    return rows.map(toMonitor);
  }

  async getOwned(ownerId: UserId, id: MonitorId): Promise<Monitor | null> {
    const [row] = await this.db.query(
      'monitors.get-owned',
      (sql) => sql<MonitorRow[]>`
        select * from monitors where id = ${id} and owner_id = ${ownerId} and deleted_at is null`,
    );
    return row ? toMonitor(row) : null;
  }

  async findActive(id: MonitorId): Promise<Monitor | null> {
    const [row] = await this.db.query(
      'monitors.find-active',
      (sql) => sql<MonitorRow[]>`select * from monitors where id = ${id} and deleted_at is null`,
    );
    return row ? toMonitor(row) : null;
  }

  async getMany(ids: readonly MonitorId[]): Promise<Monitor[]> {
    const rows = await this.db.query(
      'monitors.get-many',
      (sql) => sql<MonitorRow[]>`select * from monitors where id = any(${[...ids]}::uuid[])`,
    );
    return rows.map(toMonitor);
  }

  async update(
    ownerId: UserId,
    id: MonitorId,
    expectedVersion: number,
    settings: MonitorSettings,
  ): Promise<Monitor | null> {
    const { target, policy } = settings;
    const [row] = await this.db
      .query(
        'monitors.update',
        (sql) => sql<MonitorRow[]>`
          update monitors set
            name = ${settings.name}, url = ${target.url}, method = ${target.method},
            expected_status = ${[...target.expectedStatus]}::int[], timeout_ms = ${target.timeoutMs},
            interval_seconds = ${settings.intervalSeconds}, degraded_latency_ms = ${policy.degradedLatencyMs},
            failure_threshold = ${policy.failureThreshold}, recovery_threshold = ${policy.recoveryThreshold},
            version = version + 1, updated_at = now()
          where id = ${id} and owner_id = ${ownerId} and deleted_at is null and version = ${expectedVersion}
          returning *`,
      )
      .catch(translate);
    if (row) return toMonitor(row);
    // Compare-and-set failed: missing monitor, or somebody else updated it first.
    const current = await this.getOwned(ownerId, id);
    if (!current) return null;
    throw new ConflictError(
      `stale version ${expectedVersion}: current version is ${current.version}`,
    );
  }

  setPaused(
    ownerId: UserId,
    id: MonitorId,
    paused: boolean,
  ): Promise<{ monitor: Monitor; changed: boolean } | null> {
    return this.db.transaction('monitors.set-paused', async (tx) => {
      const [current] = await tx.query(
        'lock',
        (sql) => sql<MonitorRow[]>`
          select * from monitors where id = ${id} and owner_id = ${ownerId} and deleted_at is null for update`,
      );
      if (!current) return null;
      if (current.paused === paused) return { monitor: toMonitor(current), changed: false };
      const [row] = await tx.query(
        'update',
        (sql) => sql<MonitorRow[]>`
          update monitors set paused = ${paused}, version = version + 1, updated_at = now()
          where id = ${id} returning *`,
      );
      return row ? { monitor: toMonitor(row), changed: true } : null;
    });
  }

  softDelete(ownerId: UserId, id: MonitorId): Promise<Monitor | null> {
    return this.db.transaction('monitors.soft-delete', async (tx) => {
      const [row] = await tx.query(
        'mark',
        (sql) => sql<MonitorRow[]>`
          update monitors set deleted_at = now(), version = version + 1, updated_at = now()
          where id = ${id} and owner_id = ${ownerId} and deleted_at is null returning *`,
      );
      if (!row) return null;
      await tx.query(
        'unsubscribe',
        (sql) => sql`delete from monitor_channels where monitor_id = ${id}`,
      );
      return toMonitor(row);
    });
  }

  async listSchedulable(): Promise<Pick<Monitor, 'id' | 'intervalSeconds'>[]> {
    const rows = await this.db.query(
      'monitors.schedulable',
      (sql) => sql<{ id: string; interval_seconds: number }[]>`
        select id, interval_seconds from monitors where deleted_at is null and not paused`,
    );
    return rows.map((row) => ({ id: row.id as MonitorId, intervalSeconds: row.interval_seconds }));
  }

  listSubscriptions(monitorId: MonitorId): Promise<Subscription[]> {
    return this.subscriptionsFor([monitorId]);
  }

  replaceSubscriptions(
    ownerId: UserId,
    monitorId: MonitorId,
    subscriptions: readonly SubscriptionInput[],
  ): Promise<Subscription[]> {
    return this.db
      .transaction('monitors.replace-subscriptions', async (tx) => {
        const [owned] = await tx.query(
          'lock-monitor',
          (sql) => sql`
            select 1 from monitors where id = ${monitorId} and owner_id = ${ownerId} and deleted_at is null for update`,
        );
        if (!owned) throw new NotFoundError('monitor');
        return writeSubscriptions(tx, ownerId, monitorId, subscriptions);
      })
      .catch(translate);
  }

  async subscriptionsFor(monitorIds: readonly MonitorId[]): Promise<Subscription[]> {
    const rows = await this.db.query(
      'subscriptions.for-monitors',
      (sql) => sql<SubscriptionRow[]>`
        select monitor_id, channel_id, min_severity from monitor_channels
        where monitor_id = any(${[...monitorIds]}::uuid[])`,
    );
    return rows.map(toSubscription);
  }
}

class PgChannels implements ChannelsRepository {
  constructor(private readonly db: Database) {}

  async create(ownerId: UserId, name: string, config: ChannelConfig): Promise<AlertChannel> {
    const [row] = await this.db
      .query(
        'channels.insert',
        (sql) => sql<ChannelRow[]>`
          insert into alert_channels (owner_id, name, kind, config)
          values (${ownerId}, ${name}, ${config.kind}, ${sql.json(config)})
          returning id, owner_id, name, config, enabled, created_at`,
      )
      .catch(translate);
    if (!row) throw new Error('insert returned no row');
    return toChannel(row);
  }

  async listByOwner(ownerId: UserId): Promise<AlertChannel[]> {
    const rows = await this.db.query(
      'channels.list',
      (sql) => sql<ChannelRow[]>`
        select id, owner_id, name, config, enabled, created_at from alert_channels
        where owner_id = ${ownerId} and deleted_at is null order by created_at`,
    );
    return rows.map(toChannel);
  }

  softDelete(ownerId: UserId, id: ChannelId): Promise<boolean> {
    return this.db.transaction('channels.soft-delete', async (tx) => {
      const marked = await tx.query(
        'mark',
        (sql) => sql`
          update alert_channels set deleted_at = now()
          where id = ${id} and owner_id = ${ownerId} and deleted_at is null`,
      );
      if (marked.count === 0) return false;
      await tx.query(
        'unsubscribe',
        (sql) => sql`delete from monitor_channels where channel_id = ${id}`,
      );
      return true;
    });
  }

  async getMany(ids: readonly ChannelId[]): Promise<AlertChannel[]> {
    const rows = await this.db.query(
      'channels.get-many',
      (sql) => sql<ChannelRow[]>`
        select id, owner_id, name, config, enabled, created_at from alert_channels
        where id = any(${[...ids]}::uuid[]) and deleted_at is null`,
    );
    return rows.map(toChannel);
  }

  async listIdsByOwner(ownerId: UserId): Promise<ChannelId[]> {
    const rows = await this.db.query(
      'channels.owned-ids',
      (sql) => sql<{ id: string }[]>`select id from alert_channels where owner_id = ${ownerId}`,
    );
    return rows.map((row) => row.id as ChannelId);
  }
}

export function createPgCatalog(db: Database): CatalogRepositories {
  return { users: new PgUsers(db), monitors: new PgMonitors(db), channels: new PgChannels(db) };
}
