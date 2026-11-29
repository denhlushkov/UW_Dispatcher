import type postgres from 'postgres';

import type { Database } from '../db/database.js';
import {
  IDEMPOTENCY_STALE_MS,
  IDEMPOTENCY_TTL_MS,
  type IdempotencyClaim,
  type IdempotencyStore,
} from './store.js';

interface KeyRow {
  request_hash: string;
  status: 'in_progress' | 'completed';
  status_code: number | null;
  response: unknown;
}

/** idempotency_keys (spec §4.3). The claim is one upsert, so two racing requests cannot both win. */
export class PgIdempotencyStore implements IdempotencyStore {
  constructor(private readonly db: Database) {}

  async claim(
    ownerId: string,
    key: string,
    requestHash: string,
    now: Date,
  ): Promise<IdempotencyClaim> {
    const expiresAt = new Date(now.getTime() + IDEMPOTENCY_TTL_MS);
    const staleBefore = new Date(now.getTime() - IDEMPOTENCY_STALE_MS);
    const claimed = await this.db.query(
      'idempotency.claim',
      (sql) => sql`
        insert into idempotency_keys (owner_id, key, request_hash, status, created_at, expires_at)
        values (${ownerId}, ${key}, ${requestHash}, 'in_progress', ${now}, ${expiresAt})
        on conflict (owner_id, key) do update set
          request_hash = excluded.request_hash, status = 'in_progress', status_code = null,
          response = null, created_at = excluded.created_at, expires_at = excluded.expires_at
        where idempotency_keys.expires_at < ${now}
           or (idempotency_keys.status = 'in_progress' and idempotency_keys.created_at < ${staleBefore})`,
    );
    if (claimed.count === 1) return { state: 'claimed' };

    const [row] = await this.db.query(
      'idempotency.read',
      (sql) => sql<KeyRow[]>`
        select request_hash, status, status_code, response from idempotency_keys
        where owner_id = ${ownerId} and key = ${key}`,
    );
    if (!row) return { state: 'in_progress' };
    if (row.request_hash !== requestHash) return { state: 'mismatch' };
    if (row.status === 'in_progress' || row.status_code === null) return { state: 'in_progress' };
    return { state: 'completed', statusCode: row.status_code, body: row.response };
  }

  async complete(ownerId: string, key: string, statusCode: number, body: unknown): Promise<void> {
    await this.db.query(
      'idempotency.complete',
      (sql) => sql`
        update idempotency_keys set status = 'completed', status_code = ${statusCode},
          response = ${sql.json(body as postgres.JSONValue)}
        where owner_id = ${ownerId} and key = ${key}`,
    );
  }

  async release(ownerId: string, key: string): Promise<void> {
    await this.db.query(
      'idempotency.release',
      (sql) => sql`delete from idempotency_keys where owner_id = ${ownerId} and key = ${key}`,
    );
  }
}
