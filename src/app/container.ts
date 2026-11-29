import type { ApiServices } from '../api/index.js';
import {
  ChannelsService,
  createMemoryCatalog,
  createPgCatalog,
  MonitorsService,
  UsersService,
  type CatalogRepositories,
  type MonitorChangedHandler,
} from '../modules/catalog/index.js';
import {
  createMemoryIncidents,
  createPgIncidents,
  IncidentsService,
  type IncidentsRepository,
} from '../modules/incident-engine/index.js';
import {
  createMemoryDeliveries,
  createPgDeliveries,
  DeliveriesService,
  DispatchService,
  EmailSender,
  SenderService,
  TelegramSender,
  WebhookSender,
  type DeliveriesRepository,
} from '../modules/notifications/index.js';
import {
  ChecksService,
  createMemoryTimeSeries,
  createPgTimeSeries,
  createHttpProbe,
  MaintenanceService,
  ProbeScheduleService,
  type ChecksRepository,
  type TimeSeriesMaintenance,
} from '../modules/probes/index.js';
import { systemClock } from '../platform/clock.js';
import { Database } from '../platform/db/database.js';
import { createOutboundFetch } from '../platform/net/outbound-http.js';
import type { Env } from '../platform/env.js';
import { PgIdempotencyStore } from '../platform/idempotency/idempotency.repository.js';
import { MemoryIdempotencyStore } from '../platform/idempotency/memory-store.js';
import type { IdempotencyStore } from '../platform/idempotency/store.js';
import type { Logger } from '../platform/logger.js';
import { BullMqScheduler } from '../platform/queue/bullmq-scheduler.js';
import { MemoryScheduler } from '../platform/queue/memory-scheduler.js';
import type { Scheduler } from '../platform/queue/scheduler.js';

/** Background services: what the scheduled jobs call (src/app/jobs.ts). */
interface Workers {
  checks: ChecksService;
  schedule: ProbeScheduleService;
  incidents: IncidentsService;
  dispatch: DispatchService;
  sender: SenderService;
  maintenance: MaintenanceService;
}

export interface Container {
  storage: Env['STORAGE'];
  services: ApiServices;
  idempotency: IdempotencyStore;
  workers: Workers;
  scheduler: Scheduler;
  /** The pool in postgres mode (tests); null in memory mode. */
  db: Database | null;
  /** Exposed for the static demo seed only. */
  catalog: CatalogRepositories;
  close(): Promise<void>;
}

/** The only thing that differs between the prototype and the real system: port implementations. */
interface Adapters {
  db: Database | null;
  scheduler: Scheduler;
  catalog: CatalogRepositories;
  timeSeries: { checks: ChecksRepository; maintenance: TimeSeriesMaintenance };
  incidents: IncidentsRepository;
  deliveries: DeliveriesRepository;
  idempotency: IdempotencyStore;
}

async function createAdapters(env: Env, logger: Logger, role: 'api' | 'worker'): Promise<Adapters> {
  if (env.STORAGE === 'memory') {
    return {
      db: null,
      scheduler: new MemoryScheduler(logger),
      catalog: createMemoryCatalog(systemClock),
      timeSeries: createMemoryTimeSeries(),
      incidents: createMemoryIncidents(),
      deliveries: createMemoryDeliveries(),
      idempotency: new MemoryIdempotencyStore(),
    };
  }
  if (env.DATABASE_URL === undefined || env.REDIS_URL === undefined) {
    throw new Error('DATABASE_URL and REDIS_URL are required when STORAGE=postgres');
  }
  // Fail fast: an unreachable database stops the process before it accepts any work.
  const db = await Database.connect(env.DATABASE_URL, env.DATABASE_POOL_MAX, logger);
  return {
    db,
    scheduler: new BullMqScheduler(
      {
        url: env.REDIS_URL,
        prefix: env.QUEUE_PREFIX,
        role: role === 'api' ? 'producer' : 'consumer',
      },
      logger,
    ),
    catalog: createPgCatalog(db),
    timeSeries: createPgTimeSeries(db),
    incidents: createPgIncidents(db),
    deliveries: createPgDeliveries(db),
    idempotency: new PgIdempotencyStore(db),
  };
}

/**
 * Composition root (adr/0007): the only place that creates resources and wires modules.
 * Resources are created once and passed to constructors; per-request data (bpId, actor)
 * travels in the async context, never through these constructors. Services are identical
 * in both storage modes — only the adapters differ.
 */
export async function createContainer(
  env: Env,
  logger: Logger,
  role: 'api' | 'worker',
): Promise<Container> {
  const clock = systemClock;
  const adapters = await createAdapters(env, logger, role);
  // SSRF guard: deployed environments never call private networks on a user's behalf.
  const outbound = createOutboundFetch({
    allowPrivateNetworks: env.OUTBOUND_ALLOW_PRIVATE ?? env.NODE_ENV !== 'production',
  });
  const { scheduler, catalog } = adapters;

  // MonitorChanged fans out to two consumers that themselves depend on MonitorsService;
  // a late-bound handler breaks the construction cycle.
  let onMonitorChanged: MonitorChangedHandler = () => Promise.resolve();
  const monitors = new MonitorsService(
    catalog.monitors,
    (change) => onMonitorChanged(change),
    logger,
  );
  const channels = new ChannelsService(catalog.channels, logger);
  const users = new UsersService(catalog.users, logger);
  const incidents = new IncidentsService(adapters.incidents, monitors, clock, logger);
  const schedule = new ProbeScheduleService(scheduler, monitors, logger);
  onMonitorChanged = async (change) => {
    const results = await Promise.allSettled([
      schedule.onMonitorChanged(change),
      incidents.onMonitorChanged(change),
    ]);
    const failures: unknown[] = results.flatMap((r) =>
      r.status === 'rejected' ? [r.reason as unknown] : [],
    );
    if (failures.length > 0) throw new AggregateError(failures, 'MonitorChanged handlers failed');
  };

  const checks = new ChecksService(
    monitors,
    adapters.timeSeries.checks,
    createHttpProbe(outbound),
    (result, monitor) => incidents.handleCheckResult(result, monitor),
    clock,
    logger,
  );
  const retryPolicy = {
    maxAttempts: env.RETRY_MAX_ATTEMPTS,
    baseDelayMs: env.RETRY_BASE_DELAY_MS,
    maxDelayMs: env.RETRY_MAX_DELAY_MS,
  };
  const senders = {
    webhook: new WebhookSender(clock, outbound),
    telegram: new TelegramSender(
      {
        botToken: env.TELEGRAM_BOT_TOKEN,
        apiUrl: env.TELEGRAM_API_URL,
      },
      outbound,
    ),
    email: new EmailSender(
      {
        apiUrl: env.EMAIL_API_URL,
        apiToken: env.EMAIL_API_TOKEN,
        from: env.EMAIL_FROM,
      },
      outbound,
    ),
  };

  return {
    storage: env.STORAGE,
    services: {
      users,
      monitors,
      channels,
      checks,
      incidents,
      deliveries: new DeliveriesService(adapters.deliveries, channels, clock, logger),
    },
    idempotency: adapters.idempotency,
    workers: {
      checks,
      schedule,
      incidents,
      dispatch: new DispatchService(
        incidents,
        monitors,
        channels,
        adapters.deliveries,
        clock,
        logger,
      ),
      sender: new SenderService(
        adapters.deliveries,
        incidents,
        monitors,
        channels,
        senders,
        retryPolicy,
        clock,
        logger,
      ),
      maintenance: new MaintenanceService(adapters.timeSeries.maintenance, clock, logger),
    },
    scheduler,
    db: adapters.db,
    catalog,
    close: async () => {
      await scheduler.close();
      await adapters.db?.close();
    },
  };
}
