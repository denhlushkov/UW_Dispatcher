import { describe, expect, it } from 'vitest';

import { signWebhook } from './webhook.sender.js';

/**
 * FR-09. The expected value is computed with WebCrypto — an implementation independent of the
 * node:crypto call under test — the way a receiver in another stack would verify it.
 */
async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return Buffer.from(mac).toString('hex');
}

describe('signWebhook', () => {
  it('is sha256=hex(HMAC_SHA256(secret, timestamp + "." + body))', async () => {
    const body = JSON.stringify({ event: { kind: 'opened' } });
    expect(signWebhook('webhook-secret-123', '1700000000', body)).toBe(
      `sha256=${await hmacHex('webhook-secret-123', `1700000000.${body}`)}`,
    );
  });

  it('changes when the timestamp, the body or the secret changes', () => {
    const base = signWebhook('secret-aaaaaaaaaaaa', '1', '{}');
    expect(signWebhook('secret-aaaaaaaaaaaa', '2', '{}')).not.toBe(base);
    expect(signWebhook('secret-aaaaaaaaaaaa', '1', '{ }')).not.toBe(base);
    expect(signWebhook('secret-bbbbbbbbbbbb', '1', '{}')).not.toBe(base);
  });
});
