import { severityRank, type MonitorId } from '../catalog/index.js';
import type { Clock } from '../../platform/clock.js';
import type { Logger } from '../../platform/logger.js';
import type {
  ChannelDirectory,
  DeliveriesRepository,
  EventSource,
  MonitorDirectory,
  NewDelivery,
} from './ports.js';

const OUTBOX_BATCH = 100;
/** One dispatch tick drains the outbox batch after batch for at most this long (lab 5). */
const OUTBOX_DRAIN_MS = 10_000;

/**
 * SC-04: outbox events -> one delivery per (event x matching channel). A batch costs a fixed
 * number of queries — events, subscriptions of all their monitors, those channels, insert,
 * mark — instead of a query per event (the N+1 that a naive loop would have).
 */
export class DispatchService {
  constructor(
    private readonly events: EventSource,
    private readonly monitors: MonitorDirectory,
    private readonly channels: ChannelDirectory,
    private readonly deliveries: DeliveriesRepository,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  /**
   * Batch after batch until the outbox is empty (or OUTBOX_DRAIN_MS passed). One batch per tick
   * capped the fan-out at 100 events per poll interval: an incident storm waited in the outbox
   * for several ticks before the sender saw it (LS-04, defense/lab5).
   */
  async dispatchOutbox(): Promise<{ events: number; deliveries: number }> {
    const startedAt = this.clock.now().getTime();
    const total = { events: 0, deliveries: 0 };
    for (;;) {
      const batch = await this.dispatchBatch();
      total.events += batch.events;
      total.deliveries += batch.deliveries;
      if (batch.events < OUTBOX_BATCH) return total;
      if (this.clock.now().getTime() - startedAt >= OUTBOX_DRAIN_MS) return total;
    }
  }

  private async dispatchBatch(): Promise<{ events: number; deliveries: number }> {
    const pending = await this.events.pendingEvents(OUTBOX_BATCH);
    if (pending.length === 0) return { events: 0, deliveries: 0 };

    const monitorIds = [...new Set(pending.map((p) => p.event.monitorId))];
    const subscriptions = await this.monitors.subscriptionsFor(monitorIds);
    const channelIds = [...new Set(subscriptions.map((s) => s.channelId))];
    const enabled = new Set(
      (await this.channels.getMany(channelIds)).filter((c) => c.enabled).map((c) => c.id),
    );
    const byMonitor = new Map<MonitorId, typeof subscriptions>();
    for (const s of subscriptions)
      byMonitor.set(s.monitorId, [...(byMonitor.get(s.monitorId) ?? []), s]);

    const rows: NewDelivery[] = pending.flatMap(({ event, acknowledged }) => {
      // An acknowledged incident is being handled: its escalation would only be noise.
      if (event.kind === 'escalated' && acknowledged) return [];
      return (byMonitor.get(event.monitorId) ?? [])
        .filter(
          (s) =>
            enabled.has(s.channelId) && severityRank(event.severity) >= severityRank(s.minSeverity),
        )
        .map((s): NewDelivery => ({ incidentEventId: event.id, channelId: s.channelId }));
    });

    // Two transactions in two modules: a crash in between repeats createMany, which is a no-op
    // thanks to the idempotency key (spec SC-04 invariant).
    const created =
      rows.length === 0 ? 0 : await this.deliveries.createMany(rows, this.clock.now());
    await this.events.markDispatched(pending.map((p) => p.event.id));
    this.logger.info({ events: pending.length, deliveries: created }, 'outbox dispatched');
    return { events: pending.length, deliveries: created };
  }
}
