import type { NonceStore } from './nonceStore.js';

/** Minimal surface of `pg.Pool` / `pg.Client`, so this module has no runtime dependency on `pg`. */
export type Queryable = {
  query<R = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: R[]; rowCount?: number | null }>;
};

export const NONCE_TABLE = 'control_plane_nonces';

export const NONCE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ${NONCE_TABLE} (
  nonce      text   PRIMARY KEY,
  expires_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS ${NONCE_TABLE}_expires_at_idx ON ${NONCE_TABLE} (expires_at);
`;

/**
 * Taken at the start of `migrate()`. `CREATE TABLE IF NOT EXISTS` alone fails with a duplicate key on
 * pg_type when several replicas run it at the same moment. The statements below go out as one
 * simple-protocol query, so the transaction-scoped lock is held until the DDL has finished.
 */
const MIGRATE_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('${NONCE_TABLE}'));`;

/**
 * One statement decides. A new nonce is inserted. A nonce that already exists is taken over only
 * if its window has ended (`expires_at <= now`); a live one matches no row, so RETURNING is empty.
 * Concurrent callers on the same nonce queue on the row lock and re-check the WHERE against the
 * committed row, so exactly one of them gets a row back.
 */
const REMEMBER_SQL = `
INSERT INTO ${NONCE_TABLE} (nonce, expires_at)
VALUES ($1, $2)
ON CONFLICT (nonce) DO UPDATE SET expires_at = EXCLUDED.expires_at
WHERE ${NONCE_TABLE}.expires_at <= $3
RETURNING nonce
`;

const FORGET_SQL = `DELETE FROM ${NONCE_TABLE} WHERE nonce = $1`;
const PRUNE_SQL = `DELETE FROM ${NONCE_TABLE} WHERE expires_at <= $1`;

export interface PostgresNonceStoreOptions {
  /** How often `checkAndRemember` also sweeps expired rows, in ms. 0 sweeps on every call. Default 60 000. */
  pruneIntervalMs?: number;
  /** Called when a sweep fails. The check itself is not affected: expired rows never block a nonce. */
  onPruneError?: (error: unknown) => void;
}

const DEFAULT_PRUNE_INTERVAL_MS = 60_000;

/**
 * Nonce store shared by every replica that points at the same Postgres database.
 *
 * Times are epoch milliseconds taken from the caller's clock (the same clock `validateAction` uses),
 * so replicas need synchronised clocks, as the timestamp window already requires.
 * `ttlMs` must cover the whole window in which a timestamp is still accepted; use `nonceTtlMs(maxAgeMs)`.
 */
export class PostgresNonceStore implements NonceStore {
  private readonly ttlMs: number;
  private readonly pruneIntervalMs: number;
  private readonly onPruneError?: (error: unknown) => void;
  private lastPruneAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly db: Queryable,
    ttlMs: number,
    options: PostgresNonceStoreOptions = {},
  ) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError('PostgresNonceStore ttlMs must be a positive number of milliseconds');
    }
    this.ttlMs = Math.ceil(ttlMs);
    this.pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
    this.onPruneError = options.onPruneError;
  }

  /** Creates the table and index if they are missing. Safe to run on every start, also on several replicas at once. */
  async migrate(): Promise<void> {
    await this.db.query(`${MIGRATE_LOCK_SQL}${NONCE_SCHEMA_SQL}`);
  }

  async checkAndRemember(nonce: string, now: number): Promise<boolean> {
    const at = Math.floor(now);
    const { rows } = await this.db.query(REMEMBER_SQL, [nonce, at + this.ttlMs, at]);
    await this.pruneIfDue(at);
    return rows.length > 0;
  }

  async forget(nonce: string): Promise<void> {
    await this.db.query(FORGET_SQL, [nonce]);
  }

  /** Deletes rows whose window has ended and returns how many went. Also runs automatically. */
  async prune(now: number): Promise<number> {
    const result = await this.db.query(PRUNE_SQL, [Math.floor(now)]);
    return result.rowCount ?? 0;
  }

  private async pruneIfDue(now: number): Promise<void> {
    if (now - this.lastPruneAt < this.pruneIntervalMs) {
      return;
    }
    // Claim the slot first so concurrent callers do not all sweep at once.
    this.lastPruneAt = now;
    try {
      await this.prune(now);
    } catch (error) {
      this.onPruneError?.(error);
    }
  }
}
