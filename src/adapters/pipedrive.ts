import { CrmHttpError } from '../errors.js';
import type { NormalizedCrmResult } from '../contracts.js';
import type { FetchFn } from './hubspot.js';

export interface PipedriveAdapterConfig {
  apiToken: string;
  companyDomain: string;
  baseUrl?: string;
  fetch?: FetchFn;
}

export interface PipedrivePersonInput {
  email: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  /** Numeric id of an existing Pipedrive organization. */
  orgId?: number;
}

export interface PipedriveDealUpdateInput {
  dealId: number | string;
  stageId?: number;
  value?: number;
  title?: string;
}

const defaultFetch: FetchFn = (...args) => globalThis.fetch(...args);

export class PipedriveAdapter {
  private readonly apiToken: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchFn;

  constructor(config: PipedriveAdapterConfig) {
    this.apiToken = config.apiToken;
    const domain = config.companyDomain.replace(/\.pipedrive\.com$/i, '');
    this.baseUrl = (
      config.baseUrl ?? `https://${domain}.pipedrive.com/api/v1`
    ).replace(/\/$/, '');
    this.fetchImpl = config.fetch ?? defaultFetch;
  }

  // Token goes in a header, not the query string, so it stays out of proxy and access logs.
  private headers(): Record<string, string> {
    return { 'Content-Type': 'application/json', 'x-api-token': this.apiToken };
  }

  mapPersonFields(input: PipedrivePersonInput): Record<string, unknown> {
    if ((input as { orgName?: unknown }).orgName !== undefined) {
      throw new Error(
        'Pipedrive persons take org_id (a number), not an organization name: pass orgId',
      );
    }
    const name = [input.firstName, input.lastName].filter(Boolean).join(' ').trim();
    const body: Record<string, unknown> = {
      email: [{ value: input.email, primary: true }],
    };
    if (name) {
      body.name = name;
    }
    if (input.phone) {
      body.phone = [{ value: input.phone, primary: true }];
    }
    if (input.orgId !== undefined) {
      body.org_id = input.orgId;
    }
    return body;
  }

  async createContact(input: PipedrivePersonInput): Promise<NormalizedCrmResult> {
    const person = this.mapPersonFields(input);
    const url = `${this.baseUrl}/persons`;
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(person),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new CrmHttpError('Pipedrive createContact', response.status, body);
    }

    const data = (await response.json()) as { data?: { id?: number } };
    const id = data.data?.id;
    if (id === undefined) {
      throw new Error('Pipedrive createContact response missing id');
    }

    return {
      provider: 'pipedrive',
      operation: 'createContact',
      id: String(id),
      status: 'ok',
    };
  }

  async updateDeal(input: PipedriveDealUpdateInput): Promise<NormalizedCrmResult> {
    const dealId = String(input.dealId);
    const body: Record<string, unknown> = {};
    if (input.stageId !== undefined) {
      body.stage_id = input.stageId;
    }
    if (input.value !== undefined) {
      body.value = input.value;
    }
    if (input.title !== undefined) {
      body.title = input.title;
    }

    const url = `${this.baseUrl}/deals/${encodeURIComponent(dealId)}`;
    const response = await this.fetchImpl(url, {
      method: 'PUT',
      headers: this.headers(),
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new CrmHttpError('Pipedrive updateDeal', response.status, text);
    }

    const data = (await response.json()) as { data?: { id?: number } };
    const id = data.data?.id ?? input.dealId;

    return {
      provider: 'pipedrive',
      operation: 'updateDeal',
      id: String(id),
      status: 'ok',
    };
  }
}
