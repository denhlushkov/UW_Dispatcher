import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { ZodError } from 'zod';

import { AppError, ValidationError, type AppErrorCode, type FieldIssue } from '../shared/errors.js';
import { inRequestContext } from './context.js';

/** RFC 9457 problem details; `bpId` is added on the way out. */
interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  errors?: FieldIssue[];
}

const BY_CODE: Record<AppErrorCode, { status: number; title: string }> = {
  validation: { status: 400, title: 'Bad Request' },
  unauthenticated: { status: 401, title: 'Unauthorized' },
  'not-found': { status: 404, title: 'Not Found' },
  conflict: { status: 409, title: 'Conflict' },
  unprocessable: { status: 422, title: 'Unprocessable Content' },
  'dependency-unavailable': { status: 503, title: 'Service Unavailable' },
};

/** The one mapping from errors to HTTP. Internal details never reach the client. */
function toProblem(error: unknown): Problem {
  if (error instanceof ZodError) {
    return {
      type: 'urn:uw:problem:validation',
      title: 'Bad Request',
      status: 400,
      detail: 'request validation failed',
      errors: error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    };
  }
  if (error instanceof AppError) {
    const { status, title } = BY_CODE[error.code];
    return {
      type: `urn:uw:problem:${error.code}`,
      title,
      status,
      detail: error.message,
      ...(error instanceof ValidationError && error.issues.length > 0
        ? { errors: [...error.issues] }
        : {}),
    };
  }
  // Fastify's own client errors: malformed JSON, unsupported media type, body too large.
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
  if (
    typeof statusCode === 'number' &&
    statusCode >= 400 &&
    statusCode < 500 &&
    error instanceof Error
  ) {
    return {
      type: 'urn:uw:problem:bad-request',
      title: 'Bad Request',
      status: statusCode,
      detail: error.message,
    };
  }
  return {
    type: 'urn:uw:problem:internal',
    title: 'Internal Server Error',
    status: 500,
    detail: 'unexpected error; quote bpId when reporting it',
  };
}

/**
 * The single global error handler (no try/catch around route bodies). Client errors are
 * logged at info, server errors with the stack at error — both carry the request's bpId.
 */
export function registerErrorHandling(app: FastifyInstance, logger: FastifyBaseLogger): void {
  app.setErrorHandler((error, request, reply) =>
    inRequestContext(request, () => {
      const problem = toProblem(error);
      if (problem.status >= 500) logger.error({ err: error }, 'request failed');
      else
        logger.info(
          { status: problem.status, type: problem.type, detail: problem.detail },
          'request rejected',
        );
      if (problem.status === 503) void reply.header('retry-after', '5');
      return reply
        .code(problem.status)
        .type('application/problem+json')
        .send({ ...problem, bpId: request.id });
    }),
  );

  app.setNotFoundHandler((request, reply) =>
    reply
      .code(404)
      .type('application/problem+json')
      .send({
        type: 'urn:uw:problem:route-not-found',
        title: 'Not Found',
        status: 404,
        detail: `route ${request.method} ${request.url} does not exist`,
        bpId: request.id,
      }),
  );
}
