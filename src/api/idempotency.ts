import { createHash } from 'node:crypto';

import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';

import { requireActorId } from '../platform/context.js';
import type { IdempotencyStore } from '../platform/idempotency/store.js';
import { ConflictError, UnprocessableError, ValidationError } from '../shared/errors.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** POST that honours the `Idempotency-Key` header (SC-10). */
    idempotent?: boolean;
  }
}

interface Claim {
  ownerId: string;
  key: string;
}

const claims = new WeakMap<FastifyRequest, Claim>();

function fingerprint(request: FastifyRequest): string {
  return createHash('sha256')
    .update(
      `${request.method} ${request.routeOptions.url ?? request.url}\n${JSON.stringify(request.body ?? null)}`,
    )
    .digest('hex');
}

/**
 * SC-10 on the HTTP edge: a retried POST with the same key gets the stored response instead of
 * creating a second resource. 2xx/4xx are stored (they are deterministic); after a 5xx the key
 * is released so the client can try again.
 */
export function registerIdempotency(
  app: FastifyInstance,
  store: IdempotencyStore,
  logger: FastifyBaseLogger,
): void {
  app.addHook('preHandler', async (request, reply) => {
    if (request.routeOptions.config.idempotent !== true) return;
    const header = request.headers['idempotency-key'];
    if (header === undefined) return;
    if (typeof header !== 'string' || header.length === 0 || header.length > 255) {
      throw new ValidationError('invalid Idempotency-Key', [
        { path: 'headers.idempotency-key', message: 'must be 1-255 characters' },
      ]);
    }
    const ownerId = requireActorId();
    const claim = await store.claim(ownerId, header, fingerprint(request), new Date());
    switch (claim.state) {
      case 'claimed':
        claims.set(request, { ownerId, key: header });
        return;
      case 'in_progress':
        throw new ConflictError('a request with this Idempotency-Key is still in progress');
      case 'mismatch':
        throw new UnprocessableError('Idempotency-Key was already used with a different request');
      case 'completed':
        logger.info({ idempotencyKey: header, statusCode: claim.statusCode }, 'idempotent replay');
        // Returning the reply from an async hook ends the request here (Fastify contract).
        return reply.code(claim.statusCode).header('idempotent-replayed', 'true').send(claim.body);
    }
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const claim = claims.get(request);
    if (!claim) return payload;
    claims.delete(request);
    try {
      if (reply.statusCode >= 500) await store.release(claim.ownerId, claim.key);
      else
        await store.complete(
          claim.ownerId,
          claim.key,
          reply.statusCode,
          JSON.parse(String(payload)),
        );
    } catch (error) {
      // The response itself is ready; a lost write only means the key frees itself after 60 s.
      logger.warn({ err: error, idempotencyKey: claim.key }, 'idempotency key not finalised');
    }
    return payload;
  });
}
