import { lookup as dnsLookup, type LookupAddress, type LookupAllOptions } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

import { Agent, fetch as undiciFetch } from 'undici';

/**
 * Outbound HTTP for probes and channel senders, with SSRF protection (spec §9.5, audit of lab 2):
 * anyone may register a monitor or a webhook, so without it the worker would call into the
 * hosting provider's private network (databases, metadata endpoints) on their behalf.
 *
 * The check runs on the *resolved* address inside the connection's DNS lookup, so a hostname
 * that resolves to a private address later (DNS rebinding) is caught as well; IP literals in
 * the URL are checked before connecting, because Node does not resolve them.
 */
interface OutboundResponse {
  status: number;
  body: { cancel(): Promise<void> } | null;
}

interface OutboundRequest {
  method: string;
  headers?: Record<string, string>;
  body?: string;
  redirect: 'manual';
  signal: AbortSignal;
}

export type OutboundFetch = (url: string, init: OutboundRequest) => Promise<OutboundResponse>;

export class BlockedTargetError extends Error {
  readonly code = 'BLOCKED_TARGET';

  constructor(address: string) {
    super(`outbound request to a non-public address (${address}) is not allowed`);
    this.name = 'BlockedTargetError';
  }
}

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

/** True for loopback, private, link-local, CGNAT, multicast and reserved addresses. */
export function isNonPublicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped !== undefined) return isNonPublicAddress(mapped);
  const family = isIP(address);
  if (family === 0) return true; // not an address at all: refuse rather than guess
  return blocked.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/** net.connect's lookup hook: resolve as usual, refuse if any resolved address is non-public. */
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(
    hostname,
    { ...options, all: true } as LookupAllOptions,
    (error, addresses: LookupAddress[]) => {
      if (error) {
        callback(error, '', 0);
        return;
      }
      const bad = addresses.find((entry) => isNonPublicAddress(entry.address));
      if (bad) {
        callback(new BlockedTargetError(bad.address), '', 0);
        return;
      }
      if ((options as { all?: boolean }).all === true) {
        (callback as unknown as (err: null, all: LookupAddress[]) => void)(null, addresses);
        return;
      }
      const first = addresses[0];
      if (!first) {
        callback(new Error(`no address for ${hostname}`), '', 0);
        return;
      }
      callback(null, first.address, first.family);
    },
  );
};

function hostOf(url: string): string {
  return new URL(url).hostname.replace(/^\[(.*)\]$/, '$1');
}

/**
 * `allowPrivateNetworks: true` is for development and tests, whose targets live on 127.0.0.1;
 * every deployed environment (NODE_ENV=production) runs with it off.
 */
export function createOutboundFetch(options: { allowPrivateNetworks: boolean }): OutboundFetch {
  const dispatcher = options.allowPrivateNetworks
    ? new Agent()
    : new Agent({ connect: { lookup: guardedLookup } });
  return async (url, init) => {
    const host = hostOf(url);
    if (!options.allowPrivateNetworks && isIP(host) !== 0 && isNonPublicAddress(host)) {
      throw new TypeError('fetch failed', { cause: new BlockedTargetError(host) });
    }
    const response = await undiciFetch(url, { ...init, dispatcher });
    return response;
  };
}

/** Whether a fetch failure was the SSRF guard (as opposed to the target being unreachable). */
export function isBlockedTarget(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return (
    cause instanceof BlockedTargetError ||
    (cause as { code?: unknown } | undefined)?.code === 'BLOCKED_TARGET'
  );
}
