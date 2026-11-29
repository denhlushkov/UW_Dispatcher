/**
 * catalog — configuration owned by users: accounts, monitors, alert channels, subscriptions.
 * Upstream of every other module; depends on nothing but shared/platform.
 */
export type {
  HealthPolicy,
  HttpMethod,
  Monitor,
  MonitorId,
  MonitorSettings,
  ProbeTarget,
  UserId,
} from './domain/monitor.js';
export { HTTP_METHODS, MONITOR_LIMITS } from './domain/monitor.js';
export type {
  AlertChannel,
  ChannelConfig,
  ChannelId,
  ChannelKind,
  PublicChannelConfig,
  Severity,
  Subscription,
} from './domain/alert-channel.js';
export {
  CHANNEL_KINDS,
  MIN_SIGNING_SECRET_LENGTH,
  publicChannelConfig,
  SEVERITIES,
  severityRank,
} from './domain/alert-channel.js';
export type { User } from './domain/user.js';
export type {
  ChannelsRepository,
  MonitorChanged,
  MonitorChangedHandler,
  MonitorsRepository,
  SubscriptionInput,
  UsersRepository,
} from './ports.js';
export { currentUserId, hashApiKey } from './actor.js';
export { UsersService } from './users.service.js';
export { MonitorsService, type CreateMonitorInput, type MonitorPatch } from './monitors.service.js';
export { ChannelsService } from './channels.service.js';
export { createMemoryCatalog, type CatalogRepositories } from './memory.js';
export { createPgCatalog } from './catalog.repository.js';
