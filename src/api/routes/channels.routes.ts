import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import {
  MIN_SIGNING_SECRET_LENGTH,
  type ChannelConfig,
  type ChannelId,
} from '../../modules/catalog/index.js';
import { presentChannel } from '../presenters.js';
import type { ApiServices } from '../services.js';
import { HttpUrl, IdParams } from './schemas.js';

const Name = z.string().trim().min(1).max(100);

const CreateBody = z.discriminatedUnion('kind', [
  z.strictObject({
    name: Name,
    kind: z.literal('telegram'),
    config: z.strictObject({ chatId: z.string().min(1).max(64) }),
  }),
  z.strictObject({
    name: Name,
    kind: z.literal('email'),
    config: z.strictObject({ to: z.email().max(254) }),
  }),
  z.strictObject({
    name: Name,
    kind: z.literal('webhook'),
    config: z.strictObject({
      url: HttpUrl,
      signingSecret: z.string().min(MIN_SIGNING_SECRET_LENGTH).max(256),
    }),
  }),
]);

/** FR-07. Secrets are accepted but never returned (presenter masks them). */
export function registerChannelRoutes(app: FastifyInstance, { channels }: ApiServices): void {
  app.get('/v1/channels', async () => ({ items: (await channels.list()).map(presentChannel) }));

  app.post('/v1/channels', { config: { idempotent: true } }, async (request, reply) => {
    const body = CreateBody.parse(request.body);
    const config = { kind: body.kind, ...body.config } as ChannelConfig;
    const channel = await channels.create(body.name, config);
    reply.code(201);
    return presentChannel(channel);
  });

  app.delete('/v1/channels/:id', async (request, reply) => {
    await channels.remove(IdParams.parse(request.params).id as ChannelId);
    return reply.code(204).send();
  });
}
