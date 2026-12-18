import { describe, expect, it } from 'vitest';
import { PostgresNonceStore, type Queryable } from '../src/postgresNonceStore.js';

/** Records every statement so the shape of the SQL can be checked without a database. */
function recordingDb(rows: unknown[] = [{ nonce: 'n' }]) {
  const calls: { text: string; params: unknown[] }[] = [];
  const db: Queryable = {
    async query(text, params = []) {
      calls.push({ text, params });
      return { rows: rows as never[] };
    },
  };
  return { db, calls };
}

describe('PostgresNonceStore statement shape', () => {
  it('decides in one atomic INSERT … ON CONFLICT … WHERE … RETURNING, never SELECT then INSERT', async () => {
    const { db, calls } = recordingDb();
    const store = new PostgresNonceStore(db, 1_000);

    await store.checkAndRemember('abc', 5_000);

    const decision = calls[0]!;
    const sql = decision.text.replace(/\s+/g, ' ');
    expect(sql).toMatch(/^\s*INSERT INTO \S+ \(nonce, expires_at\) VALUES \(\$1, \$2\) ON CONFLICT \(nonce\) DO UPDATE/i);
    expect(sql).toMatch(/DO UPDATE SET expires_at = EXCLUDED\.expires_at WHERE \S+\.expires_at <= \$3 RETURNING nonce/i);
    expect(decision.params).toEqual(['abc', 6_000, 5_000]);
    // Nothing is read first: every other statement is the periodic DELETE sweep.
    expect(calls.some((c) => /\bSELECT\b/i.test(c.text))).toBe(false);
    expect(calls.slice(1).every((c) => /^\s*DELETE/i.test(c.text))).toBe(true);
  });

  it('reports a nonce as new only when the statement returned a row', async () => {
    const seen = new PostgresNonceStore(recordingDb([]).db, 1_000);
    const fresh = new PostgresNonceStore(recordingDb([{ nonce: 'x' }]).db, 1_000);

    expect(await seen.checkAndRemember('x', 1)).toBe(false);
    expect(await fresh.checkAndRemember('x', 1)).toBe(true);
  });

  it('rejects a TTL that would leave no replay window', () => {
    const { db } = recordingDb();
    expect(() => new PostgresNonceStore(db, 0)).toThrow(RangeError);
    expect(() => new PostgresNonceStore(db, Number.NaN)).toThrow(RangeError);
    expect(() => new PostgresNonceStore(db, -5)).toThrow(RangeError);
  });

  it('prunes expired rows at most once per interval and reports prune failures without failing the check', async () => {
    const errors: unknown[] = [];
    const calls: string[] = [];
    const db: Queryable = {
      async query(text) {
        calls.push(text.trim().split(/\s+/)[0]!.toUpperCase());
        if (/^\s*DELETE/i.test(text)) {
          throw new Error('prune boom');
        }
        return { rows: [{ nonce: 'n' }] as never[] };
      },
    };
    const store = new PostgresNonceStore(db, 1_000, {
      pruneIntervalMs: 10_000,
      onPruneError: (err) => errors.push(err),
    });

    expect(await store.checkAndRemember('a', 0)).toBe(true); // first call prunes
    expect(await store.checkAndRemember('b', 9_999)).toBe(true); // inside the interval: no prune
    expect(await store.checkAndRemember('c', 10_000)).toBe(true); // interval over: prunes again

    expect(calls.filter((c) => c === 'DELETE')).toHaveLength(2);
    expect(errors).toHaveLength(2);
    expect((errors[0] as Error).message).toBe('prune boom');
  });
});
