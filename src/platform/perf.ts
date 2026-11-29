import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

import type { Logger } from './logger.js';

/**
 * Process-level resource sampler for load tests (lab 5), off unless PERF_SAMPLE_MS is set.
 * Each sample says whether the process was *computing* or *waiting*: CPU time per wall second
 * (1.0 = one core busy), event-loop utilisation, event-loop delay, and memory.
 */
export function startPerfSampler(logger: Logger, everyMs: number): () => void {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  let lastCpu = process.cpuUsage();
  let lastElu = performance.eventLoopUtilization();
  let lastAt = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const cpu = process.cpuUsage(lastCpu);
    const elu = performance.eventLoopUtilization(lastElu);
    const wallMs = now - lastAt;
    const memory = process.memoryUsage();
    logger.info(
      {
        perf: {
          cpuCores: Math.round(((cpu.user + cpu.system) / 1000 / wallMs) * 1000) / 1000,
          elu: Math.round(elu.utilization * 1000) / 1000,
          loopDelayP99Ms: Math.round((delay.percentile(99) / 1e6) * 10) / 10,
          rssMb: Math.round(memory.rss / 1048576),
          heapUsedMb: Math.round(memory.heapUsed / 1048576),
        },
      },
      'perf sample',
    );
    lastCpu = process.cpuUsage();
    lastElu = performance.eventLoopUtilization();
    lastAt = now;
    delay.reset();
  }, everyMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    delay.disable();
  };
}
