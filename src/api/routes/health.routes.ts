import type { FastifyInstance } from 'fastify';

interface HealthResponse {
  status: 'ok';
  uptimeSeconds: number;
}

/** Liveness probe: answers as long as the process serves HTTP. */
export function registerHealthRoutes(app: FastifyInstance): void {
  app.get('/health', { config: { public: true } }, (): HealthResponse => ({
    status: 'ok',
    uptimeSeconds: Math.round(process.uptime()),
  }));
}
