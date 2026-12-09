# n8n retry rejected as a replay

## What breaks

n8n sends a signed action, for example "set deal 9 to 4,990". The control plane checks the signature, remembers the nonce, then calls HubSpot. HubSpot answers 503. n8n's Retry On Fail sends the exact same request a few seconds later, nonce included. The control plane sees a known nonce and answers `replayed nonce`. The deal update is lost.

## How to reproduce

`tests/retryAfterCrmFailure.test.ts`. The mocked CRM fails once (503, 429, Salesforce's 403 limit, or a dropped connection), then succeeds. The test sends the same signed action twice. Before the fix the second call returned `replayed nonce`.

## Why this fix

Replay protection should stop a captured request from running twice, not stop a request that never ran. The nonce is released only when resending the identical request is safe:

- **429**, or Salesforce's 403 `REQUEST_LIMIT_EXCEEDED`: the CRM refused before doing anything. Safe for every action.
- **5xx or no answer on an update**: the change may have landed, but an update sets absolute values, so the same update twice gives the same result.
- **5xx or no answer on a create**: the contact may exist already, and Pipedrive or Salesforce would make a duplicate. The nonce stays used; the caller checks and re-signs.
- **Other 4xx and invalid actions** fail the same way every time. The nonce stays used.

The result carries `retryable: true` when the nonce was released, so the caller can answer 503 and let n8n retry. `forget` is optional on `NonceStore`; a store without it keeps the one-shot behaviour.

## Out of scope

- Deduplicating creates with a CRM-side key (HubSpot email uniqueness, Salesforce external IDs).
- A late retry of an update can overwrite a newer change made in between. Guarding that needs a version check in the CRM call.
- Two copies of a retry arriving at once on different replicas: a shared store must make `checkAndRemember` atomic.
