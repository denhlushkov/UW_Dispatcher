import type { Brand } from '../../../shared/brand.js';
import type { FieldIssue } from '../../../shared/errors.js';

export type UserId = Brand<string, 'UserId'>;
export type MonitorId = Brand<string, 'MonitorId'>;

export const HTTP_METHODS = ['GET', 'HEAD', 'POST'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** What to probe and what counts as a successful response. */
export interface ProbeTarget {
  url: string;
  method: HttpMethod;
  expectedStatus: readonly number[];
  timeoutMs: number;
}

/**
 * Thresholds of the OK -> DEGRADED -> DOWN state machine. Consecutive counters give
 * hysteresis, so a single lost packet neither pages anyone nor closes an incident.
 */
export interface HealthPolicy {
  /** A response with expected status but slower than this is classified as `slow`. */
  degradedLatencyMs: number;
  /** Consecutive `fail` outcomes needed to reach DOWN. */
  failureThreshold: number;
  /** Consecutive `up` outcomes needed to return to OK and resolve the incident. */
  recoveryThreshold: number;
}

/** Everything a user configures; the rest of `Monitor` is owned by the system. */
export interface MonitorSettings {
  name: string;
  target: ProbeTarget;
  intervalSeconds: number;
  policy: HealthPolicy;
}

export interface Monitor extends MonitorSettings {
  id: MonitorId;
  ownerId: UserId;
  paused: boolean;
  /** Optimistic-locking version: every change increments it (SC-06). */
  version: number;
  createdAt: Date;
  updatedAt: Date;
  /** Soft delete (SC-06): history stays until retention; the API never lists deleted monitors. */
  deletedAt: Date | null;
}

/** Single source of the limits; the HTTP schema and the DB CHECKs use the same numbers. */
export const MONITOR_LIMITS = {
  nameLength: { min: 1, max: 100 },
  intervalSeconds: { min: 30, max: 3600 },
  timeoutMs: { min: 100, max: 30_000 },
  threshold: { min: 1, max: 10 },
  status: { min: 100, max: 599 },
  expectedStatusCount: { min: 1, max: 20 },
} as const;

function outside(value: number, limit: { min: number; max: number }): boolean {
  return !Number.isInteger(value) || value < limit.min || value > limit.max;
}

/**
 * Invariants of a monitor configuration, including the cross-field ones a field schema cannot
 * express. Services call it before touching storage, so every entry point (HTTP, tests,
 * future CLI) gets the same rules.
 */
export function monitorSettingsIssues(settings: MonitorSettings): FieldIssue[] {
  const issues: FieldIssue[] = [];
  const { name, target, intervalSeconds, policy } = settings;
  const limits = MONITOR_LIMITS;

  const trimmed = name.trim();
  if (trimmed.length < limits.nameLength.min || trimmed.length > limits.nameLength.max) {
    issues.push({ path: 'name', message: 'must be 1-100 characters' });
  }
  if (!URL.canParse(target.url) || !['http:', 'https:'].includes(new URL(target.url).protocol)) {
    issues.push({ path: 'url', message: 'must be an absolute http(s) URL' });
  }
  if (outside(intervalSeconds, limits.intervalSeconds)) {
    issues.push({ path: 'intervalSeconds', message: 'must be an integer between 30 and 3600' });
  }
  if (outside(target.timeoutMs, limits.timeoutMs)) {
    issues.push({ path: 'timeoutMs', message: 'must be an integer between 100 and 30000' });
  }
  const statusCount = target.expectedStatus.length;
  if (
    statusCount < limits.expectedStatusCount.min ||
    statusCount > limits.expectedStatusCount.max
  ) {
    issues.push({ path: 'expectedStatus', message: 'must list 1-20 status codes' });
  } else if (target.expectedStatus.some((status) => outside(status, limits.status))) {
    issues.push({ path: 'expectedStatus', message: 'status codes must be integers 100-599' });
  }
  if (!Number.isInteger(policy.degradedLatencyMs) || policy.degradedLatencyMs <= 0) {
    issues.push({ path: 'degradedLatencyMs', message: 'must be a positive integer' });
  } else if (policy.degradedLatencyMs >= target.timeoutMs) {
    issues.push({ path: 'degradedLatencyMs', message: 'must be less than timeoutMs' });
  }
  if (outside(policy.failureThreshold, limits.threshold)) {
    issues.push({ path: 'failureThreshold', message: 'must be an integer between 1 and 10' });
  }
  if (outside(policy.recoveryThreshold, limits.threshold)) {
    issues.push({ path: 'recoveryThreshold', message: 'must be an integer between 1 and 10' });
  }
  return issues;
}
