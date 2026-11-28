import type { Brand } from '../../../shared/brand.js';
import type { FieldIssue } from '../../../shared/errors.js';
import type { MonitorId, UserId } from './monitor.js';

export type ChannelId = Brand<string, 'ChannelId'>;

export const SEVERITIES = ['degraded', 'down'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** `down` outranks `degraded`: a channel with `minSeverity: down` ignores degraded incidents. */
export function severityRank(severity: Severity): number {
  return SEVERITIES.indexOf(severity);
}

export const CHANNEL_KINDS = ['telegram', 'email', 'webhook'] as const;

/** Channel-specific settings. Platform secrets (bot token, email API token) live in env. */
export type ChannelConfig =
  | { kind: 'telegram'; chatId: string }
  | { kind: 'email'; to: string }
  | { kind: 'webhook'; url: string; signingSecret: string };

export type ChannelKind = ChannelConfig['kind'];

export interface AlertChannel {
  id: ChannelId;
  ownerId: UserId;
  name: string;
  config: ChannelConfig;
  enabled: boolean;
  createdAt: Date;
}

/** Monitor <-> channel link: which incidents of a monitor are routed to which channel. */
export interface Subscription {
  monitorId: MonitorId;
  channelId: ChannelId;
  minSeverity: Severity;
}

export const MIN_SIGNING_SECRET_LENGTH = 16;

export function channelConfigIssues(config: ChannelConfig): FieldIssue[] {
  switch (config.kind) {
    case 'telegram':
      return /^(-?\d{1,20}|@[A-Za-z]\w{4,31})$/.test(config.chatId)
        ? []
        : [{ path: 'config.chatId', message: 'must be a numeric chat id or @channelname' }];
    case 'email':
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.to)
        ? []
        : [{ path: 'config.to', message: 'must be an email address' }];
    case 'webhook': {
      const issues: FieldIssue[] = [];
      if (
        !URL.canParse(config.url) ||
        !['http:', 'https:'].includes(new URL(config.url).protocol)
      ) {
        issues.push({ path: 'config.url', message: 'must be an absolute http(s) URL' });
      }
      if (config.signingSecret.length < MIN_SIGNING_SECRET_LENGTH) {
        issues.push({ path: 'config.signingSecret', message: 'must be at least 16 characters' });
      }
      return issues;
    }
  }
}

/** What may leave the system: secrets are never returned by the API (NFR-07). */
export type PublicChannelConfig =
  | { kind: 'telegram'; chatId: string }
  | { kind: 'email'; to: string }
  | { kind: 'webhook'; url: string; signingSecret: '[redacted]' };

export function publicChannelConfig(config: ChannelConfig): PublicChannelConfig {
  return config.kind === 'webhook' ? { ...config, signingSecret: '[redacted]' } : config;
}
