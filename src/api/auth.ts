import type { FastifyInstance } from 'fastify';

import { setActor } from '../platform/context.js';
import { UnauthenticatedError } from '../shared/errors.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Route needs no API key (registration, health). */
    public?: boolean;
  }
}

export interface Authenticator {
  authenticate(apiKey: string): Promise<string | null>;
}

const BEARER = /^Bearer\s+(\S+)$/i;

/**
 * FR-01: `Authorization: Bearer <apiKey>`. The user id goes into the business-process context
 * (initiating user), so services read it from there instead of receiving it from routes.
 */
export function registerAuth(app: FastifyInstance, authenticator: Authenticator): void {
  app.addHook('onRequest', async (request) => {
    // Unknown routes have no url and fall through to the 404 handler.
    if (request.routeOptions.config.public === true || request.routeOptions.url === undefined)
      return;
    const apiKey = BEARER.exec(request.headers.authorization ?? '')?.[1];
    const userId = apiKey === undefined ? null : await authenticator.authenticate(apiKey);
    if (userId === null) throw new UnauthenticatedError('missing or invalid API key');
    setActor(userId);
  });
}
