# n8n-crm-control-plane

[![CI](https://github.com/marchikx/n8n-crm-control-plane/actions/workflows/ci.yml/badge.svg)](https://github.com/marchikx/n8n-crm-control-plane/actions/workflows/ci.yml) ![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg) [![npm](https://img.shields.io/npm/v/n8n-crm-control-plane.svg)](https://www.npmjs.com/package/n8n-crm-control-plane)

```bash
npm install n8n-crm-control-plane
```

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

## Several replicas: a shared nonce store

`InMemoryNonceStore` lives in one process. Behind a load balancer, a captured signed request that reaches a second replica passes its replay check and runs again ([`tests/replicas.test.ts`](tests/replicas.test.ts) shows it). `PostgresNonceStore` keeps nonces in one table that every replica uses.

```sql
CREATE TABLE IF NOT EXISTS control_plane_nonces (
  nonce      text   PRIMARY KEY,
  expires_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS control_plane_nonces_expires_at_idx ON control_plane_nonces (expires_at);
```

`store.migrate()` runs the same SQL (also exported as `NONCE_SCHEMA_SQL`) under an advisory lock, so replicas that boot together can all call it.

```ts
import pg from 'pg';
import { ControlPlane, PostgresNonceStore, nonceTtlMs } from 'n8n-crm-control-plane';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const maxAgeMs = 5 * 60 * 1000;
const nonceStore = new PostgresNonceStore(pool, nonceTtlMs(maxAgeMs));
await nonceStore.migrate();

const plane = new ControlPlane({ secret: process.env.CONTROL_PLANE_SECRET!, maxAgeMs, nonceStore, hubspot: { accessToken: process.env.HUBSPOT_TOKEN! } });
```

- **One atomic statement.** `checkAndRemember` is a single `INSERT … ON CONFLICT (nonce) DO UPDATE … WHERE expires_at <= $now RETURNING nonce`. A new nonce is inserted; a nonce whose window has ended is taken over; a live one returns no row, which means "replayed". There is no SELECT before the INSERT, so two replicas cannot both win. The integration test fires 60 concurrent calls from two connection pools at one nonce and requires exactly one `true`.
- **`pg` is not a dependency.** The store takes any object with `query(text, params)`, such as a `pg.Pool`, so the package pulls in no driver. `pg` is a dev dependency used by the tests only.
- **Expired rows are removed.** Every `checkAndRemember` sweeps `expires_at <= now` at most once per `pruneIntervalMs` (default 60 s); `prune(now)` does it on demand. A failed sweep goes to `onPruneError` and never fails the check, because an expired row cannot block a nonce anyway. Only requests with a valid signature reach the store, so the table holds at most the validly signed requests of one window.
- **Fail closed.** If Postgres is unreachable, `checkAndRemember` rejects, the action is not executed, and the audit log gets a `nonce store unavailable` entry. If only releasing the nonce after a retryable CRM failure fails, the CRM result is still returned, without `retryable`, because the retry would be refused.
- **Clocks.** Times come from each replica's `Date.now()`, the same clock the timestamp window uses, so replicas need NTP-synchronised clocks. `ttlMs` must cover the whole window, including the last millisecond `validateAction` still accepts; `nonceTtlMs(maxAgeMs)` gives the right value, and a shorter one reopens replay.
- **Retries.** `forget` is implemented, so n8n's Retry On Fail after a 429 works even when the retry lands on another replica.

Why not Redis: one atomic Postgres statement already gives the guarantee `SET NX PX` would, and Postgres is the database a CRM integration stack tends to have already, so this adds no second datastore. The `NonceStore` interface is two methods if you prefer to write a Redis one.

## Decisions and tradeoffs

| Choice | Why | Cost |
|--------|-----|------|
| JSON canonical signing | Easy to reproduce in n8n Code node | Payload key order must match `JSON.stringify` semantics |
| Timestamp window | Limits replay window | Callers need reasonable clock sync |
| Nonce memory for the same window | A captured signed request cannot be replayed inside the window either; a nonce is only burned after the signature verifies | Default store is per-process and capped at 10 000 entries (fails closed when full); multiple replicas use `PostgresNonceStore`, which costs one database round trip per action, plus a cleanup statement about once a minute |
| Nonce released after a safe-to-retry failure | n8n's Retry On Fail resends the same signed request; a 429, or a 5xx on an update, must not turn that into `replayed nonce` | Creates that got a 5xx or no answer stay refused: the caller checks the CRM and re-signs |
| Injectable `fetch` | Tests without network | Production still needs rate limits |
| In-memory audit log | Simple hook, no setup | Persist externally for production |

## Security notes

- Use a dedicated webhook secret; rotate on compromise.
- Default validation rejects stale timestamps (5 minutes) and far-future skew.
- Signatures use constant-time comparison on hex digests.

## Tests

`npm run verify` runs them. The Postgres tests need a database and are skipped without `TEST_DATABASE_URL`; CI runs them against Postgres 16 and fails if they were skipped. Vitest covers valid/invalid HMAC, unknown action types, HubSpot field mapping, the request each CRM receives (HubSpot 409 and opt-in upsert, Pipedrive token header and `org_id`, Salesforce `AccountId`), replayed nonces (also across replicas with a shared Postgres store), retries after CRM failures, and audit log success/failure.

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
