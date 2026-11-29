import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';

import { newBpId, runInContext } from '../context.js';
import type { Logger } from '../logger.js';
import {
  runJob,
  type JobHandler,
  type JobRun,
  type JobTemplate,
  type ScheduleInfo,
  type Scheduler,
} from './scheduler.js';

export interface BullMqOptions {
  url: string;
  /** Key prefix: separate prefixes keep test runs and branches apart on one Redis. */
  prefix: string;
  /**
   * `producer` (api process): fail fast while Redis is down, so a request never hangs on it
   * (spec §7, the API keeps working and reconciliation repairs the schedule later).
   * `consumer` (worker process): wait for Redis and keep blocking commands alive.
   */
  role: 'producer' | 'consumer';
}

/** BullMQ implementation of the Scheduler port (adr/0002). */
export class BullMqScheduler implements Scheduler {
  private readonly connection: Redis;
  private readonly queues = new Map<string, Queue>();
  private readonly workers: Worker[] = [];
  /** Connection-level events have no request: they share one bpId of the connection. */
  private readonly connectionBpId = newBpId();

  constructor(
    private readonly options: BullMqOptions,
    private readonly logger: Logger,
  ) {
    this.connection = new Redis(
      options.url,
      options.role === 'producer'
        ? {
            maxRetriesPerRequest: 1,
            enableOfflineQueue: false,
            commandTimeout: 2000,
            lazyConnect: true,
          }
        : { maxRetriesPerRequest: null },
    );
    this.connection.on('error', (error: Error) => {
      this.inConnectionContext(() => {
        this.logger.warn({ err: error }, 'redis connection error');
      });
    });
  }

  async upsertSchedule(
    queue: string,
    scheduleId: string,
    everyMs: number,
    job: JobTemplate,
  ): Promise<void> {
    await this.ensureConnected();
    await this.queue(queue).upsertJobScheduler(
      scheduleId,
      { every: everyMs },
      { name: job.name, data: job.data },
    );
  }

  async removeSchedule(queue: string, scheduleId: string): Promise<void> {
    await this.ensureConnected();
    await this.queue(queue).removeJobScheduler(scheduleId);
  }

  async listSchedules(queue: string): Promise<ScheduleInfo[]> {
    await this.ensureConnected();
    const schedulers = await this.queue(queue).getJobSchedulers(0, -1);
    return schedulers.map((s) => ({ id: s.key, everyMs: s.every ?? 0 }));
  }

  process(queue: string, concurrency: number, handler: JobHandler): void {
    const worker = new Worker(
      queue,
      (job) => {
        const run: JobRun = {
          id: job.id ?? 'unknown',
          name: job.name,
          data: job.data as JobRun['data'],
        };
        return runJob(this.logger, run, handler);
      },
      { connection: this.connection, prefix: this.options.prefix, concurrency },
    );
    worker.on('error', (error: Error) => {
      this.inConnectionContext(() => {
        this.logger.error({ err: error, queue }, 'queue worker error');
      });
    });
    this.workers.push(worker);
  }

  async ping(): Promise<void> {
    await this.ensureConnected();
    await this.connection.ping();
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map((worker) => worker.close()));
    await Promise.all([...this.queues.values()].map((queue) => queue.close()));
    if (this.connection.status !== 'end' && this.connection.status !== 'wait')
      await this.connection.quit();
  }

  private queue(name: string): Queue {
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, {
        connection: this.connection,
        prefix: this.options.prefix,
        defaultJobOptions: {
          attempts: 3,
          backoff: { type: 'exponential', delay: 1000 },
          removeOnComplete: 1000,
          removeOnFail: 5000,
        },
      });
      queue.on('error', (error: Error) => {
        this.inConnectionContext(() => {
          this.logger.warn({ err: error, queue: name }, 'queue error');
        });
      });
      this.queues.set(name, queue);
    }
    return queue;
  }

  /** A lazy producer connects on first use; a refused connection fails the call, not the process. */
  private async ensureConnected(): Promise<void> {
    if (this.connection.status === 'wait') await this.connection.connect();
  }

  private inConnectionContext(fn: () => void): void {
    runInContext({ bpId: this.connectionBpId, kind: 'process', job: 'redis-connection' }, fn);
  }
}
