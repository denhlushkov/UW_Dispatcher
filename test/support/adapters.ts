import {
  createMemoryCatalog,
  createPgCatalog,
  type AlertChannel,
  type CatalogRepositories,
  type ChannelId,
  type Monitor,
  type MonitorSettings,
  type User,
  type UserId,
} from '../../src/modules/catalog/index.js';
import {
  createMemoryIncidents,
  createPgIncidents,
  type IncidentsRepository,
} from '../../src/modules/incident-engine/index.js';
import {
  createMemoryDeliveries,
  createPgDeliveries,
  type DeliveriesRepository,
} from '../../src/modules/notifications/index.js';
import {
  createMemoryTimeSeries,
  createPgTimeSeries,
  type ChecksRepository,
  type TimeSeriesMaintenance,
} from '../../src/modules/probes/index.js';
import { systemClock } from '../../src/platform/clock.js';
import { Database } from '../../src/platform/db/database.js';
import { PgIdempotencyStore } from '../../src/platform/idempotency/idempotency.repository.js';
import { MemoryIdempotencyStore } from '../../src/platform/idempotency/memory-store.js';
import type { IdempotencyStore } from '../../src/platform/idempotency/store.js';
import { createLogger } from '../../src/platform/logger.js';

/** Both implementations of every storage port, behind one shape: the contract tests run on each. */
export interface Adapters {
  name: 'memory' | 'postgres';
  catalog: CatalogRepositories;
  incidents: IncidentsRepository;
  deliveries: DeliveriesRepository;
  timeSeries: { checks: ChecksRepository; maintenance: TimeSeriesMaintenance };
  idempotency: IdempotencyStore;
  db: Database | null;
  close(): Promise<void>;
}

export function memoryAdapters(): Adapters {
  return {
    name: 'memory',
    catalog: createMemoryCatalog(systemClock),
    incidents: createMemoryIncidents(),
    deliveries: createMemoryDeliveries(),
    timeSeries: createMemoryTimeSeries(),
    idempotency: new MemoryIdempotencyStore(),
    db: null,
    close: () => Promise.resolve(),
  };
}

const TABLES = [
  'delivery_attempts',
  'deliveries',
  'incident_events',
  'incidents',
  'monitor_health',
  'check_rollups_hourly',
  'check_results',
  'monitor_channels',
  'alert_channels',
  'idempotency_keys',
  'monitors',
  'users',
];

/** Fresh PostgreSQL adapters on an emptied test database (a new database per run, see global setup). */
export async function postgresAdapters(url: string): Promise<Adapters> {
  const db = await Database.connect(
    url,
    5,
    createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' }),
  );
  await db.query(
    'test.truncate',
    (sql) => sql`truncate table ${sql(TABLES)} restart identity cascade`,
  );
  return {
    name: 'postgres',
    catalog: createPgCatalog(db),
    incidents: createPgIncidents(db),
    deliveries: createPgDeliveries(db),
    timeSeries: createPgTimeSeries(db),
    idempotency: new PgIdempotencyStore(db),
    db,
    close: () => db.close(),
  };
}

// ---------- fixtures ----------

let sequence = 0;

export function settings(overrides: Partial<MonitorSettings> = {}): MonitorSettings {
  sequence += 1;
  return {
    name: `monitor ${String(sequence)}`,
    intervalSeconds: 60,
    target: {
      url: 'https://example.com/health',
      method: 'GET',
      expectedStatus: [200],
      timeoutMs: 5000,
    },
    policy: { degradedLatencyMs: 2000, failureThreshold: 3, recoveryThreshold: 2 },
    ...overrides,
  };
}

export function createUser(
  adapters: Adapters,
  email = `user${String((sequence += 1))}@example.com`,
): Promise<User> {
  return adapters.catalog.users.create({ email, apiKeyHash: `hash-of-${email}` });
}

export function createChannel(
  adapters: Adapters,
  owner: UserId,
  name = `channel ${String((sequence += 1))}`,
): Promise<AlertChannel> {
  return adapters.catalog.channels.create(owner, name, {
    kind: 'webhook',
    url: 'https://hooks.example.com/uw',
    signingSecret: 'test-signing-secret-1',
  });
}

export function createMonitor(
  adapters: Adapters,
  owner: UserId,
  channelIds: readonly ChannelId[] = [],
): Promise<Monitor> {
  return adapters.catalog.monitors.create(
    owner,
    settings(),
    channelIds.map((channelId) => ({ channelId, minSeverity: 'degraded' as const })),
  );
}

/** Narrows away null/undefined with a clear failure instead of a silent type assertion. */
export function defined<T>(value: T | null | undefined, what = 'value'): T {
  if (value === null || value === undefined) throw new Error(`expected ${what} to be defined`);
  return value;
}
