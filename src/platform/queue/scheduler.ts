import { newBpId, runInContext } from '../context.js';
import type { Logger } from '../logger.js';

/**
 * Port of the job scheduler (adr/0002). BullMQ implements it in the postgres mode, an
 * in-memory timer implementation in the memory/prototype mode and in tests.
 */
type JobData = Readonly<Record<string, string | number | boolean | null>>;

export interface JobTemplate {
  name: string;
  data: JobData;
}

export interface JobRun extends JobTemplate {
  id: string;
}

export type JobHandler = (job: JobRun) => Promise<void>;

export interface ScheduleInfo {
  id: string;
  everyMs: number;
}

export interface Scheduler {
  /** Idempotent: upserting the same id replaces the schedule and never duplicates it. */
  upsertSchedule(
    queue: string,
    scheduleId: string,
    everyMs: number,
    job: JobTemplate,
  ): Promise<void>;
  removeSchedule(queue: string, scheduleId: string): Promise<void>;
  listSchedules(queue: string): Promise<ScheduleInfo[]>;
  /** Starts consuming `queue`. Each run gets its own business-process context. */
  process(queue: string, concurrency: number, handler: JobHandler): void;
  /** Cheap liveness check of the backing store, for readiness reports. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Root hook of every background job: opens a fresh business-process context, so the job and
 * everything it calls log with the job's own `bpId`. Failures are logged and re-thrown for
 * the scheduler's retry policy.
 */
export async function runJob(logger: Logger, job: JobRun, handler: JobHandler): Promise<void> {
  await runInContext({ bpId: newBpId(), kind: 'job', job: job.name }, async () => {
    const startedAt = performance.now();
    logger.debug({ jobId: job.id, data: job.data }, 'job started');
    try {
      await handler(job);
      logger.debug({ jobId: job.id, ms: Math.round(performance.now() - startedAt) }, 'job done');
    } catch (error) {
      logger.error({ jobId: job.id, err: error }, 'job failed');
      throw error;
    }
  });
}
