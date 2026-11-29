/**
 * SC-10: replay protection for non-idempotent POSTs. The store knows nothing about HTTP routes
 * or business data — it keeps (owner, key) -> request fingerprint and the final response.
 */
export type IdempotencyClaim =
  | { state: 'claimed' }
  | { state: 'in_progress' }
  | { state: 'mismatch' }
  | { state: 'completed'; statusCode: number; body: unknown };

export interface IdempotencyStore {
  /** Claims the key for this request, or reports what the earlier request with it did. */
  claim(ownerId: string, key: string, requestHash: string, now: Date): Promise<IdempotencyClaim>;
  complete(ownerId: string, key: string, statusCode: number, body: unknown): Promise<void>;
  /** Frees the key after a server error, so the client may retry. */
  release(ownerId: string, key: string): Promise<void>;
}

/** Completed responses are replayed this long. */
export const IDEMPOTENCY_TTL_MS = 24 * 3_600_000;
/** An `in_progress` claim older than this belonged to a crashed request and is taken over. */
export const IDEMPOTENCY_STALE_MS = 60_000;
