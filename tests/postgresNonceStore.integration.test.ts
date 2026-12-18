import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlPlane, nonceTtlMs } from '../src/controlPlane.js';
import { signAction } from '../src/hmacAuth.js';
import { PostgresNonceStore } from '../src/postgresNonceStore.js';

const url = process.env.TEST_DATABASE_URL;
const TTL = 60_000;
const SECRET = 'control-plane-secret';

describe.skipIf(!url)('PostgresNonceStore (real Postgres)', () => {
  // Two pools stand in for two replicas: separate connections, one database.
  let poolA: pg.Pool;
  let poolB: pg.Pool;
  let storeA: PostgresNonceStore;
  let storeB: PostgresNonceStore;

  beforeAll(async () => {
    poolA = new pg.Pool({ connectionString: url, max: 10 });
    poolB = new pg.Pool({ connectionString: url, max: 10 });
    storeA = new PostgresNonceStore(poolA, TTL);
    storeB = new PostgresNonceStore(poolB, TTL);
    await storeA.migrate();
    await storeA.migrate(); // idempotent
  });

  beforeEach(async () => {
    await poolA.query('TRUNCATE control_plane_nonces');
  });

  afterAll(async () => {
    await poolA?.end();
    await poolB?.end();
  });

  const count = async () => (await poolA.query('SELECT count(*)::int AS n FROM control_plane_nonces')).rows[0].n as number;

  it('lets several replicas migrate at the same moment on a fresh database', async () => {
    // CREATE TABLE IF NOT EXISTS alone races on pg_type when replicas boot together.
    try {
      for (let round = 0; round < 15; round += 1) {
        await poolA.query('DROP TABLE IF EXISTS control_plane_nonces');
        const results = await Promise.allSettled(
          Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? storeA : storeB).migrate()),
        );
        expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
      }
    } finally {
      await storeA.migrate();
    }
  });

  it('lets exactly one of many concurrent callers, on two replicas, take the same nonce', async () => {
    const now = 1_000_000;
    const results = await Promise.all(
      Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? storeA : storeB).checkAndRemember('same', now)),
    );

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await count()).toBe(1);
  });

  it('does not mix up different nonces', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => storeA.checkAndRemember(`n${i}`, 1_000)));
    expect(results.every(Boolean)).toBe(true);
    expect(await storeB.checkAndRemember('n3', 1_001)).toBe(false);
  });

  it('refuses a nonce until its TTL ends and accepts it again from that moment', async () => {
    expect(await storeA.checkAndRemember('t', 1_000)).toBe(true);
    expect(await storeB.checkAndRemember('t', 1_000 + TTL - 1)).toBe(false);
    expect(await storeB.checkAndRemember('t', 1_000 + TTL)).toBe(true);
    // The re-taken nonce is protected again for a full TTL.
    expect(await storeA.checkAndRemember('t', 1_000 + TTL + 1)).toBe(false);
  });

  it('lets exactly one concurrent caller re-take a nonce whose TTL has passed', async () => {
    await storeA.checkAndRemember('old', 0);
    const later = TTL + 5;
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? storeA : storeB).checkAndRemember('old', later)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('forget() releases a nonce on any replica, and forgetting an unknown nonce is harmless', async () => {
    expect(await storeA.checkAndRemember('f', 10)).toBe(true);
    expect(await storeB.checkAndRemember('f', 11)).toBe(false);

    await storeB.forget('f');
    await storeB.forget('never-seen');

    expect(await storeA.checkAndRemember('f', 12)).toBe(true);
  });

  it('prune() deletes expired rows only', async () => {
    await storeA.checkAndRemember('expired-1', 0);
    await storeA.checkAndRemember('expired-2', 10);
    await storeA.checkAndRemember('live', TTL);

    const removed = await storeA.prune(TTL + 10);

    expect(removed).toBe(2);
    expect(await count()).toBe(1);
    expect(await storeA.checkAndRemember('live', TTL + 11)).toBe(false);
  });

  it('still refuses a replay on the last millisecond validateAction accepts the timestamp', async () => {
    const maxAgeMs = 300_000;
    const store = new PostgresNonceStore(poolA, nonceTtlMs(maxAgeMs));
    const timestamp = 1_800_000_000_000;

    expect(await store.checkAndRemember('edge', timestamp - 60_000)).toBe(true); // earliest accepted use
    expect(await store.checkAndRemember('edge', timestamp + maxAgeMs)).toBe(false); // latest accepted use
    expect(await store.checkAndRemember('edge', timestamp + maxAgeMs + 1)).toBe(true); // past it, validateAction refuses the age anyway
  });

  it('prunes by itself as calls come in, so the table does not grow without bound', async () => {
    const pruning = new PostgresNonceStore(poolA, TTL, { pruneIntervalMs: 1_000 });
    for (let i = 0; i < 25; i += 1) {
      await pruning.checkAndRemember(`burst-${i}`, i);
    }
    expect(await count()).toBe(25);

    // A call well after every TTL has ended triggers the sweep.
    await pruning.checkAndRemember('late', 10 * TTL);

    expect(await count()).toBe(1);
  });

  it('stops one signed action from running on both replicas of a control plane', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'hs-1' }), { status: 201 }));
    const plane = (store: PostgresNonceStore) =>
      new ControlPlane({ secret: SECRET, hubspot: { accessToken: 't', fetch: fetchMock }, nonceStore: store });
    const replicaA = plane(storeA);
    const replicaB = plane(storeB);

    const type = 'hubspot.createContact' as const;
    const payload = { email: 'shared-store@example.com' };
    const timestamp = Date.now();
    const nonce = `shared-${timestamp}`;
    const action = { type, payload, timestamp, nonce, signature: signAction(SECRET, type, payload, timestamp, nonce) };

    const [first, second] = await Promise.all([replicaA.handleInboundAction(action), replicaB.handleInboundAction(action)]);

    expect([first.success, second.success].sort()).toEqual([false, true]);
    expect([first, second].find((r) => !r.success)).toEqual({ success: false, error: 'replayed nonce' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('lets a retry through after a safe-to-retry failure releases the nonce on the shared store', async () => {
    let attempt = 0;
    const fetchMock = vi.fn(async () => {
      attempt += 1;
      return attempt === 1
        ? new Response('{}', { status: 429, headers: { 'retry-after': '1' } })
        : new Response(JSON.stringify({ id: 'hs-2' }), { status: 201 });
    });
    const replicaA = new ControlPlane({ secret: SECRET, hubspot: { accessToken: 't', fetch: fetchMock }, nonceStore: storeA });
    const replicaB = new ControlPlane({ secret: SECRET, hubspot: { accessToken: 't', fetch: fetchMock }, nonceStore: storeB });

    const type = 'hubspot.createContact' as const;
    const payload = { email: 'retry-shared@example.com' };
    const timestamp = Date.now();
    const nonce = `retry-${timestamp}`;
    const action = { type, payload, timestamp, nonce, signature: signAction(SECRET, type, payload, timestamp, nonce) };

    const failed = await replicaA.handleInboundAction(action);
    expect(failed).toMatchObject({ success: false, retryable: true });
    // n8n's Retry On Fail may land on the other replica; the released nonce must work there.
    expect((await replicaB.handleInboundAction(action)).success).toBe(true);
  });
});
