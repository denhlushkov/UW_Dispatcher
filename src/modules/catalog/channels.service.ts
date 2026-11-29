import type { Logger } from '../../platform/logger.js';
import { NotFoundError, ValidationError } from '../../shared/errors.js';
import { currentUserId } from './actor.js';
import {
  channelConfigIssues,
  type AlertChannel,
  type ChannelConfig,
  type ChannelId,
} from './domain/alert-channel.js';
import type { ChannelsRepository } from './ports.js';

/** Alert channels (FR-07). User-facing methods are scoped to the current actor. */
export class ChannelsService {
  constructor(
    private readonly channels: ChannelsRepository,
    private readonly logger: Logger,
  ) {}

  async create(name: string, config: ChannelConfig): Promise<AlertChannel> {
    const issues = channelConfigIssues(config);
    if (name.trim().length === 0 || name.length > 100) {
      issues.push({ path: 'name', message: 'must be 1-100 characters' });
    }
    if (issues.length > 0) throw new ValidationError('invalid channel', issues);
    const channel = await this.channels.create(currentUserId(), name.trim(), config);
    this.logger.info({ channelId: channel.id, kind: config.kind }, 'channel created');
    return channel;
  }

  list(): Promise<AlertChannel[]> {
    return this.channels.listByOwner(currentUserId());
  }

  async remove(id: ChannelId): Promise<void> {
    if (!(await this.channels.softDelete(currentUserId(), id))) throw new NotFoundError('channel');
    this.logger.info({ channelId: id }, 'channel deleted');
  }

  /** Ids of the actor's channels: notifications scopes the delivery log by them. */
  ownedIds(): Promise<ChannelId[]> {
    return this.channels.listIdsByOwner(currentUserId());
  }

  // ---------- internal API (notifications) ----------

  getMany(ids: readonly ChannelId[]): Promise<AlertChannel[]> {
    return ids.length === 0 ? Promise.resolve([]) : this.channels.getMany(ids);
  }
}
