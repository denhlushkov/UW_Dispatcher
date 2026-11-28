import type { ApiServices } from '../api/index.js';
import {
  ChannelsService,
  createMemoryCatalog,
  MonitorsService,
  UsersService,
  type CatalogRepositories,
  type MonitorChangedHandler,
} from '../modules/catalog/index.js';
import { createMemoryIncidents, IncidentsService } from '../modules/incident-engine/index.js';
import {
  createMemoryDeliveries,
  DeliveriesService,
  DispatchService,
  EmailSender,
  SenderService,
  TelegramSender,
  WebhookSender,
} from '../modules/notifications/index.js';
import {
  ChecksService,
  createMemoryTimeSeries,
  httpProbe,
  MaintenanceService,
  ProbeScheduleService,
} from '../modules/probes/index.js';
import { systemClock } from '../platform/clock.js';
import type { Env } from '../platform/env.js';
import type { Logger } from '../platform/logger.js';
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
  services: ApiServices;
  workers: Workers;
  scheduler: Scheduler;
  /** Exposed for the static demo seed only. */
  catalog: CatalogRepositories;
  close(): Promise<void>;
}

/**
 * Composition root (adr/0007): the only place that creates resources and wires modules.
 * Resources are created once and passed to constructors; per-request data (bpId, actor)
 * travels in the async context, never through these constructors.
 */
export function createContainer(env: Env, logger: Logger): Container {
  const clock = systemClock;
  const scheduler = new MemoryScheduler(logger);
  const catalog = createMemoryCatalog(clock);
  const timeSeries = createMemoryTimeSeries();
  const incidentsStore = createMemoryIncidents();
  const deliveriesStore = createMemoryDeliveries();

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
  const incidents = new IncidentsService(incidentsStore, monitors, clock, logger);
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
    timeSeries.checks,
    httpProbe,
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
    webhook: new WebhookSender(clock),
    telegram: new TelegramSender({
      botToken: env.TELEGRAM_BOT_TOKEN,
      apiUrl: env.TELEGRAM_API_URL,
    }),
    email: new EmailSender({
      apiUrl: env.EMAIL_API_URL,
      apiToken: env.EMAIL_API_TOKEN,
      from: env.EMAIL_FROM,
    }),
  };

  return {
    services: {
      users,
      monitors,
      channels,
      checks,
      incidents,
      deliveries: new DeliveriesService(deliveriesStore, channels, clock, logger),
    },
    workers: {
      checks,
      schedule,
      incidents,
      dispatch: new DispatchService(incidents, monitors, channels, deliveriesStore, clock, logger),
      sender: new SenderService(
        deliveriesStore,
        incidents,
        monitors,
        channels,
        senders,
        retryPolicy,
        clock,
        logger,
      ),
      maintenance: new MaintenanceService(timeSeries.maintenance, clock, logger),
    },
    scheduler,
    catalog,
    close: () => scheduler.close(),
  };
}
