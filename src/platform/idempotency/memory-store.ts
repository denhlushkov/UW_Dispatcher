import { defer } from '../../shared/defer.js';
import {
  IDEMPOTENCY_STALE_MS,
  IDEMPOTENCY_TTL_MS,
  type IdempotencyClaim,
  type IdempotencyStore,
} from './store.js';

interface Entry {
  requestHash: string;
  createdAt: number;
  response: { statusCode: number; body: unknown } | null;
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, Entry>();

  claim(ownerId: string, key: string, requestHash: string, now: Date): Promise<IdempotencyClaim> {
    return defer((): IdempotencyClaim => {
      const id = `${ownerId}\u0000${key}`;
      const entry = this.entries.get(id);
      const expired = entry !== undefined && now.getTime() - entry.createdAt > IDEMPOTENCY_TTL_MS;
      const stale =
        entry?.response === null && now.getTime() - entry.createdAt > IDEMPOTENCY_STALE_MS;
      if (entry === undefined || expired || stale) {
        this.entries.set(id, { requestHash, createdAt: now.getTime(), response: null });
        return { state: 'claimed' };
      }
      if (entry.requestHash !== requestHash) return { state: 'mismatch' };
      if (entry.response === null) return { state: 'in_progress' };
      return { state: 'completed', ...structuredClone(entry.response) };
    });
  }

  complete(ownerId: string, key: string, statusCode: number, body: unknown): Promise<void> {
    return defer(() => {
      const entry = this.entries.get(`${ownerId}\u0000${key}`);
      if (entry) entry.response = { statusCode, body: structuredClone(body) };
    });
  }

  release(ownerId: string, key: string): Promise<void> {
    return defer(() => {
      this.entries.delete(`${ownerId}\u0000${key}`);
    });
  }
}
