/**
 * Domain errors. Services and repositories throw them; the single global HTTP error handler
 * (src/api/error-handler.ts) is the only place that maps them to status codes.
 */
export type AppErrorCode =
  | 'validation'
  | 'unauthenticated'
  | 'not-found'
  | 'conflict'
  | 'unprocessable'
  | 'dependency-unavailable';

export interface FieldIssue {
  path: string;
  message: string;
}

export abstract class AppError extends Error {
  abstract readonly code: AppErrorCode;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Input breaks a schema or a domain invariant. */
export class ValidationError extends AppError {
  readonly code = 'validation';

  constructor(
    message: string,
    readonly issues: readonly FieldIssue[] = [],
  ) {
    super(message);
  }
}

export class UnauthenticatedError extends AppError {
  readonly code = 'unauthenticated';
}

/** Missing *or foreign* resource: callers must not learn that someone else's id exists. */
export class NotFoundError extends AppError {
  readonly code = 'not-found';

  constructor(readonly resource: string) {
    super(`${resource} not found`);
  }
}

/** State conflict: stale version, duplicate name, operation not allowed in current state. */
export class ConflictError extends AppError {
  readonly code = 'conflict';
}

/** Well-formed request that cannot be processed, e.g. an idempotency key reused with another body. */
export class UnprocessableError extends AppError {
  readonly code = 'unprocessable';
}

/** A backing service (PostgreSQL, Redis) cannot be reached; the client should retry later. */
export class DependencyUnavailableError extends AppError {
  readonly code = 'dependency-unavailable';

  constructor(
    readonly dependency: string,
    options?: ErrorOptions,
  ) {
    super(`${dependency} is unavailable`, options);
  }
}
