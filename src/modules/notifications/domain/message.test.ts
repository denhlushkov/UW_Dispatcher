import { describe, expect, it } from 'vitest';

import type { MonitorId } from '../../catalog/index.js';
import type { IncidentEvent, IncidentEventId, IncidentId } from '../../incident-engine/index.js';
import { renderText, webhookPayload, type AlertMessage } from './message.js';

function message(kind: IncidentEvent['kind'], severity: IncidentEvent['severity']): AlertMessage {
  return {
    event: {
      id: '0123456789abcdef' as IncidentEventId,
      incidentId: 'incident-1' as IncidentId,
      monitorId: 'monitor-1' as MonitorId,
      kind,
      severity,
      occurredAt: new Date('2026-11-29T10:00:00Z'),
      bpId: 'bp',
    },
    monitor: {
      id: 'monitor-1' as MonitorId,
      name: 'checkout',
      target: {
        url: 'https://shop.example.com/health',
        method: 'GET',
        expectedStatus: [200],
        timeoutMs: 1000,
      },
    },
  };
}

describe('renderText', () => {
  it.each([
    ['opened', 'down', '[OPENED] checkout is DOWN'],
    ['opened', 'degraded', '[OPENED] checkout is DEGRADED'],
    ['escalated', 'down', '[ESCALATED] checkout escalated to DOWN'],
    ['resolved', 'down', '[RESOLVED] checkout has RECOVERED'],
  ] as const)('%s/%s -> %s', (kind, severity, subject) => {
    expect(renderText(message(kind, severity)).subject).toBe(subject);
  });

  it('the text carries the URL, time, incident and a short event id (repeats are recognisable)', () => {
    expect(renderText(message('opened', 'down')).text.split('\n')).toEqual([
      '[OPENED] checkout is DOWN',
      'URL: https://shop.example.com/health',
      'Severity: down',
      'At: 2026-11-29T10:00:00.000Z',
      'Incident: incident-1',
      'Event: 01234567',
    ]);
  });
});

describe('webhookPayload (spec §6)', () => {
  it('has the event, the incident and the monitor, nothing secret', () => {
    expect(webhookPayload(message('resolved', 'degraded'))).toEqual({
      event: {
        id: '0123456789abcdef',
        kind: 'resolved',
        severity: 'degraded',
        occurredAt: '2026-11-29T10:00:00.000Z',
      },
      incident: { id: 'incident-1' },
      monitor: { id: 'monitor-1', name: 'checkout', url: 'https://shop.example.com/health' },
    });
  });
});
