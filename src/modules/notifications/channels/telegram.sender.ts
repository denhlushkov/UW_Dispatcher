import type { AlertChannel } from '../../catalog/index.js';
import type { OutboundFetch } from '../../../platform/net/outbound-http.js';
import { renderText, type AlertMessage } from '../domain/message.js';
import type { SendOutcome } from '@uw/delivery-engine';
import type { ChannelSender } from '../ports.js';
import { notConfigured, postJson } from './http.js';

export interface TelegramConfig {
  /** One platform bot (spec §9.2). Without it every Telegram delivery is dead at once. */
  botToken: string | undefined;
  apiUrl: string;
}

/** Bot API `sendMessage`. Telegram has no idempotency header: duplicates are possible (adr/0003). */
export class TelegramSender implements ChannelSender {
  constructor(
    private readonly config: TelegramConfig,
    private readonly fetch: OutboundFetch,
  ) {}

  send(message: AlertMessage, channel: AlertChannel): Promise<SendOutcome> {
    if (channel.config.kind !== 'telegram')
      return Promise.resolve(notConfigured('telegram channel'));
    if (this.config.botToken === undefined) return Promise.resolve(notConfigured('telegram bot'));
    const body = JSON.stringify({
      chat_id: channel.config.chatId,
      text: renderText(message).text,
      disable_web_page_preview: true,
    });
    return postJson(
      this.fetch,
      `${this.config.apiUrl}/bot${this.config.botToken}/sendMessage`,
      body,
      {},
    );
  }
}
