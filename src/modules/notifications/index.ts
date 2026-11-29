/**
 * notifications — turns IncidentEvent facts into deliveries per subscribed channel and
 * sends them (Telegram / Email / Webhook) with retries, backoff and idempotency keys.
 */
export type { Delivery, DeliveryAttempt, DeliveryId, DeliveryStatus } from './domain/delivery.js';
export { DELIVERY_STATUSES, idempotencyKeyOf } from './domain/delivery.js';
// The delivery engine is a library of its own (lab 5); its policy types are part of this API.
export type {
  AttemptOutcome,
  DeliveryDecision,
  RetryPolicy,
  SendOutcome,
} from '@uw/delivery-engine';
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
