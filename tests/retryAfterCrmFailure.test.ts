import { describe, expect, it, vi } from 'vitest';
import { signAction } from '../src/hmacAuth.js';
import { ControlPlane } from '../src/controlPlane.js';
import type { InboundAction } from '../src/contracts.js';

const SECRET = 'control-plane-secret';

function signed(type: InboundAction['type'], payload: Record<string, unknown>, nonce: string): InboundAction {
  const timestamp = Date.now();
  return { type, payload, timestamp, nonce, signature: signAction(SECRET, type, payload, timestamp, nonce) };
}

const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fail = (status: number) => new Response('{"message":"try later"}', { status });

/** n8n's "Retry On Fail" resends the exact same signed request, nonce included. */
async function sendTwice(plane: ControlPlane, action: InboundAction) {
  const first = await plane.handleInboundAction(action);
  const second = await plane.handleInboundAction(action);
  return { first, second };
}

describe('retry of the same signed action after a CRM failure', () => {
  it('lets a deal update through on retry after HubSpot answered 503', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(fail(503)).mockResolvedValueOnce(ok({ id: 'deal-9' }));
    const plane = new ControlPlane({ secret: SECRET, hubspot: { accessToken: 't', fetch: fetchMock } });

    const { first, second } = await sendTwice(plane, signed('hubspot.updateDeal', { dealId: 'deal-9', amount: 4990 }, 'n-503'));

    expect(first).toMatchObject({ success: false, retryable: true });
    expect(second).toMatchObject({ success: true, result: { id: 'deal-9' } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('lets a contact create through on retry after a 429, which HubSpot never applied', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(fail(429)).mockResolvedValueOnce(ok({ id: 'c-1' }, 201));
    const plane = new ControlPlane({ secret: SECRET, hubspot: { accessToken: 't', fetch: fetchMock } });

    const { first, second } = await sendTwice(plane, signed('hubspot.createContact', { email: 'a@example.com' }, 'n-429'));

    expect(first).toMatchObject({ success: false, retryable: true });
    expect(second).toMatchObject({ success: true, result: { id: 'c-1' } });
  });

  it('lets a Pipedrive deal update through on retry after the connection dropped', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(ok({ success: true, data: { id: 77 } }));
    const plane = new ControlPlane({ secret: SECRET, pipedrive: { apiToken: 't', companyDomain: 'acme', fetch: fetchMock } });

    const { first, second } = await sendTwice(plane, signed('pipedrive.updateDeal', { dealId: 77, value: 1200 }, 'n-net'));

    expect(first).toMatchObject({ success: false, retryable: true });
    expect(second.success).toBe(true);
  });

  it('keeps the nonce burned when a create may already have happened (5xx or dropped connection)', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(fail(502)).mockResolvedValueOnce(ok({ id: 'c-dup' }, 201));
    const plane = new ControlPlane({
      secret: SECRET,
      salesforce: { instanceUrl: 'https://example.my.salesforce.com', accessToken: 't', fetch: fetchMock },
    });

    const { first, second } = await sendTwice(plane, signed('salesforce.createContact', { email: 'b@example.com' }, 'n-502'));

    expect(first.success).toBe(false);
    expect(first).not.toHaveProperty('retryable', true);
    expect(second).toEqual({ success: false, error: 'replayed nonce' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('treats Salesforce REQUEST_LIMIT_EXCEEDED (sent as 403) like a 429', async () => {
    const limit = new Response('[{"message":"TotalRequests Limit exceeded.","errorCode":"REQUEST_LIMIT_EXCEEDED"}]', { status: 403 });
    const fetchMock = vi.fn().mockResolvedValueOnce(limit).mockResolvedValueOnce(ok({ id: '003XX', success: true }, 201));
    const plane = new ControlPlane({
      secret: SECRET,
      salesforce: { instanceUrl: 'https://example.my.salesforce.com', accessToken: 't', fetch: fetchMock },
    });

    const { first, second } = await sendTwice(plane, signed('salesforce.createContact', { email: 'c@example.com' }, 'n-sf-limit'));

    expect(first).toMatchObject({ success: false, retryable: true });
    expect(second.success).toBe(true);
  });

  it('keeps the nonce burned on a 4xx the CRM will repeat (bad request)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(fail(400));
    const plane = new ControlPlane({ secret: SECRET, hubspot: { accessToken: 't', fetch: fetchMock } });

    const { second } = await sendTwice(plane, signed('hubspot.updateDeal', { dealId: 'deal-1', stage: 'won' }, 'n-400'));

    expect(second).toEqual({ success: false, error: 'replayed nonce' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still refuses a captured action replayed after it succeeded', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(fail(503)).mockResolvedValue(ok({ id: 'deal-2' }));
    const plane = new ControlPlane({ secret: SECRET, hubspot: { accessToken: 't', fetch: fetchMock } });
    const action = signed('hubspot.updateDeal', { dealId: 'deal-2', amount: 10 }, 'n-replay');

    await sendTwice(plane, action);

    expect(await plane.handleInboundAction(action)).toEqual({ success: false, error: 'replayed nonce' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
