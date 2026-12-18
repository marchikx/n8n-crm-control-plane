import { afterEach, describe, expect, it, vi } from 'vitest';
import { signAction } from '../src/hmacAuth.js';
import { ControlPlane, nonceTtlMs } from '../src/controlPlane.js';
import { InMemoryNonceStore } from '../src/nonceStore.js';

const SECRET = 'control-plane-secret';

function signed(nonce: string) {
  const type = 'hubspot.createContact' as const;
  const payload = { email: 'replay@example.com' };
  const timestamp = Date.now();
  return { type, payload, timestamp, nonce, signature: signAction(SECRET, type, payload, timestamp, nonce) };
}

describe('replay protection', () => {
  it('executes a captured, validly signed action only once', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'hs-1' }), { status: 201 }));
    const plane = new ControlPlane({ secret: SECRET, hubspot: { accessToken: 't', fetch: fetchMock } });
    const action = signed('n-1');

    expect((await plane.handleInboundAction(action)).success).toBe(true);
    expect(await plane.handleInboundAction(action)).toEqual({ success: false, error: 'replayed nonce' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not burn a nonce on an invalid signature', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'hs-2' }), { status: 201 }));
    const plane = new ControlPlane({ secret: SECRET, hubspot: { accessToken: 't', fetch: fetchMock } });
    const forged = { ...signed('n-2'), signature: '00'.repeat(32) };

    expect((await plane.handleInboundAction(forged)).success).toBe(false);
    expect((await plane.handleInboundAction(signed('n-2'))).success).toBe(true);
  });
});

describe('InMemoryNonceStore', () => {
  it('forgets nonces once their window has passed', () => {
    const store = new InMemoryNonceStore(1_000);
    expect(store.checkAndRemember('a', 0)).toBe(true);
    expect(store.checkAndRemember('a', 999)).toBe(false);
    expect(store.checkAndRemember('a', 1_000)).toBe(true);
  });

  it('stays bounded and fails closed when full', () => {
    const store = new InMemoryNonceStore(60_000, 2);
    expect(store.checkAndRemember('a', 0)).toBe(true);
    expect(store.checkAndRemember('b', 0)).toBe(true);
    expect(store.checkAndRemember('c', 0)).toBe(false);
    expect(store.size).toBe(2);
    expect(store.checkAndRemember('c', 60_000)).toBe(true);
  });
});

describe('replay window edges', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // validateAction accepts a timestamp from `timestamp - 60 s` up to and including `timestamp + maxAge`.
  // A nonce first used at the earliest moment must therefore still be refused at the last accepted one.
  it('refuses a replay on the last millisecond the timestamp is still accepted', async () => {
    const maxAgeMs = 300_000;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'hs-edge' }), { status: 201 }));
    const plane = new ControlPlane({ secret: SECRET, maxAgeMs, hubspot: { accessToken: 't', fetch: fetchMock } });
    const timestamp = 1_800_000_000_000;
    const type = 'hubspot.createContact' as const;
    const payload = { email: 'edge@example.com' };
    const action = { type, payload, timestamp, nonce: 'edge', signature: signAction(SECRET, type, payload, timestamp, 'edge') };

    vi.useFakeTimers();
    vi.setSystemTime(timestamp - 60_000);
    expect((await plane.handleInboundAction(action)).success).toBe(true);

    vi.setSystemTime(timestamp + maxAgeMs);
    expect(await plane.handleInboundAction(action)).toEqual({ success: false, error: 'replayed nonce' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(timestamp + maxAgeMs + 1);
    expect(await plane.handleInboundAction(action)).toEqual({ success: false, error: 'timestamp is too old' });
  });

  it('keeps a nonce one millisecond longer than the whole acceptance window', () => {
    expect(nonceTtlMs(300_000)).toBe(300_000 + 60_000 + 1);
  });
});
