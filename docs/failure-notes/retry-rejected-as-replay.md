# n8n retry rejected as a replay

## What breaks

n8n sends a signed action, for example "set deal 9 to 4,990". The control plane checks the signature, remembers the nonce, then calls HubSpot. HubSpot answers 503. n8n's Retry On Fail sends the exact same request a few seconds later, same nonce included. The control plane sees a known nonce and answers `replayed nonce`. The deal update is lost.

## How to reproduce

`tests/retryAfterCrmFailure.test.ts`. The mocked CRM fails once (503, 429, or a dropped connection), then succeeds. The test sends the same signed action twice. Before the fix the second call returned `replayed nonce`.

## Why this fix

Replay protection should stop a captured request from running twice, not stop a request that never ran. So the nonce is released only when resending the identical request is safe:

- **429**: the CRM refused before doing anything. Safe for every action.
- **5xx or no answer on an update**: the change may already have landed, but updates set absolute values, so applying one twice gives the same result.
- **5xx or no answer on a create**: the contact may exist already. Pipedrive and Salesforce would create a duplicate, so the nonce stays used. The caller has to check and re-sign.
- **Other 4xx and invalid actions** fail the same way every time; the nonce stays used.

The result carries `retryable: true` when the nonce was released, so the HTTP layer can answer 503 instead of 400. `forget` is optional on `NonceStore`; a custom store without it keeps the old one-shot behaviour.

## Out of scope

- Deduplicating creates with a CRM-side key (HubSpot email uniqueness, Salesforce external IDs).
- Two copies of a retry arriving at the same moment on different replicas: the shared store must make `checkAndRemember` atomic.
