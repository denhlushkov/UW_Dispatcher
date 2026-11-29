import type { Logger } from '../logger.js';
import {
  runJob,
  type JobHandler,
  type JobTemplate,
  type ScheduleInfo,
  type Scheduler,
} from './scheduler.js';

interface Consumer {
  handler: JobHandler;
  concurrency: number;
  running: number;
}

interface Schedule {
  queue: string;
  info: ScheduleInfo;
  timer: NodeJS.Timeout;
}

/**
 * Single-process scheduler on timers: the prototype mode and tests. It does not survive a
 * restart and does not distribute work — exactly the limits adr/0002 lists for in-memory cron.
 */
export class MemoryScheduler implements Scheduler {
  private readonly schedules = new Map<string, Schedule>();
  private readonly consumers = new Map<string, Consumer>();
  private sequence = 0;

  constructor(private readonly logger: Logger) {}

  upsertSchedule(
    queue: string,
    scheduleId: string,
    everyMs: number,
    job: JobTemplate,
  ): Promise<void> {
    const key = `${queue}\u0000${scheduleId}`;
    clearInterval(this.schedules.get(key)?.timer);
    const timer = setInterval(() => {
      this.dispatch(queue, job);
    }, everyMs);
    timer.unref();
    this.schedules.set(key, { queue, info: { id: scheduleId, everyMs }, timer });
    return Promise.resolve();
  }

  removeSchedule(queue: string, scheduleId: string): Promise<void> {
    const key = `${queue}\u0000${scheduleId}`;
    clearInterval(this.schedules.get(key)?.timer);
    this.schedules.delete(key);
    return Promise.resolve();
  }

  listSchedules(queue: string): Promise<ScheduleInfo[]> {
    const infos = [...this.schedules.values()]
      .filter((s) => s.queue === queue)
      .map((s) => ({ ...s.info }));
    return Promise.resolve(infos);
  }

  process(queue: string, concurrency: number, handler: JobHandler): void {
    this.consumers.set(queue, { handler, concurrency, running: 0 });
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    for (const schedule of this.schedules.values()) clearInterval(schedule.timer);
    this.schedules.clear();
    this.consumers.clear();
    return Promise.resolve();
  }

  private dispatch(queue: string, job: JobTemplate): void {
    const consumer = this.consumers.get(queue);
    // Like a saturated worker: a tick that finds every slot taken is skipped, not queued.
    if (!consumer || consumer.running >= consumer.concurrency) return;
    consumer.running += 1;
    this.sequence += 1;
    runJob(this.logger, { ...job, id: `${job.name}:${this.sequence}` }, consumer.handler)
      .catch(() => {
        // Already logged by runJob; the next tick is the retry.
      })
      .finally(() => {
        consumer.running -= 1;
      });
  }
}
