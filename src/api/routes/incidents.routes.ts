import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { MonitorId } from '../../modules/catalog/index.js';
import { INCIDENT_STATUSES, type IncidentId } from '../../modules/incident-engine/index.js';
import { presentDelivery, presentEvent, presentIncident } from '../presenters.js';
import type { ApiServices } from '../services.js';
import { IdParams, limitQuery } from './schemas.js';

const ListQuery = z.strictObject({
  status: z.enum(INCIDENT_STATUSES).optional(),
  monitorId: z.uuid().optional(),
  limit: limitQuery(200, 50),
});

/** FR-10, SC-07. */
export function registerIncidentRoutes(
  app: FastifyInstance,
  { incidents, deliveries }: ApiServices,
): void {
  app.get('/v1/incidents', async (request) => {
    const query = ListQuery.parse(request.query);
    const list = await incidents.list({
      limit: query.limit,
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.monitorId === undefined ? {} : { monitorId: query.monitorId as MonitorId }),
    });
    return { items: list.map(presentIncident) };
  });

  // Incident + events + deliveries + attempts: 5 queries regardless of the number of rows.
  app.get('/v1/incidents/:id', async (request) => {
    const { incident, events } = await incidents.get(
      IdParams.parse(request.params).id as IncidentId,
    );
    const log = await deliveries.forEvents(events.map((e) => e.id));
    return {
      ...presentIncident(incident),
      events: events.map(presentEvent),
      deliveries: log.deliveries.map((d) =>
        presentDelivery(
          d,
          log.attempts.filter((a) => a.deliveryId === d.id),
        ),
      ),
    };
  });

  app.post('/v1/incidents/:id/acknowledge', async (request) =>
    presentIncident(await incidents.acknowledge(IdParams.parse(request.params).id as IncidentId)),
  );
}
