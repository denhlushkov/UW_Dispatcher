import { randomUUID } from 'node:crypto';

import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';

import { registerAuth } from './auth.js';
import { registerRequestContext } from './context.js';
import { registerErrorHandling } from './error-handler.js';
import { registerIdempotency } from './idempotency.js';
import { registerChannelRoutes } from './routes/channels.routes.js';
import { registerDeliveryRoutes } from './routes/deliveries.routes.js';
import { registerHealthRoutes, type HealthDependencies } from './routes/health.routes.js';
import { registerIncidentRoutes } from './routes/incidents.routes.js';
import { registerMonitorRoutes } from './routes/monitors.routes.js';
import { registerUserRoutes } from './routes/users.routes.js';
import type { IdempotencyStore } from '../platform/idempotency/store.js';
import type { ApiServices } from './services.js';

interface ApiDependencies {
  logger: FastifyBaseLogger;
  services: ApiServices;
  idempotency: IdempotencyStore;
  health: HealthDependencies;
}

/**
 * HTTP transport. Hook order matters: the context hook opens the business process, then auth
 * puts the initiating user into it, then routes run; errors from any of them reach the one
 * global error handler.
 */
export function buildServer({
  logger,
  services,
  idempotency,
  health,
}: ApiDependencies): FastifyInstance {
  const app = Fastify({
    loggerInstance: logger,
    genReqId: () => randomUUID(),
    // Request logs are written by the context hook so that they carry bpId like every other line.
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 64 * 1024,
  });
  registerRequestContext(app, logger);
  registerAuth(app, services.users);
  registerErrorHandling(app, logger);
  registerIdempotency(app, idempotency, logger);

  registerHealthRoutes(app, health);
  registerUserRoutes(app, services);
  registerMonitorRoutes(app, services);
  registerChannelRoutes(app, services);
  registerIncidentRoutes(app, services);
  registerDeliveryRoutes(app, services);
  return app;
}
