import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import {
  HTTP_METHODS,
  MONITOR_LIMITS as L,
  SEVERITIES,
  type ChannelId,
  type MonitorId,
} from '../../modules/catalog/index.js';
import {
  presentCheck,
  presentHealth,
  presentMonitor,
  presentMonitors,
  presentSubscription,
} from '../presenters.js';
import type { ApiServices } from '../services.js';
import { HttpUrl, IdParams, Instant, limitQuery } from './schemas.js';

const Subscriptions = z
  .array(
    z.strictObject({ channelId: z.uuid(), minSeverity: z.enum(SEVERITIES).default('degraded') }),
  )
  .max(20);

const Fields = {
  name: z.string().trim().min(L.nameLength.min).max(L.nameLength.max),
  url: HttpUrl,
  method: z.enum(HTTP_METHODS),
  expectedStatus: z
    .array(z.int().min(L.status.min).max(L.status.max))
    .min(1)
    .max(L.expectedStatusCount.max),
  timeoutMs: z.int().min(L.timeoutMs.min).max(L.timeoutMs.max),
  intervalSeconds: z.int().min(L.intervalSeconds.min).max(L.intervalSeconds.max),
  degradedLatencyMs: z.int().positive(),
  failureThreshold: z.int().min(L.threshold.min).max(L.threshold.max),
  recoveryThreshold: z.int().min(L.threshold.min).max(L.threshold.max),
};

const CreateBody = z.strictObject({
  name: Fields.name,
  url: Fields.url,
  method: Fields.method.default('GET'),
  expectedStatus: Fields.expectedStatus.default([200]),
  timeoutMs: Fields.timeoutMs.default(5000),
  intervalSeconds: Fields.intervalSeconds.default(60),
  degradedLatencyMs: Fields.degradedLatencyMs.default(2000),
  failureThreshold: Fields.failureThreshold.default(3),
  recoveryThreshold: Fields.recoveryThreshold.default(2),
  channels: Subscriptions.default([]),
});

const PatchBody = z.strictObject({
  version: z.int().min(1),
  name: Fields.name.optional(),
  url: Fields.url.optional(),
  method: Fields.method.optional(),
  expectedStatus: Fields.expectedStatus.optional(),
  timeoutMs: Fields.timeoutMs.optional(),
  intervalSeconds: Fields.intervalSeconds.optional(),
  degradedLatencyMs: Fields.degradedLatencyMs.optional(),
  failureThreshold: Fields.failureThreshold.optional(),
  recoveryThreshold: Fields.recoveryThreshold.optional(),
});

const ChannelsBody = z.strictObject({ channels: Subscriptions });
const HistoryQuery = z.strictObject({
  from: Instant.optional(),
  to: Instant.optional(),
  limit: limitQuery(500, 100),
});
const PeriodQuery = z.strictObject({ from: Instant.optional(), to: Instant.optional() });

function subscriptionsOf(
  input: z.infer<typeof Subscriptions>,
): { channelId: ChannelId; minSeverity: 'degraded' | 'down' }[] {
  return input.map((s) => ({ channelId: s.channelId as ChannelId, minSeverity: s.minSeverity }));
}

function monitorIdOf(params: unknown): MonitorId {
  return IdParams.parse(params).id as MonitorId;
}

/** FR-02, FR-03, FR-11; SC-02, SC-03, SC-06, SC-08. Routes only parse, call services, present. */
export function registerMonitorRoutes(app: FastifyInstance, services: ApiServices): void {
  const { monitors, incidents, checks } = services;

  async function view(id: MonitorId, withChannels: boolean): Promise<Record<string, unknown>> {
    const monitor = await monitors.requireOwned(id);
    const [[health], [open], subscriptions] = await Promise.all([
      incidents.healthOf([id]),
      incidents.openFor([id]),
      withChannels ? monitors.subscriptionsFor([id]) : Promise.resolve(undefined),
    ]);
    return presentMonitor(monitor, health, open, subscriptions);
  }

  app.get('/v1/monitors', async () => {
    const list = await monitors.list();
    const ids = list.map((m) => m.id);
    // 3 queries per page (monitors, health, open incidents) instead of 1 + 2N.
    const [health, open] = await Promise.all([incidents.healthOf(ids), incidents.openFor(ids)]);
    return { items: presentMonitors(list, health, open) };
  });

  app.post('/v1/monitors', { config: { idempotent: true } }, async (request, reply) => {
    const body = CreateBody.parse(request.body);
    const monitor = await monitors.create({
      name: body.name,
      intervalSeconds: body.intervalSeconds,
      target: {
        url: body.url,
        method: body.method,
        expectedStatus: body.expectedStatus,
        timeoutMs: body.timeoutMs,
      },
      policy: {
        degradedLatencyMs: body.degradedLatencyMs,
        failureThreshold: body.failureThreshold,
        recoveryThreshold: body.recoveryThreshold,
      },
      subscriptions: subscriptionsOf(body.channels),
    });
    reply.code(201);
    return view(monitor.id, true);
  });

  app.get('/v1/monitors/:id', async (request) => view(monitorIdOf(request.params), true));

  app.patch('/v1/monitors/:id', async (request) => {
    const id = monitorIdOf(request.params);
    const { version, ...patch } = PatchBody.parse(request.body);
    await monitors.update(id, version, patch);
    return view(id, true);
  });

  app.post('/v1/monitors/:id/pause', async (request) => {
    const id = monitorIdOf(request.params);
    await monitors.pause(id);
    return view(id, false);
  });

  app.post('/v1/monitors/:id/resume', async (request) => {
    const id = monitorIdOf(request.params);
    await monitors.resume(id);
    return view(id, false);
  });

  app.delete('/v1/monitors/:id', async (request, reply) => {
    await monitors.remove(monitorIdOf(request.params));
    return reply.code(204).send();
  });

  app.put('/v1/monitors/:id/channels', async (request) => {
    const id = monitorIdOf(request.params);
    const { channels } = ChannelsBody.parse(request.body);
    const saved = await monitors.replaceSubscriptions(id, subscriptionsOf(channels));
    return { items: saved.map(presentSubscription) };
  });

  app.post('/v1/monitors/:id/checks', async (request) => {
    const id = monitorIdOf(request.params);
    const check = await checks.runNow(id);
    const [health] = await incidents.healthOf([id]);
    return { check: presentCheck(check), health: presentHealth(health) };
  });

  app.get('/v1/monitors/:id/checks', async (request) => {
    const id = monitorIdOf(request.params);
    const query = HistoryQuery.parse(request.query);
    const history = await checks.history(id, {
      limit: query.limit,
      ...(query.from === undefined ? {} : { from: query.from }),
      ...(query.to === undefined ? {} : { to: query.to }),
    });
    return { items: history.map(presentCheck) };
  });

  app.get('/v1/monitors/:id/stats', async (request) => {
    const id = monitorIdOf(request.params);
    const query = PeriodQuery.parse(request.query);
    const stats = await checks.stats(id, {
      ...(query.from === undefined ? {} : { from: query.from }),
      ...(query.to === undefined ? {} : { to: query.to }),
    });
    const incidentsOpened = await incidents.countOpenedBetween(id, stats.from, stats.to);
    return { ...stats, incidents: incidentsOpened };
  });
}
