import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { DELIVERY_STATUSES, type DeliveryId } from '../../modules/notifications/index.js';
import { presentDelivery } from '../presenters.js';
import type { ApiServices } from '../services.js';
import { IdParams, limitQuery } from './schemas.js';

const ListQuery = z.strictObject({
  status: z.enum(DELIVERY_STATUSES).optional(),
  limit: limitQuery(200, 50),
});

/** FR-10, SC-07. */
export function registerDeliveryRoutes(app: FastifyInstance, { deliveries }: ApiServices): void {
  app.get('/v1/deliveries', async (request) => {
    const query = ListQuery.parse(request.query);
    const list = await deliveries.list({
      limit: query.limit,
      ...(query.status === undefined ? {} : { status: query.status }),
    });
    return { items: list.map((d) => presentDelivery(d)) };
  });

  app.post('/v1/deliveries/:id/retry', async (request) =>
    presentDelivery(await deliveries.retry(IdParams.parse(request.params).id as DeliveryId)),
  );
}
