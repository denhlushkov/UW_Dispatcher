import type { FastifyInstance } from 'fastify';

/** What the deployment reports about itself (lab 4): which commit runs, since when, as what. */
export interface VersionInfo {
  sha: string;
  version: string;
  startedAt: string;
  role: string;
  storage: string;
}

export interface Readiness {
  ready: boolean;
  checks: Record<string, string>;
}

/** The process' own view of whether it may take traffic. */
export interface HealthDependencies {
  version: VersionInfo;
  readiness(): Promise<Readiness>;
}

interface HealthResponse {
  status: 'ok';
  uptimeSeconds: number;
}

/**
 * - `/health`  — liveness: the process serves HTTP.
 * - `/ready`   — readiness for blue-green: the platform sends traffic to a new instance only once
 *   it returns 200 (database reachable, schema at this build's version); until then the old
 *   version keeps serving.
 * - `/version` — the deployed commit; CD waits for it to change, lab 5 tags measurements with it.
 */
export function registerHealthRoutes(app: FastifyInstance, health: HealthDependencies): void {
  app.get('/health', { config: { public: true } }, (): HealthResponse => ({
    status: 'ok',
    uptimeSeconds: Math.round(process.uptime()),
  }));

  app.get('/version', { config: { public: true } }, () => health.version);

  app.get('/ready', { config: { public: true } }, async (_request, reply) => {
    const readiness = await health.readiness();
    return reply
      .code(readiness.ready ? 200 : 503)
      .send({ status: readiness.ready ? 'ready' : 'not ready', checks: readiness.checks });
  });
}
