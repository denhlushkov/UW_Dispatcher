import { describe, expect, it } from 'vitest';

import { BlockedTargetError, isBlockedTarget, isNonPublicAddress } from './outbound-http.js';

/** The SSRF guard's address policy (lab 4): what a monitor or webhook may never reach. */
describe('isNonPublicAddress', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '100.64.0.1', // CGNAT
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1', // IPv4-mapped loopback
    '::ffff:10.0.0.1',
    'not-an-ip',
  ])('%s is refused', (address) => {
    expect(isNonPublicAddress(address)).toBe(true);
  });

  it.each([
    '1.1.1.1',
    '8.8.8.8',
    '172.15.255.255',
    '172.32.0.1',
    '100.63.255.255',
    '2606:4700::1111',
    '::ffff:1.1.1.1',
  ])('%s is public', (address) => {
    expect(isNonPublicAddress(address)).toBe(false);
  });
});

describe('isBlockedTarget', () => {
  it('recognises the guard in the cause of a fetch failure, and nothing else', () => {
    expect(
      isBlockedTarget(new TypeError('fetch failed', { cause: new BlockedTargetError('10.0.0.1') })),
    ).toBe(true);
    expect(
      isBlockedTarget(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })),
    ).toBe(false);
    expect(isBlockedTarget('nope')).toBe(false);
  });
});
