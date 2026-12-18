import { describe, expect, it, vi } from 'vitest';
import { ControlPlane } from '../src/controlPlane.js';
import type { AuditLogEntry } from '../src/contracts.js';
import { signAction } from '../src/hmacAuth.js';
import type { NonceStore } from '../src/nonceStore.js';

const SECRET = 'control-plane-secret';

function signed(nonce: string) {
  const type = 'hubspot.createContact' as const;
  const payload = { email: 'store-failure@example.com' };
  const timestamp = Date.now();
  return { type, payload, timestamp, nonce, signature: signAction(SECRET, type, payload, timestamp, nonce) };
}

describe('a shared nonce store that fails', () => {
  it('keeps the CRM result and the audit entry when releasing the nonce fails after a 429', async () => {
    const store: NonceStore = {
      checkAndRemember: () => true,
      forget: () => Promise.reject(new Error('connection reset')),
    };
    const auditLog: AuditLogEntry[] = [];
    const fetchMock = vi.fn(async () => new Response('{}', { status: 429 }));
    const plane = new ControlPlane({ secret: SECRET, auditLog, nonceStore: store, hubspot: { accessToken: 't', fetch: fetchMock } });

    const result = await plane.handleInboundAction(signed('forget-fails'));

    // The nonce could not be released, so a retry would be refused: do not promise one.
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty('retryable');
    expect(auditLog).toHaveLength(1);
    expect(auditLog[0]).toMatchObject({ success: false });
    expect(auditLog[0]!.error).toMatch(/connection reset/);
  });

  it('writes an audit entry, runs nothing and rejects when the check itself fails', async () => {
    const store: NonceStore = { checkAndRemember: () => Promise.reject(new Error('database is down')) };
    const auditLog: AuditLogEntry[] = [];
    const fetchMock = vi.fn(async () => new Response('{}', { status: 201 }));
    const plane = new ControlPlane({ secret: SECRET, auditLog, nonceStore: store, hubspot: { accessToken: 't', fetch: fetchMock } });

    await expect(plane.handleInboundAction(signed('check-fails'))).rejects.toThrow('database is down');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(auditLog).toHaveLength(1);
    expect(auditLog[0]).toMatchObject({ success: false, actionType: 'hubspot.createContact' });
    expect(auditLog[0]!.error).toMatch(/nonce store unavailable.*database is down/);
  });
});
