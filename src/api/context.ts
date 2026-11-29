import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';

import { runInContext, type ProcessContext } from '../platform/context.js';

const contexts = new WeakMap<FastifyRequest, ProcessContext>();

/** Runs `fn` inside the request's context — for hooks Fastify fires outside the async chain. */
export function inRequestContext<T>(request: FastifyRequest, fn: () => T): T {
  const context = contexts.get(request);
  return context ? runInContext(context, fn) : fn();
}

/**
 * The single root hook of HTTP business processes (adr/0007): every request gets a context
 * whose `bpId` is the request id. Handlers, services, repositories and the logger read it
 * from AsyncLocalStorage; nobody passes it as an argument.
 */
export function registerRequestContext(app: FastifyInstance, logger: FastifyBaseLogger): void {
  app.addHook('onRequest', (request, reply, done) => {
    const context: ProcessContext = { bpId: request.id, kind: 'http' };
    contexts.set(request, context);
    void reply.header('x-bp-id', context.bpId);
    runInContext(context, () => {
      logger.info({ method: request.method, url: request.url }, 'request received');
      done();
    });
  });

  // Body parsing happens in stream callbacks, which drops the async context: re-enter it.
  app.addHook('preValidation', (request, _reply, done) => {
    inRequestContext(request, done);
  });

  app.addHook('onResponse', (request, reply, done) => {
    inRequestContext(request, () => {
      logger.info(
        {
          method: request.method,
          route: request.routeOptions.url ?? null,
          statusCode: reply.statusCode,
          ms: Math.round(reply.elapsedTime),
        },
        'request completed',
      );
      done();
    });
  });
}
