# n8n-crm-control-plane

[![CI](https://github.com/marchikx/n8n-crm-control-plane/actions/workflows/ci.yml/badge.svg)](https://github.com/marchikx/n8n-crm-control-plane/actions/workflows/ci.yml) ![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)

TypeScript library that verifies HMAC-signed inbound actions from n8n (or any webhook caller) and routes them to HubSpot, Pipedrive, or Salesforce adapters with a small audit trail.

## What it is for

- **Signed webhooks** — HMAC-SHA256 over `{ type, payload, timestamp, nonce }`
- **Validated actions** — typed allowlist of CRM operations, no extra schema dependencies
- **Adapter layer** — HubSpot, Pipedrive, and Salesforce REST calls (create contact, update deal) with injectable `fetch`; failures carry the HTTP status
- **Audit hooks** — one success/failure entry per action

## Usage

```ts
import { signAction, ControlPlane } from 'n8n-crm-control-plane';

const secret = process.env.CONTROL_PLANE_SECRET!;
const type = 'hubspot.createContact';
const payload = { email: 'demo@example.com', firstName: 'Demo' };
const timestamp = Date.now();
const nonce = crypto.randomUUID();
const signature = signAction(secret, type, payload, timestamp, nonce);

const auditLog = [];
const plane = new ControlPlane({
  secret,
  auditLog,
  hubspot: { accessToken: process.env.HUBSPOT_TOKEN! },
});

const result = await plane.handleInboundAction({
  type,
  payload,
  timestamp,
  nonce,
  signature,
});
```

## Quick start

```bash
npm ci
npm run verify          # typecheck, then tests (`make verify` runs the same)
```

`npm run build` writes `dist/`; installing from git builds it for you.

## Architecture

```mermaid
flowchart LR
  N[n8n workflow] -->|signed JSON| CP[ControlPlane]
  CP --> V[validateAction + HMAC]
  V -->|hubspot.*| HS[HubSpotAdapter]
  V -->|pipedrive.*| PD[PipedriveAdapter]
  V -->|salesforce.*| SF[SalesforceAdapter]
  CP --> A[auditLog]
  HS --> R[normalized result]
  PD --> R
  SF --> R
```

## Supported actions

| Action type | Payload | What the adapter sends |
|-------------|---------|------------------------|
| `hubspot.createContact` | `email`, `firstName`, `lastName`, `phone`, `company` | `POST /crm/v3/objects/contacts`; a 409 (email exists) fails with status 409, or, with `hubspot: { upsertOnConflict: true }`, becomes `PATCH /crm/v3/objects/contacts/{email}?idProperty=email`. Opt-in, because that overwrites the existing contact's fields |
| `hubspot.updateDeal` | `dealId`, `stage`, `amount`, `name` | `PATCH /crm/v3/objects/deals/{dealId}` |
| `pipedrive.createContact` | `email`, `firstName`, `lastName`, `phone`, `orgId` (number) | `POST /persons` with `org_id`; `orgName` is refused, because Pipedrive links a person by organization id |
| `pipedrive.updateDeal` | `dealId`, `stageId`, `value`, `title` | `PUT /deals/{dealId}` |
| `salesforce.createContact` | `email`, `firstName`, `lastName`, `phone`, `accountId` | `POST /sobjects/Contact` with `AccountId`; `company` is refused, because Contact has no Company field |
| `salesforce.updateDeal` | `opportunityId`, `stageName`, `amount`, `name` | `PATCH /sobjects/Opportunity/{opportunityId}` |

The Pipedrive token travels in the `x-api-token` header, never in the URL, so it does not end up in proxy or access logs. Request shapes are pinned in `tests/crmRequestShapes.test.ts`; they are checked against the vendors' API docs, not yet against live accounts.

## Decisions and tradeoffs

| Choice | Why | Cost |
|--------|-----|------|
| JSON canonical signing | Easy to reproduce in n8n Code node | Payload key order must match `JSON.stringify` semantics |
| Timestamp window | Limits replay window | Callers need reasonable clock sync |
| Nonce memory for the same window | A captured signed request cannot be replayed inside the window either; a nonce is only burned after the signature verifies | Default store is per-process and capped at 10 000 entries (fails closed when full); multiple replicas need a shared `NonceStore` |
| Nonce released after a safe-to-retry failure | n8n's Retry On Fail resends the same signed request; a 429, or a 5xx on an update, must not turn that into `replayed nonce` | Creates that got a 5xx or no answer stay refused: the caller checks the CRM and re-signs |
| Injectable `fetch` | Tests without network | Production still needs rate limits |
| In-memory audit log | Simple hook, no setup | Persist externally for production |

## Security notes

- Use a dedicated webhook secret; rotate on compromise.
- Default validation rejects stale timestamps (5 minutes) and far-future skew.
- Signatures use constant-time comparison on hex digests.

## Tests

`npm run verify` runs them. Vitest covers valid/invalid HMAC, unknown action types, HubSpot field mapping, the request each CRM receives (HubSpot 409 and opt-in upsert, Pipedrive token header and `org_id`, Salesforce `AccountId`), replayed nonces, retries after CRM failures, and audit log success/failure.

## Run against a real HubSpot account

On 14 December 2026, [`examples/hubspot-live/run.mjs`](examples/hubspot-live/run.mjs) sent signed actions through `ControlPlane` to a free HubSpot account in the EU region. The account used a service key limited to `crm.objects.contacts.read` and `crm.objects.contacts.write`. Every call HubSpot received is recorded in [the log](examples/hubspot-live/evidence/run-2026-12-14T10-11-26-293Z.jsonl), with method, path and status but no headers.

| Step | Calls HubSpot received | Result |
|---|---|---|
| 1. Create a contact | `POST` → 201 | success, id `953799139564` |
| 2. Resend the identical signed request | none | `replayed nonce` |
| 3. Same email again, upsert off | `POST` → 409 | fails with 409 "Contact already exists"; not marked retryable |
| 4. Same email again, `upsertOnConflict: true` | `POST` → 409, then `PATCH …?idProperty=email` → 200 | success, same id `953799139564` |
| 5. Payload changed after signing | none | `invalid signature` |
| 6. `hubspot.updateDeal` without a deals scope | `PATCH` → 403 | fails with HubSpot's `MISSING_SCOPES` body |
| 7. Read the contact back | `GET` → 200 | `firstname` is "Second", the value step 4 sent |
| 8. Remove the test contact | `DELETE` → 204 | moved to HubSpot's recycle bin |

Not covered by this run: a successful deal update (the key has no deals scope), Pipedrive, Salesforce, and HubSpot rate limits (429).

To repeat it: `npm run build`, then `HUBSPOT_TOKEN=… node examples/hubspot-live/run.mjs` from `examples/hubspot-live/`.

## Failure notes

Each note covers one failure on the action path: how to reproduce it, the test, the fix, and what was left out.

- [n8n retry rejected as a replay](docs/failure-notes/retry-rejected-as-replay.md)

## License

MIT — see [LICENSE](LICENSE).
