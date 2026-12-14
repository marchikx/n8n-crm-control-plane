// Runs signed actions through ControlPlane against a real HubSpot account.
// Needs: npm run build, HUBSPOT_TOKEN (a service key with crm.objects.contacts.read/write only).
// Writes one JSON line per step to EVIDENCE_LOG. The token is never written anywhere.
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { ControlPlane, signAction } from '../../dist/src/index.js';

const token = process.env.HUBSPOT_TOKEN;
if (!token) throw new Error('Set HUBSPOT_TOKEN');
const log = process.env.EVIDENCE_LOG ?? `evidence/run-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;
const secret = randomUUID();
const write = (entry) => appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');

// Records each HTTP call HubSpot receives: method, path, status. No headers, no bodies.
const calls = [];
const recordingFetch = async (url, init) => {
  const res = await fetch(url, init);
  const u = new URL(url);
  calls.push({ method: init?.method ?? 'GET', path: u.pathname + u.search, status: res.status });
  return res;
};

const plane = (upsertOnConflict) =>
  new ControlPlane({ secret, hubspot: { accessToken: token, fetch: recordingFetch, upsertOnConflict } });

const signed = (type, payload, overrides = {}) => {
  const timestamp = Date.now();
  const nonce = randomUUID();
  return { type, payload, timestamp, nonce, signature: signAction(secret, type, payload, timestamp, nonce), ...overrides };
};

async function step(name, cp, action) {
  const from = calls.length;
  const result = await cp.handleInboundAction(action);
  write({ step: name, result, http: calls.slice(from) });
  return result;
}

const email = `crm-control-plane-run-${Date.now()}@example.com`;
const strict = plane(false);
const upserting = plane(true);

const create = signed('hubspot.createContact', { email, firstName: 'First', lastName: 'Run' });
const created = await step('1 create contact', strict, create);
await step('2 replay the same signed request', strict, create);
await step('3 same email again, upsert off', strict, signed('hubspot.createContact', { email, firstName: 'Second' }));
await step('4 same email again, upsert on', upserting, signed('hubspot.createContact', { email, firstName: 'Second' }));
await step('5 tampered payload', strict, { ...signed('hubspot.createContact', { email }), payload: { email: 'other@example.com' } });
await step('6 update a deal without the deals scope', strict, signed('hubspot.updateDeal', { dealId: '1', stage: 'closedwon' }));

// Read the contact back to confirm what step 4 wrote, then move it to HubSpot's recycle bin.
if (created.success) {
  const base = 'https://api.hubapi.com/crm/v3/objects/contacts/' + created.result.id;
  const headers = { Authorization: `Bearer ${token}` };
  const read = await fetch(`${base}?properties=email,firstname,lastname`, { headers });
  const body = await read.json();
  write({ step: '7 read back', http: [{ method: 'GET', status: read.status }], id: body.id, properties: { firstname: body.properties?.firstname, lastname: body.properties?.lastname, email: body.properties?.email } });
  const del = await fetch(base, { method: 'DELETE', headers });
  write({ step: '8 archive test contact', http: [{ method: 'DELETE', status: del.status }] });
}
console.log('evidence:', log);
