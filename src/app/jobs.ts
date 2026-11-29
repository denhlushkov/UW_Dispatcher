import { CHECK_JOB, PROBE_QUEUE } from '../modules/probes/index.js';
import type { MonitorId } from '../modules/catalog/index.js';
import type { Env } from '../platform/env.js';
import type { JobRun } from '../platform/queue/scheduler.js';
import type { Container } from './container.js';

const SYSTEM_QUEUE = 'system';

const SYSTEM_JOBS = [
  'dispatch-outbox',
  'deliver-due',
  'reconcile-schedules',
  'partitions-maintenance',
  'post-deploy-migrations',
] as const;
type SystemJob = (typeof SYSTEM_JOBS)[number];

function isSystemJob(name: string): name is SystemJob {
  return (SYSTEM_JOBS as readonly string[]).includes(name);
}

/**
 * Registers job consumers and the cluster-wide periodic jobs (fixed ids: one instance per
 * tick, adr/0002). Each job run gets its own bpId from the scheduler's root hook.
 */
export async function startBackgroundJobs(
  { scheduler, workers }: Container,
  env: Env,
  /** Index builds and data backfills (adr/0009); null when there is no database. */
  postDeploy: (() => Promise<void>) | null,
): Promise<void> {
  scheduler.process(PROBE_QUEUE, env.PROBE_CONCURRENCY, async (job: JobRun) => {
    if (job.name !== CHECK_JOB || typeof job.data['monitorId'] !== 'string') {
      throw new Error(`unexpected probe job ${job.name}`);
    }
    await workers.checks.runScheduled(job.data['monitorId'] as MonitorId);
  });

  scheduler.process(SYSTEM_QUEUE, 4, async (job: JobRun) => {
    if (!isSystemJob(job.name)) throw new Error(`unexpected system job ${job.name}`);
    switch (job.name) {
      case 'dispatch-outbox':
        await workers.dispatch.dispatchOutbox();
        return;
      case 'deliver-due':
        await workers.sender.deliverDue();
        return;
      case 'reconcile-schedules':
        await workers.schedule.reconcile();
        await workers.incidents.closeInactive();
        return;
      case 'partitions-maintenance':
        await workers.maintenance.run();
        return;
      case 'post-deploy-migrations':
        // Long-running and idempotent: never part of the start, so readiness never waits for it.
        await postDeploy?.();
        return;
    }
  });

  const every: Record<SystemJob, number> = {
    'dispatch-outbox': env.OUTBOX_POLL_MS,
    'deliver-due': env.DELIVERY_POLL_MS,
    'reconcile-schedules': env.RECONCILE_EVERY_MS,
    'partitions-maintenance': 86_400_000,
    // First tick right after start (BullMQ), then a retry every 10 minutes if a build failed.
    'post-deploy-migrations': 600_000,
  };
  for (const name of SYSTEM_JOBS) {
    await scheduler.upsertSchedule(SYSTEM_QUEUE, name, every[name], { name, data: {} });
  }

  // Before the first scheduled check: partitions exist and the probe schedule matches catalog.
  await workers.maintenance.prepare();
  await workers.schedule.reconcile();
}
