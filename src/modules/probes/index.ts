/**
 * probes — scheduled and on-demand HTTP checks of monitor targets, their history, metrics and
 * time-series maintenance. Produces CheckResult and hands it to a downstream handler; it
 * never knows about incidents or notifications.
 */
export type { CheckOutcome, CheckResult, ProbeErrorCode } from './domain/check-result.js';
export { CHECK_OUTCOMES, PROBE_ERROR_CODES } from './domain/check-result.js';
export type { CheckStats } from './domain/stats.js';
export type {
  CheckResultHandler,
  ChecksRepository,
  MonitorSource,
  TimeRange,
  TimeSeriesMaintenance,
} from './ports.js';
export { createHttpProbe, type ProbeExecutor } from './http-probe.js';
export { ChecksService, RAW_RETENTION_DAYS, type PeriodStats } from './checks.service.js';
export { CHECK_JOB, PROBE_QUEUE, ProbeScheduleService } from './schedule.service.js';
export { MaintenanceService } from './maintenance.service.js';
export { createMemoryTimeSeries, mergeRollups } from './memory.js';
export { createPgTimeSeries } from './checks.repository.js';
