/**
 * @uw/delivery-engine — at-least-once delivery with retries, full-jitter backoff, attempt budgets
 * and a head-of-line-free pipeline. Storage, transports, clock and logger are injected; the
 * package has no runtime dependencies.
 */
export {
  backoffDelayMs,
  classifyHttpStatus,
  decideAfterAttempt,
  DEFAULT_RETRY_POLICY,
  type AttemptOutcome,
  type DeliveryDecision,
  type RetryPolicy,
  type SendOutcome,
} from './policy.js';
export type {
  AttemptRecord,
  AttemptResult,
  Clock,
  DeliveryQueue,
  DeliveryTransport,
  EngineLogger,
  LeasedDelivery,
} from './ports.js';
export {
  createDeliveryEngine,
  type DeliveryEngine,
  type DeliveryEngineDependencies,
  type DeliveryEngineOptions,
  type DrainStats,
} from './engine.js';
