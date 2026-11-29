import type { ProbeTarget } from '../catalog/index.js';
import { isBlockedTarget, type OutboundFetch } from '../../platform/net/outbound-http.js';
import type { ProbeObservation } from './domain/classify.js';
import type { ProbeErrorCode } from './domain/check-result.js';

export type ProbeExecutor = (target: ProbeTarget) => Promise<ProbeObservation>;

const TLS_CODES = /CERT|TLS|SSL|SELF_SIGNED/;

function errorCodeOf(error: unknown): Exclude<ProbeErrorCode, 'UNEXPECTED_STATUS'> {
  if (
    error instanceof DOMException &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  ) {
    return 'TIMEOUT';
  }
  if (isBlockedTarget(error)) return 'BLOCKED';
  const cause =
    error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  const code = typeof cause?.code === 'string' ? cause.code : '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NONAME') return 'DNS';
  if (TLS_CODES.test(code)) return 'TLS';
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') return 'TIMEOUT';
  return 'CONNECTION';
}

/**
 * One HTTP probe. Latency is time to response headers; the body is discarded. Redirects are
 * not followed: a 301 is a fact about the endpoint and counts only if listed as expected.
 * Network failures are *results* (an observation), not exceptions — the try/catch translates.
 * The outbound fetch is injected: deployed environments get the SSRF-guarded one.
 */
export function createHttpProbe(fetch: OutboundFetch): ProbeExecutor {
  return async (target) => {
    const startedAt = performance.now();
    const elapsed = (): number => Math.round(performance.now() - startedAt);
    try {
      const response = await fetch(target.url, {
        method: target.method,
        redirect: 'manual',
        signal: AbortSignal.timeout(target.timeoutMs),
        headers: { 'user-agent': 'uw-dispatcher-probe/0.3' },
      });
      const latencyMs = elapsed();
      await response.body?.cancel();
      return { kind: 'response', status: response.status, latencyMs };
    } catch (error) {
      return { kind: 'error', errorCode: errorCodeOf(error), latencyMs: elapsed() };
    }
  };
}
