import type { Monitor } from '../../catalog/index.js';
import type { IncidentEvent } from '../../incident-engine/index.js';

/** Everything a channel needs to render one notification. */
export interface AlertMessage {
  event: IncidentEvent;
  monitor: Pick<Monitor, 'id' | 'name' | 'target'>;
}

const HEADLINES: Record<IncidentEvent['kind'], (severity: string) => string> = {
  opened: (severity) => (severity === 'down' ? 'is DOWN' : 'is DEGRADED'),
  escalated: () => 'escalated to DOWN',
  resolved: () => 'has RECOVERED',
};

export function renderText(message: AlertMessage): { subject: string; text: string } {
  const { event, monitor } = message;
  const subject = `[${event.kind.toUpperCase()}] ${monitor.name} ${HEADLINES[event.kind](event.severity)}`;
  const text = [
    subject,
    `URL: ${monitor.target.url}`,
    `Severity: ${event.severity}`,
    `At: ${event.occurredAt.toISOString()}`,
    `Incident: ${event.incidentId}`,
    // Short event id: a repeated Telegram/email message (no idempotency there) is recognisable.
    `Event: ${event.id.slice(0, 8)}`,
  ].join('\n');
  return { subject, text };
}

/** Body of a webhook delivery (spec §6). */
export function webhookPayload(message: AlertMessage): Record<string, unknown> {
  const { event, monitor } = message;
  return {
    event: {
      id: event.id,
      kind: event.kind,
      severity: event.severity,
      occurredAt: event.occurredAt.toISOString(),
    },
    incident: { id: event.incidentId },
    monitor: { id: monitor.id, name: monitor.name, url: monitor.target.url },
  };
}
