import type { IncidentEventId } from '../incident-engine/index.js';
import type { Clock } from '../../platform/clock.js';
import type { Logger } from '../../platform/logger.js';
import { ConflictError, NotFoundError } from '../../shared/errors.js';
import type { Delivery, DeliveryAttempt, DeliveryId, DeliveryStatus } from './domain/delivery.js';
import type { ChannelDirectory, DeliveriesRepository } from './ports.js';

/** The delivery log as users see it (FR-10, SC-07). Scoped by the actor's channels. */
export class DeliveriesService {
  constructor(
    private readonly deliveries: DeliveriesRepository,
    private readonly channels: ChannelDirectory,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  async list(filter: { status?: DeliveryStatus; limit: number }): Promise<Delivery[]> {
    const channelIds = await this.channels.ownedIds();
    if (channelIds.length === 0) return [];
    return this.deliveries.list({
      channelIds,
      limit: filter.limit,
      ...(filter.status === undefined ? {} : { status: filter.status }),
    });
  }

  async retry(id: DeliveryId): Promise<Delivery> {
    const delivery = await this.deliveries.get(id);
    if (!delivery || !(await this.channels.ownedIds()).includes(delivery.channelId)) {
      throw new NotFoundError('delivery');
    }
    const retried = await this.deliveries.retryDead(id, this.clock.now());
    if (!retried)
      throw new ConflictError(
        `delivery is ${delivery.status}; only dead deliveries can be retried`,
      );
    this.logger.info({ deliveryId: id }, 'dead delivery re-queued');
    return retried;
  }

  /**
   * Internal: deliveries and their attempts for the events of one incident (already
   * access-checked by incident-engine). Two queries, whatever the number of deliveries.
   */
  async forEvents(
    eventIds: readonly IncidentEventId[],
  ): Promise<{ deliveries: Delivery[]; attempts: DeliveryAttempt[] }> {
    if (eventIds.length === 0) return { deliveries: [], attempts: [] };
    const deliveries = await this.deliveries.forEvents(eventIds);
    const attempts =
      deliveries.length === 0 ? [] : await this.deliveries.attemptsOf(deliveries.map((d) => d.id));
    return { deliveries, attempts };
  }
}
