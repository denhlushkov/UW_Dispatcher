import type {
  AlertChannel,
  ChannelConfig,
  ChannelId,
  Subscription,
} from './domain/alert-channel.js';
import type { Monitor, MonitorId, MonitorSettings, UserId } from './domain/monitor.js';
import type { User } from './domain/user.js';

/**
 * Storage ports of catalog. `*.repository.ts` implements them on PostgreSQL, `memory.ts` on
 * in-memory maps (prototype). Methods taking `ownerId` see only that user's rows: a foreign
 * row is reported exactly like a missing one (`null` / `false`).
 */
export interface UsersRepository {
  /** @throws ConflictError when the email is taken. */
  create(user: { email: string; apiKeyHash: string }): Promise<User>;
  findIdByApiKeyHash(apiKeyHash: string): Promise<UserId | null>;
  get(id: UserId): Promise<User | null>;
}

export type SubscriptionInput = Omit<Subscription, 'monitorId'>;

export interface MonitorsRepository {
  /** @throws ConflictError (duplicate name) | NotFoundError('channel') (foreign/missing channel). */
  create(
    ownerId: UserId,
    settings: MonitorSettings,
    subscriptions: readonly SubscriptionInput[],
  ): Promise<Monitor>;
  listByOwner(ownerId: UserId): Promise<Monitor[]>;
  getOwned(ownerId: UserId, id: MonitorId): Promise<Monitor | null>;
  /** Not deleted; any owner. For the probe runner. */
  findActive(id: MonitorId): Promise<Monitor | null>;
  /** Including deleted ones: notifications still render an incident of a deleted monitor. */
  getMany(ids: readonly MonitorId[]): Promise<Monitor[]>;
  /**
   * Compare-and-set on `version`. Returns null if not found.
   * @throws ConflictError on a stale version or a duplicate name.
   */
  update(
    ownerId: UserId,
    id: MonitorId,
    expectedVersion: number,
    settings: MonitorSettings,
  ): Promise<Monitor | null>;
  /** Returns null if not found; `changed: false` when it already had that state. */
  setPaused(
    ownerId: UserId,
    id: MonitorId,
    paused: boolean,
  ): Promise<{ monitor: Monitor; changed: boolean } | null>;
  softDelete(ownerId: UserId, id: MonitorId): Promise<Monitor | null>;
  /** Not paused, not deleted: the desired probe schedule. */
  listSchedulable(): Promise<Pick<Monitor, 'id' | 'intervalSeconds'>[]>;
  listSubscriptions(monitorId: MonitorId): Promise<Subscription[]>;
  /** @throws NotFoundError('channel') for a foreign/missing channel. */
  replaceSubscriptions(
    ownerId: UserId,
    monitorId: MonitorId,
    subscriptions: readonly SubscriptionInput[],
  ): Promise<Subscription[]>;
  /** One query for a whole batch of monitors (no N+1 in fan-out). */
  subscriptionsFor(monitorIds: readonly MonitorId[]): Promise<Subscription[]>;
}

export interface ChannelsRepository {
  /** @throws ConflictError when the name is taken. */
  create(ownerId: UserId, name: string, config: ChannelConfig): Promise<AlertChannel>;
  listByOwner(ownerId: UserId): Promise<AlertChannel[]>;
  /** Soft-deletes the channel and drops its subscriptions in one transaction. */
  softDelete(ownerId: UserId, id: ChannelId): Promise<boolean>;
  /** Not deleted; any owner. For notifications. */
  getMany(ids: readonly ChannelId[]): Promise<AlertChannel[]>;
  listIdsByOwner(ownerId: UserId): Promise<ChannelId[]>;
}

/** Published after a monitor's schedule-relevant state changed and was committed. */
export interface MonitorChanged {
  monitorId: MonitorId;
  intervalSeconds: number;
  status: 'active' | 'paused' | 'deleted';
}

/** Output port: the composition root plugs the probe scheduler and incident-engine in here. */
export type MonitorChangedHandler = (event: MonitorChanged) => Promise<void>;
