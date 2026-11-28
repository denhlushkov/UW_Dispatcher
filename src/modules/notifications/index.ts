/**
 * notifications — turns IncidentEvent facts into deliveries per subscribed channel and
 * sends them (Telegram / Email / Webhook) with retries, backoff and idempotency keys.
 */
export type {
  AttemptOutcome,
  Delivery,
  DeliveryAttempt,
  DeliveryId,
  DeliveryStatus,
  RetryPolicy,
} from './domain/delivery.js';
export { DEFAULT_RETRY_POLICY, DELIVERY_STATUSES, idempotencyKeyOf } from './domain/delivery.js';
export {
  backoffDelayMs,
  classifyHttpStatus,
  decideAfterAttempt,
  type DeliveryDecision,
  type SendOutcome,
} from './domain/retry.js';
export type {
  AttemptRecord,
  ChannelDirectory,
  ChannelSender,
  DeliveriesRepository,
  EventSource,
  MonitorDirectory,
  NewDelivery,
} from './ports.js';
export { signWebhook, WebhookSender } from './channels/webhook.sender.js';
export { TelegramSender, type TelegramConfig } from './channels/telegram.sender.js';
export { EmailSender, type EmailConfig } from './channels/email.sender.js';
export { DispatchService } from './dispatch.service.js';
export { SenderService } from './sender.service.js';
export { DeliveriesService } from './deliveries.service.js';
export { createMemoryDeliveries } from './memory.js';
export { createPgDeliveries } from './deliveries.repository.js';
