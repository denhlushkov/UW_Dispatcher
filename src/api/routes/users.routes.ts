import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { presentUser } from '../presenters.js';
import type { ApiServices } from '../services.js';

const RegisterBody = z.strictObject({ email: z.email().max(254) });

/** SC-01. */
export function registerUserRoutes(app: FastifyInstance, { users }: ApiServices): void {
  app.post('/v1/users', { config: { public: true } }, async (request, reply) => {
    const { email } = RegisterBody.parse(request.body);
    const { user, apiKey } = await users.register(email);
    reply.code(201);
    return { ...presentUser(user), apiKey };
  });

  app.get('/v1/me', async () => presentUser(await users.me()));
}
