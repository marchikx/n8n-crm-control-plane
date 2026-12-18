import type { AuditLogEntry, InboundAction, NormalizedCrmResult } from './contracts.js';
import { validateAction } from './contracts.js';
import { HubSpotAdapter, type HubSpotAdapterConfig } from './adapters/hubspot.js';
import { PipedriveAdapter, type PipedriveAdapterConfig } from './adapters/pipedrive.js';
import { SalesforceAdapter, type SalesforceAdapterConfig } from './adapters/salesforce.js';
import { InMemoryNonceStore, type NonceStore } from './nonceStore.js';
import { CrmHttpError, InvalidActionError } from './errors.js';

export interface ControlPlaneConfig {
  secret: string;
  hubspot?: HubSpotAdapterConfig;
  pipedrive?: PipedriveAdapterConfig;
  salesforce?: SalesforceAdapterConfig;
  auditLog?: AuditLogEntry[];
  maxAgeMs?: number;
  /** Defaults to an in-memory store; behind multiple replicas pass a shared one, e.g. `PostgresNonceStore`. */
  nonceStore?: NonceStore;
}

const DEFAULT_MAX_AGE_MS = 5 * 60 * 1000;
const FUTURE_SKEW_MS = 60 * 1000;

/**
 * How long a nonce must be remembered: the whole window in which its timestamp is still accepted.
 * `validateAction` accepts a timestamp from `timestamp - skew` up to and including `timestamp + maxAge`,
 * so a nonce first used at the earliest moment has to outlive the latest one: the extra millisecond.
 * Pass the same `maxAgeMs` you give `ControlPlane` when you build a shared `NonceStore`.
 */
export function nonceTtlMs(maxAgeMs: number = DEFAULT_MAX_AGE_MS): number {
  return maxAgeMs + FUTURE_SKEW_MS + 1;
}

export type HandleInboundResult =
  | { success: true; result: NormalizedCrmResult }
  | { success: false; error: string; retryable?: true };

const UPDATE_ACTIONS = new Set<InboundAction['type']>([
  'hubspot.updateDeal',
  'pipedrive.updateDeal',
  'salesforce.updateDeal',
]);

/**
 * May the caller resend the identical signed request?
 * - 429 (or Salesforce's 403 REQUEST_LIMIT_EXCEEDED): the CRM refused before doing anything.
 * - 5xx or no answer: the change may or may not have landed. Updates set absolute values, so
 *   applying one twice is harmless; a create could make a duplicate, so it stays refused.
 * - Other 4xx and invalid actions fail the same way every time.
 */
function safeToRetry(type: InboundAction['type'], err: unknown): boolean {
  if (err instanceof InvalidActionError) return false;
  if (err instanceof CrmHttpError) {
    if (err.rateLimited) return true;
    return err.status >= 500 && UPDATE_ACTIONS.has(type);
  }
  return UPDATE_ACTIONS.has(type);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function appendAudit(
  log: AuditLogEntry[] | undefined,
  entry: AuditLogEntry,
): void {
  if (log) {
    log.push(entry);
  }
}

function readString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' ? value : undefined;
}

function readNumber(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export class ControlPlane {
  private readonly secret: string;
  private readonly maxAgeMs?: number;
  private readonly auditLog?: AuditLogEntry[];
  private readonly hubspot?: HubSpotAdapter;
  private readonly pipedrive?: PipedriveAdapter;
  private readonly salesforce?: SalesforceAdapter;
  private readonly nonceStore: NonceStore;

  constructor(config: ControlPlaneConfig) {
    this.secret = config.secret;
    this.maxAgeMs = config.maxAgeMs;
    this.auditLog = config.auditLog;
    // A nonce must be remembered for the whole window in which its timestamp is still accepted.
    this.nonceStore = config.nonceStore ?? new InMemoryNonceStore(nonceTtlMs(config.maxAgeMs));
    if (config.hubspot) {
      this.hubspot = new HubSpotAdapter(config.hubspot);
    }
    if (config.pipedrive) {
      this.pipedrive = new PipedriveAdapter(config.pipedrive);
    }
    if (config.salesforce) {
      this.salesforce = new SalesforceAdapter(config.salesforce);
    }
  }

  getAuditLog(): readonly AuditLogEntry[] {
    return this.auditLog ?? [];
  }

  async handleInboundAction(raw: InboundAction): Promise<HandleInboundResult> {
    // One reading for the timestamp window and for the nonce: two reads could straddle a millisecond.
    const now = Date.now();
    const validated = validateAction(raw, {
      secret: this.secret,
      maxAgeMs: this.maxAgeMs,
      now,
    });

    if (!validated.ok) {
      appendAudit(this.auditLog, {
        at: new Date().toISOString(),
        actionType: raw.type,
        success: false,
        error: validated.error,
      });
      return { success: false, error: validated.error };
    }

    const action = validated.action;

    let fresh: boolean;
    try {
      fresh = await this.nonceStore.checkAndRemember(action.nonce, now);
    } catch (err) {
      // A shared store can be unreachable. Fail closed (nothing runs), but leave a trace in the audit log.
      appendAudit(this.auditLog, {
        at: new Date().toISOString(),
        actionType: action.type,
        success: false,
        error: `nonce store unavailable: ${errorMessage(err)}`,
      });
      throw err;
    }
    if (!fresh) {
      appendAudit(this.auditLog, {
        at: new Date().toISOString(),
        actionType: action.type,
        success: false,
        error: 'replayed nonce',
      });
      return { success: false, error: 'replayed nonce' };
    }

    try {
      const result = await this.routeAction(action);
      appendAudit(this.auditLog, {
        at: new Date().toISOString(),
        actionType: action.type,
        success: true,
        result,
      });
      return { success: true, result };
    } catch (err) {
      const message = errorMessage(err);
      // Release the nonce only when the identical retry is safe, so n8n's Retry On Fail can deliver it.
      let retryable = safeToRetry(action.type, err) && this.nonceStore.forget !== undefined;
      let auditError = message;
      if (retryable) {
        try {
          await this.nonceStore.forget?.(action.nonce);
        } catch (forgetErr) {
          // The nonce stays burned, so a retry would be refused: do not promise one, and keep the CRM result.
          retryable = false;
          auditError = `${message} (nonce not released: ${errorMessage(forgetErr)})`;
        }
      }
      appendAudit(this.auditLog, {
        at: new Date().toISOString(),
        actionType: action.type,
        success: false,
        error: auditError,
      });
      return retryable ? { success: false, error: message, retryable: true } : { success: false, error: message };
    }
  }

  private async routeAction(action: InboundAction): Promise<NormalizedCrmResult> {
    const { type, payload } = action;

    switch (type) {
      case 'hubspot.createContact': {
        if (!this.hubspot) {
          throw new InvalidActionError('HubSpot adapter is not configured');
        }
        const email = readString(payload, 'email');
        if (!email) {
          throw new InvalidActionError('payload.email is required');
        }
        return this.hubspot.createContact({
          email,
          firstName: readString(payload, 'firstName'),
          lastName: readString(payload, 'lastName'),
          phone: readString(payload, 'phone'),
          company: readString(payload, 'company'),
        });
      }
      case 'hubspot.updateDeal': {
        if (!this.hubspot) {
          throw new InvalidActionError('HubSpot adapter is not configured');
        }
        const dealId = readString(payload, 'dealId');
        if (!dealId) {
          throw new InvalidActionError('payload.dealId is required');
        }
        return this.hubspot.updateDeal({
          dealId,
          stage: readString(payload, 'stage'),
          amount: readNumber(payload, 'amount'),
          name: readString(payload, 'name'),
        });
      }
      case 'pipedrive.createContact': {
        if (!this.pipedrive) {
          throw new InvalidActionError('Pipedrive adapter is not configured');
        }
        const email = readString(payload, 'email');
        if (!email) {
          throw new InvalidActionError('payload.email is required');
        }
        if (payload.orgName !== undefined) {
          throw new InvalidActionError('payload.orgName is not supported: pass payload.orgId (number)');
        }
        return this.pipedrive.createContact({
          email,
          firstName: readString(payload, 'firstName'),
          lastName: readString(payload, 'lastName'),
          phone: readString(payload, 'phone'),
          orgId: readNumber(payload, 'orgId'),
        });
      }
      case 'pipedrive.updateDeal': {
        if (!this.pipedrive) {
          throw new InvalidActionError('Pipedrive adapter is not configured');
        }
        const dealId = payload.dealId;
        if (dealId === undefined || dealId === null) {
          throw new InvalidActionError('payload.dealId is required');
        }
        const stageId = readNumber(payload, 'stageId');
        return this.pipedrive.updateDeal({
          dealId: typeof dealId === 'number' || typeof dealId === 'string' ? dealId : String(dealId),
          stageId,
          value: readNumber(payload, 'value'),
          title: readString(payload, 'title'),
        });
      }
      case 'salesforce.createContact': {
        if (!this.salesforce) {
          throw new InvalidActionError('Salesforce adapter is not configured');
        }
        const email = readString(payload, 'email');
        if (!email) {
          throw new InvalidActionError('payload.email is required');
        }
        if (payload.company !== undefined) {
          throw new InvalidActionError('payload.company is not supported: pass payload.accountId');
        }
        return this.salesforce.createContact({
          email,
          firstName: readString(payload, 'firstName'),
          lastName: readString(payload, 'lastName'),
          phone: readString(payload, 'phone'),
          accountId: readString(payload, 'accountId'),
        });
      }
      case 'salesforce.updateDeal': {
        if (!this.salesforce) {
          throw new InvalidActionError('Salesforce adapter is not configured');
        }
        const opportunityId = readString(payload, 'opportunityId');
        if (!opportunityId) {
          throw new InvalidActionError('payload.opportunityId is required');
        }
        return this.salesforce.updateDeal({
          opportunityId,
          stageName: readString(payload, 'stageName'),
          amount: readNumber(payload, 'amount'),
          name: readString(payload, 'name'),
        });
      }
      default: {
        const exhaustive: never = type;
        throw new InvalidActionError(`unsupported action: ${exhaustive as string}`);
      }
    }
  }
}

const sharedNonceStore = new InMemoryNonceStore(nonceTtlMs());

/** Stateless helper; nonces are shared across calls unless `config.nonceStore` is provided. */
export async function handleInboundAction(
  raw: InboundAction,
  config: ControlPlaneConfig,
): Promise<HandleInboundResult> {
  const plane = new ControlPlane({ nonceStore: sharedNonceStore, ...config });
  return plane.handleInboundAction(raw);
}
