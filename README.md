# n8n-crm-control-plane

[![CI](https://github.com/marchikx/n8n-crm-control-plane/actions/workflows/ci.yml/badge.svg)](https://github.com/marchikx/n8n-crm-control-plane/actions/workflows/ci.yml) ![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)

TypeScript library that verifies HMAC-signed inbound actions from n8n (or any webhook caller) and routes them to HubSpot, Pipedrive, or Salesforce adapters with a small audit trail.

## What it is for

- **Signed webhooks** — HMAC-SHA256 over `{ type, payload, timestamp, nonce }`
- **Validated actions** — typed allowlist of CRM operations, no extra schema dependencies
- **Adapter layer** — HubSpot, Pipedrive, and Salesforce REST calls (create contact, update deal) with injectable `fetch`; failures carry the HTTP status
- **Audit hooks** — one success/failure entry per action

## Demo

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
npm install
npm run verify
```

Emitted JavaScript:

```bash
npm run build
```

Or:

```bash
make verify
```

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

| Action type | Adapter method |
|-------------|----------------|
| `hubspot.createContact` | Create contact with mapped properties |
| `hubspot.updateDeal` | Patch deal by `dealId` |
| `pipedrive.createContact` | Create person |
| `pipedrive.updateDeal` | Update deal |
| `salesforce.createContact` | REST create Contact |
| `salesforce.updateDeal` | REST patch Opportunity |

## Decisions and tradeoffs

| Choice | Why | Cost |
|--------|-----|------|
| JSON canonical signing | Easy to reproduce in n8n Code node | Payload key order must match `JSON.stringify` semantics |
| Timestamp window | Limits replay window | Callers need reasonable clock sync |
| Nonce memory for the same window | A captured signed request cannot be replayed inside the window either; a nonce is only burned after the signature verifies | Default store is per-process and capped at 10 000 entries (fails closed when full); multiple replicas need a shared `NonceStore` |
| Nonce released after a safe-to-retry failure | n8n's Retry On Fail resends the same signed request; a 429, or a 5xx on an update, must not turn that into `replayed nonce` | Creates that got a 5xx or no answer stay refused: the caller checks the CRM and re-signs |
| Injectable `fetch` | Tests without network | Production still needs rate limits |
| In-memory audit log | Simple hook for demos | Persist externally for production |

## Security notes

- Use a dedicated webhook secret; rotate on compromise.
- Default validation rejects stale timestamps (5 minutes) and far-future skew.
- Signatures use constant-time comparison on hex digests.

## Tests

```bash
npm test
```

Vitest covers valid/invalid HMAC, unknown action types, HubSpot field mapping, replayed nonces, retries after CRM failures, and audit log success/failure.

## Failure notes

Each note covers one failure on the action path: how to reproduce it, the test, the fix, and what was left out.

- [n8n retry rejected as a replay](docs/failure-notes/retry-rejected-as-replay.md)

## License

MIT — see [LICENSE](LICENSE).

## Hire note

If you are hiring for n8n integrations, CRM webhooks, or TypeScript control planes and want libraries that ship with tests and CI, reach out via the GitHub profile linked from this repository.
