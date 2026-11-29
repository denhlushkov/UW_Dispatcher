import type { AlertChannel } from '../../catalog/index.js';
import type { OutboundFetch } from '../../../platform/net/outbound-http.js';
import { renderText, type AlertMessage } from '../domain/message.js';
import type { SendOutcome } from '@uw/delivery-engine';
import type { ChannelSender } from '../ports.js';
import { notConfigured, postJson } from './http.js';

export interface EmailConfig {
  /** HTTP API of an email provider (spec §9.1); undefined disables email delivery. */
  apiUrl: string | undefined;
  apiToken: string | undefined;
  from: string;
}

export class EmailSender implements ChannelSender {
  constructor(
    private readonly config: EmailConfig,
    private readonly fetch: OutboundFetch,
  ) {}

  send(message: AlertMessage, channel: AlertChannel, idempotencyKey: string): Promise<SendOutcome> {
    if (channel.config.kind !== 'email') return Promise.resolve(notConfigured('email channel'));
    if (this.config.apiUrl === undefined) return Promise.resolve(notConfigured('email provider'));
    const { subject, text } = renderText(message);
    const body = JSON.stringify({ from: this.config.from, to: channel.config.to, subject, text });
    return postJson(this.fetch, this.config.apiUrl, body, {
      'idempotency-key': idempotencyKey,
      ...(this.config.apiToken === undefined
        ? {}
        : { authorization: `Bearer ${this.config.apiToken}` }),
    });
  }
}
