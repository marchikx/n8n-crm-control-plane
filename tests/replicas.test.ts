import { describe, expect, it, vi } from 'vitest';
import { ControlPlane } from '../src/controlPlane.js';
import { signAction } from '../src/hmacAuth.js';
import { InMemoryNonceStore } from '../src/nonceStore.js';

const SECRET = 'control-plane-secret';

function signedAction() {
  const type = 'hubspot.createContact' as const;
  const payload = { email: 'replicas@example.com' };
  const timestamp = Date.now();
  const nonce = 'one-nonce-for-both-replicas';
  return { type, payload, timestamp, nonce, signature: signAction(SECRET, type, payload, timestamp, nonce) };
}

function replica(fetchMock: typeof fetch) {
  return new ControlPlane({
    secret: SECRET,
    hubspot: { accessToken: 't', fetch: fetchMock },
    // Each replica gets its own default in-memory store, as two pods behind a load balancer would.
    nonceStore: new InMemoryNonceStore(360_000),
  });
}

describe('replay protection across replicas', () => {
  // Reproduces the reviewer's finding: the in-memory store is per process, so a captured signed
  // request that reaches a second replica is executed again. This test pins the limitation and is
  // the reason a shared store exists; tests/postgresNonceStore.integration.test.ts shows the fix.
  it('lets the same signed action run once per replica when each has its own InMemoryNonceStore', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'hs-1' }), { status: 201 }));
    const replicaA = replica(fetchMock);
    const replicaB = replica(fetchMock);
    const action = signedAction();

    expect((await replicaA.handleInboundAction(action)).success).toBe(true);
    expect((await replicaB.handleInboundAction(action)).success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('still refuses the second delivery on the same replica', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'hs-2' }), { status: 201 }));
    const replicaA = replica(fetchMock);
    const action = signedAction();

    expect((await replicaA.handleInboundAction(action)).success).toBe(true);
    expect(await replicaA.handleInboundAction(action)).toEqual({ success: false, error: 'replayed nonce' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
