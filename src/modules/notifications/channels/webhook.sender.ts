import { createHmac } from 'node:crypto';

import type { AlertChannel } from '../../catalog/index.js';
import type { Clock } from '../../../platform/clock.js';
import type { OutboundFetch } from '../../../platform/net/outbound-http.js';
import { webhookPayload, type AlertMessage } from '../domain/message.js';
import type { SendOutcome } from '@uw/delivery-engine';
import type { ChannelSender } from '../ports.js';
import { notConfigured, postJson } from './http.js';

/**
 * FR-09: `X-UW-Signature: sha256=hex(HMAC_SHA256(secret, timestamp + "." + body))`. Signing the
 * timestamp lets the receiver reject replays older than its tolerance window.
 */
export function signWebhook(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

export class WebhookSender implements ChannelSender {
  constructor(
    private readonly clock: Clock,
    private readonly fetch: OutboundFetch,
  ) {}

  send(message: AlertMessage, channel: AlertChannel, idempotencyKey: string): Promise<SendOutcome> {
    if (channel.config.kind !== 'webhook') return Promise.resolve(notConfigured('webhook channel'));
    const body = JSON.stringify(webhookPayload(message));
    const timestamp = String(Math.floor(this.clock.now().getTime() / 1000));
    return postJson(this.fetch, channel.config.url, body, {
      'idempotency-key': idempotencyKey,
      'x-uw-timestamp': timestamp,
      'x-uw-signature': signWebhook(channel.config.signingSecret, timestamp, body),
    });
  }
}
