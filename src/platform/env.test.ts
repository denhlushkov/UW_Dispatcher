import { describe, expect, it } from 'vitest';

import { loadEnv } from './env.js';

describe('loadEnv', () => {
  it('applies defaults for an empty environment', () => {
    expect(loadEnv({})).toMatchObject({
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      HTTP_HOST: '127.0.0.1',
      HTTP_PORT: 3000,
    });
  });

  it('coerces the port from a string', () => {
    expect(loadEnv({ HTTP_PORT: '8080' }).HTTP_PORT).toBe(8080);
  });

  it.each([['-1'], ['65536'], ['abc'], ['3.5']])('fails fast on invalid port %s', (port) => {
    expect(() => loadEnv({ HTTP_PORT: port })).toThrow(/Invalid environment configuration/);
  });

  it('prefixes a bare DEMO_API_KEY secret, as Render generateValue makes one', () => {
    const secret = 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg==';
    expect(loadEnv({ DEMO_API_KEY: secret }).DEMO_API_KEY).toBe(`uwk_${secret}`);
  });

  it('keeps a DEMO_API_KEY that already has the uwk_ prefix', () => {
    const key = 'uwk_0123456789abcdefghijklmnop';
    expect(loadEnv({ DEMO_API_KEY: key }).DEMO_API_KEY).toBe(key);
  });

  it.each([['short-secret'], ['uwk_0123456789abcdef']])(
    'fails fast on a too short DEMO_API_KEY %s',
    (key) => {
      expect(() => loadEnv({ DEMO_API_KEY: key })).toThrow(/DEMO_API_KEY/);
    },
  );

  it('rejects an unknown log level instead of silently defaulting', () => {
    expect(() => loadEnv({ LOG_LEVEL: 'verbose' })).toThrow(/LOG_LEVEL/);
  });
});
