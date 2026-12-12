import { describe, expect, it, vi } from 'vitest';
import { HubSpotAdapter } from '../src/adapters/hubspot.js';
import { PipedriveAdapter } from '../src/adapters/pipedrive.js';
import { SalesforceAdapter } from '../src/adapters/salesforce.js';

type Call = { url: string; init?: RequestInit };

function recorder(responses: Response[]) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (!next) throw new Error('unexpected extra request');
    return next;
  });
  return { calls, fetch };
}

describe('HubSpot: a contact that already exists', () => {
  it('by default a 409 fails, so a create never overwrites someone else's fields', async () => {
    const { calls, fetch } = recorder([
      new Response(JSON.stringify({ status: 'error', category: 'CONFLICT' }), { status: 409 }),
    ]);
    const adapter = new HubSpotAdapter({ accessToken: 'pat', fetch });

    await expect(adapter.createContact({ email: 'a@b.co' })).rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(1);
  });

  it('with upsertOnConflict it patches the contact found by email', async () => {
    const { calls, fetch } = recorder([
      new Response(JSON.stringify({ status: 'error', category: 'CONFLICT' }), { status: 409 }),
      new Response(JSON.stringify({ id: 'hs-7' }), { status: 200 }),
    ]);
    const adapter = new HubSpotAdapter({ accessToken: 'pat', fetch, upsertOnConflict: true });

    const result = await adapter.createContact({ email: 'Jane@Example.com', firstName: 'Jane' });

    expect(result).toEqual({ provider: 'hubspot', operation: 'createContact', id: 'hs-7', status: 'ok' });
    expect(calls).toHaveLength(2);
    expect(calls[1].init?.method).toBe('PATCH');
    expect(calls[1].url).toBe(
      'https://api.hubapi.com/crm/v3/objects/contacts/Jane%40Example.com?idProperty=email',
    );
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({
      properties: { email: 'Jane@Example.com', firstname: 'Jane' },
    });
  });

  it('other errors still fail', async () => {
    const { fetch } = recorder([new Response('bad', { status: 400 })]);
    const adapter = new HubSpotAdapter({ accessToken: 'pat', fetch });

    await expect(adapter.createContact({ email: 'a@b.co' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('Pipedrive: token and organization', () => {
  const ok = () => new Response(JSON.stringify({ data: { id: 11 } }), { status: 201 });

  it('sends the API token in the x-api-token header, never in the URL', async () => {
    const { calls, fetch } = recorder([ok(), ok()]);
    const adapter = new PipedriveAdapter({ apiToken: 'secret-token', companyDomain: 'acme', fetch });

    await adapter.createContact({ email: 'a@b.co' });
    await adapter.updateDeal({ dealId: 5, title: 'x' });

    for (const call of calls) {
      expect(call.url).not.toContain('secret-token');
      expect(call.url).not.toContain('api_token');
      expect(new Headers(call.init?.headers).get('x-api-token')).toBe('secret-token');
    }
  });

  it('links the person by numeric organization id', async () => {
    const { calls, fetch } = recorder([ok()]);
    const adapter = new PipedriveAdapter({ apiToken: 't', companyDomain: 'acme', fetch });

    await adapter.createContact({ email: 'a@b.co', orgId: 42 });

    expect(JSON.parse(String(calls[0].init?.body)).org_id).toBe(42);
  });

  it('refuses an organization name instead of sending it as org_id', async () => {
    const { fetch } = recorder([ok()]);
    const adapter = new PipedriveAdapter({ apiToken: 't', companyDomain: 'acme', fetch });

    await expect(
      adapter.createContact({ email: 'a@b.co', orgName: 'Acme Ltd' } as never),
    ).rejects.toThrow(/orgId/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('Salesforce: Contact has no Company field', () => {
  const adapter = () =>
    new SalesforceAdapter({ accessToken: 't', instanceUrl: 'https://acme.my.salesforce.com', fetch: vi.fn() });

  it('links the contact to an account by AccountId', () => {
    const fields = adapter().mapContactFields({ email: 'a@b.co', lastName: 'Doe', accountId: '001xx000003DGb2' });

    expect(fields).toEqual({ Email: 'a@b.co', LastName: 'Doe', AccountId: '001xx000003DGb2' });
  });

  it('refuses a company name, which Salesforce would reject as INVALID_FIELD', () => {
    expect(() => adapter().mapContactFields({ email: 'a@b.co', company: 'Acme' } as never)).toThrow(/accountId/);
  });
});
