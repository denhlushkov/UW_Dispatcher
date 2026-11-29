import postgres from 'postgres';

import { DependencyUnavailableError } from '../../shared/errors.js';
import type { Logger } from '../logger.js';

/** The tagged template a repository writes SQL with — the pool's or a transaction's. */
export type SqlTag = postgres.ISql;
export type PgError = postgres.PostgresError;

/** Anything a repository can run a statement on: the pool or an open transaction. */
export interface Queryable {
  query<T>(name: string, run: (sql: SqlTag) => Promise<T>): Promise<T>;
}

const RETRYABLE_TX_CODES = new Set(['40001', '40P01']); // serialization_failure, deadlock_detected
const MAX_TX_ATTEMPTS = 3;
const CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'CONNECT_TIMEOUT',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
]);

export function isPgError(error: unknown): error is PgError {
  return error instanceof postgres.PostgresError;
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}

/** Lost connection or a server that refuses work -> 503 for the client, retry later. */
function isUnavailable(error: unknown): boolean {
  const code = codeOf(error);
  // 08xxx connection exception, 57P0x admin/crash shutdown, 53300 too many connections
  return CONNECTION_CODES.has(code) || /^(08|57P0)/.test(code) || code === '53300';
}

/** Rows affected or returned: the driver's `count` (an INSERT without RETURNING is `[]`). */
function rowCount(result: unknown): number | null {
  const count = (result as { count?: unknown } | null)?.count;
  if (typeof count === 'number') return count;
  return Array.isArray(result) ? result.length : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Thin wrapper over the postgres.js pool (adr/0006). It adds what every query needs and no
 * repository should repeat: a log line per operation with its result (the logger mixin adds
 * bpId, adr/0007), translation of connection failures, and retries of transactions that lost
 * a serialization race. SQL itself stays in repositories.
 */
export class Database implements Queryable {
  private constructor(
    private readonly sql: postgres.Sql,
    private readonly logger: Logger,
  ) {}

  /** Explicit pool initialisation: the process must not start if the database is unreachable. */
  static async connect(url: string, poolMax: number, logger: Logger): Promise<Database> {
    const sql = postgres(url, {
      max: poolMax,
      idle_timeout: 30,
      connect_timeout: 5,
      onnotice: () => undefined,
    });
    const db = new Database(sql, logger);
    const [row] = await db.query('pool.ping', (q) => q<{ now: Date }[]>`select now() as now`);
    logger.info({ serverTime: row?.now, poolMax }, 'database pool ready');
    return db;
  }

  query<T>(name: string, run: (sql: SqlTag) => Promise<T>): Promise<T> {
    return this.execute(name, () => run(this.sql));
  }

  /**
   * One transaction around `run`. Statements inside are logged one by one; the whole
   * transaction is retried (as a unit) on 40001/40P01, so `run` must not have side effects
   * outside the database.
   */
  async transaction<T>(name: string, run: (tx: Queryable) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.execute(name, () =>
          this.sql.begin((sql) => run(new Transaction(sql, this.logger, name))),
        );
      } catch (error) {
        if (!RETRYABLE_TX_CODES.has(codeOf(error)) || attempt >= MAX_TX_ATTEMPTS) throw error;
        this.logger.warn({ db: name, attempt, code: codeOf(error) }, 'db transaction retried');
        await sleep(10 * attempt + Math.random() * 20);
      }
    }
  }

  /**
   * A dedicated connection for work that must not run inside a transaction and needs
   * session state: `CREATE INDEX CONCURRENTLY`, session advisory locks, `SET statement_timeout`.
   */
  async session<T>(name: string, run: (session: Queryable) => Promise<T>): Promise<T> {
    const reserved = await this.execute(`${name}.reserve`, () => this.sql.reserve());
    try {
      return await run(new Transaction(reserved, this.logger, name));
    } finally {
      reserved.release();
    }
  }

  close(): Promise<void> {
    return this.sql.end({ timeout: 5 });
  }

  private async execute<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const startedAt = performance.now();
    try {
      const result = await fn();
      this.logger.debug(
        { db: name, rows: rowCount(result), ms: Math.round(performance.now() - startedAt) },
        'db ok',
      );
      return result;
    } catch (error) {
      const ms = Math.round(performance.now() - startedAt);
      if (isUnavailable(error)) {
        this.logger.error({ db: name, ms, err: error }, 'db unavailable');
        throw new DependencyUnavailableError('postgres', { cause: error });
      }
      this.logger.warn({ db: name, ms, code: codeOf(error), err: error }, 'db failed');
      throw error;
    }
  }
}

/** Statements inside one transaction or session; each is logged as `<scope>.<statement>`. */
class Transaction implements Queryable {
  constructor(
    private readonly sql: postgres.TransactionSql | postgres.ReservedSql,
    private readonly logger: Logger,
    private readonly name: string,
  ) {}

  async query<T>(name: string, run: (sql: SqlTag) => Promise<T>): Promise<T> {
    const startedAt = performance.now();
    const result = await run(this.sql);
    this.logger.debug(
      {
        db: `${this.name}.${name}`,
        rows: rowCount(result),
        ms: Math.round(performance.now() - startedAt),
      },
      'db ok',
    );
    return result;
  }
}
