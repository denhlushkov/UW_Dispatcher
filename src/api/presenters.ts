import {
  publicChannelConfig,
  type AlertChannel,
  type Monitor,
  type Subscription,
  type User,
} from '../modules/catalog/index.js';
import type {
  Incident,
  IncidentEvent,
  MonitorHealthRecord,
} from '../modules/incident-engine/index.js';
import type { Delivery, DeliveryAttempt } from '../modules/notifications/index.js';
import type { CheckResult } from '../modules/probes/index.js';

/** JSON shapes of the API (spec §6). Pure mapping, no IO: routes fetch, presenters shape. */

export function presentUser(user: User): Record<string, unknown> {
  return { id: user.id, email: user.email, createdAt: user.createdAt };
}

export function presentHealth(health: MonitorHealthRecord | undefined): Record<string, unknown> {
  return health
    ? {
        state: health.state,
        consecutiveFailures: health.consecutiveFailures,
        consecutiveSuccesses: health.consecutiveSuccesses,
        lastCheckAt: health.lastCheckAt,
      }
    : { state: 'UNKNOWN', consecutiveFailures: 0, consecutiveSuccesses: 0, lastCheckAt: null };
}

export function presentSubscription(subscription: Subscription): Record<string, unknown> {
  return { channelId: subscription.channelId, minSeverity: subscription.minSeverity };
}

export function presentMonitor(
  monitor: Monitor,
  health: MonitorHealthRecord | undefined,
  openIncident: Incident | undefined,
  subscriptions?: readonly Subscription[],
): Record<string, unknown> {
  return {
    id: monitor.id,
    name: monitor.name,
    url: monitor.target.url,
    method: monitor.target.method,
    expectedStatus: monitor.target.expectedStatus,
    timeoutMs: monitor.target.timeoutMs,
    intervalSeconds: monitor.intervalSeconds,
    degradedLatencyMs: monitor.policy.degradedLatencyMs,
    failureThreshold: monitor.policy.failureThreshold,
    recoveryThreshold: monitor.policy.recoveryThreshold,
    paused: monitor.paused,
    version: monitor.version,
    createdAt: monitor.createdAt,
    updatedAt: monitor.updatedAt,
    health: presentHealth(health),
    openIncident: openIncident
      ? { id: openIncident.id, severity: openIncident.severity, openedAt: openIncident.openedAt }
      : null,
    ...(subscriptions === undefined ? {} : { channels: subscriptions.map(presentSubscription) }),
  };
}

/** Joins a page of monitors with health and open incidents fetched in two batch calls. */
export function presentMonitors(
  monitors: readonly Monitor[],
  health: readonly MonitorHealthRecord[],
  open: readonly Incident[],
): Record<string, unknown>[] {
  const healthBy = new Map(health.map((h) => [h.monitorId, h]));
  const openBy = new Map(open.map((i) => [i.monitorId, i]));
  return monitors.map((m) => presentMonitor(m, healthBy.get(m.id), openBy.get(m.id)));
}

export function presentChannel(channel: AlertChannel): Record<string, unknown> {
  return {
    id: channel.id,
    name: channel.name,
    kind: channel.config.kind,
    config: publicChannelConfig(channel.config),
    enabled: channel.enabled,
    createdAt: channel.createdAt,
  };
}

export function presentCheck(check: CheckResult): Record<string, unknown> {
  return {
    checkedAt: check.checkedAt,
    outcome: check.outcome,
    latencyMs: check.latencyMs,
    httpStatus: check.httpStatus,
    errorCode: check.errorCode,
  };
}

export function presentIncident(incident: Incident): Record<string, unknown> {
  return { ...incident };
}

export function presentEvent(event: IncidentEvent): Record<string, unknown> {
  return { id: event.id, kind: event.kind, severity: event.severity, occurredAt: event.occurredAt };
}

export function presentDelivery(
  delivery: Delivery,
  attempts?: readonly DeliveryAttempt[],
): Record<string, unknown> {
  return {
    id: delivery.id,
    incidentEventId: delivery.incidentEventId,
    channelId: delivery.channelId,
    idempotencyKey: delivery.idempotencyKey,
    status: delivery.status,
    attempts: delivery.attempts,
    nextAttemptAt: delivery.nextAttemptAt,
    lastError: delivery.lastError,
    createdAt: delivery.createdAt,
    deliveredAt: delivery.deliveredAt,
    ...(attempts === undefined
      ? {}
      : {
          journal: attempts.map((a) => ({
            attemptNo: a.attemptNo,
            startedAt: a.startedAt,
            durationMs: a.durationMs,
            outcome: a.outcome,
            responseStatus: a.responseStatus,
            error: a.error,
          })),
        }),
  };
}
