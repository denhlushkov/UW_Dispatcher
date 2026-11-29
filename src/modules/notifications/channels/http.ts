import { isBlockedTarget, type OutboundFetch } from '../../../platform/net/outbound-http.js';
import { classifyHttpStatus, type SendOutcome } from '@uw/delivery-engine';

const DEFAULT_TIMEOUT_MS = 10_000;

/** Network failure summary without the URL: Telegram URLs carry the bot token. */
function describe(error: unknown): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'timeout';
  const cause =
    error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  return typeof cause?.code === 'string' ? `network error ${cause.code}` : 'network error';
}

/**
 * POST JSON and translate the result into a SendOutcome. A network error is `retryable`: the
 * receiver may be briefly unreachable, and the idempotency key makes a repeat harmless.
 * A target refused by the SSRF guard is `fatal`: retrying cannot make the address public.
 */
export async function postJson(
  fetch: OutboundFetch,
  url: string,
  body: string,
  headers: Readonly<Record<string, string>>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<SendOutcome> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      body,
      headers: {
        'content-type': 'application/json',
        'user-agent': 'uw-dispatcher/0.3',
        ...headers,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
    const kind = classifyHttpStatus(response.status);
    return {
      kind,
      status: response.status,
      error: kind === 'success' ? null : `HTTP ${response.status}`,
    };
  } catch (error) {
    if (isBlockedTarget(error)) {
      return { kind: 'fatal', status: null, error: 'target address is not allowed' };
    }
    return { kind: 'retryable', status: null, error: describe(error) };
  }
}

export function notConfigured(what: string): SendOutcome {
  return { kind: 'fatal', status: null, error: `${what} is not configured` };
}
