#!/usr/bin/env node
// Re-runs the Metronome ingest checks recorded in docs/metronome-verification.md against a Metronome SANDBOX, and
// asserts each result. Sends a handful of events (value 1-9) for one customer and measures what the usage query counts.
//
//   METRONOME_API_TOKEN=... node scripts/verify/metronome-probe.mjs [--alias mt-acme] [--metric <billable metric id>] [--event api_requests]
//
// Defaults are the sandbox fixture of 3 December 2026 (.billconcile-env/metronome/metertest.yml). The token must be a
// sandbox token: Metronome tokens do not say which they are, so this refuses to run unless the customer alias exists
// and METRONOME_SANDBOX=1 is set as your statement that it is a sandbox. The token is never printed.
// Not re-run here: late usage after an invoice finalizes (needs a billing cycle to pass; see the doc).
const TOKEN = process.env.METRONOME_API_TOKEN ?? '';
if (!TOKEN) { console.error('Set METRONOME_API_TOKEN (a sandbox token).'); process.exit(2); }
if (process.env.METRONOME_SANDBOX !== '1') { console.error('Set METRONOME_SANDBOX=1 to confirm the token is for a Metronome sandbox: this sends events.'); process.exit(2); }
const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const ALIAS = arg('alias', 'mt-acme');
const METRIC = arg('metric', 'b79dbd80-8e12-44cb-a9bd-88337c523090');
const EVENT = arg('event', 'api_requests');
const redact = (s) => String(s).split(TOKEN).join('[REDACTED]');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, body, query = {}) {
  const q = new URLSearchParams(query).toString();
  const res = await fetch(`https://api.metronome.com${path}${q ? `?${q}` : ''}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  return { status: res.status, text: redact(text), json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

const day = 86_400_000;
const midnight = (t) => new Date(Math.floor(t / day) * day).toISOString();
const now = Date.now();
const WINDOW = { starting_on: midnight(now - 2 * day), ending_before: midnight(now + day) };

const found = await api('GET', '/v1/customers', null, { ingest_alias: ALIAS, limit: '2' });
const customer = found.json?.data?.[0]?.id;
if (found.status !== 200 || !customer) { console.error(`No customer with ingest alias ${ALIAS} (HTTP ${found.status}).`); process.exit(1); }

async function usage() {
  const r = await api('POST', '/v1/usage', { ...WINDOW, window_size: 'none', customer_ids: [customer], billable_metrics: [{ id: METRIC }] });
  if (r.status !== 200) throw new Error(`usage query HTTP ${r.status}: ${r.text}`);
  return r.json.data.reduce((n, row) => n + (row.value ?? 0), 0);
}
/** Waits for the count to settle (Metronome ingests asynchronously), up to 3 minutes. */
async function settled(want) {
  let v;
  for (let i = 0; i < 36; i++) { v = await usage(); if (v === want) return v; await sleep(5000); }
  return v;
}

const tag = now.toString(36);
const ev = (id, value, ts, cust = ALIAS) => ({ transaction_id: `bc-probe-${tag}-${id}`, customer_id: cust, event_type: EVENT, timestamp: new Date(ts).toISOString(), properties: { value } });
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` (${detail})` : ''}`); };

const base = await usage();
console.log(`Metronome sandbox, customer ${ALIAS}: ${base} counted in the window before the probe.`);

const old = await api('POST', '/v1/ingest', [ev('old', 1, now - 35 * day)]);
check('An event more than 34 days old is refused (400 "more than 34 days in the past")', old.status === 400 && /34 days/.test(old.text), `HTTP ${old.status}`);

const batch = await api('POST', '/v1/ingest', [ev('batch-ok', 7, now - 3_600_000), ev('batch-old', 1, now - 35 * day)]);
check('One too-old event refuses the whole request', batch.status === 400, `HTTP ${batch.status}`);

const first = await api('POST', '/v1/ingest', [ev('dup', 5, now - 3_600_000)]);
const again = await api('POST', '/v1/ingest', [ev('dup', 9, now - 3_600_000)]);
check('The same transaction_id sent again is accepted (200)', first.status === 200 && again.status === 200, `HTTP ${first.status}, ${again.status}`);

const unknown = await api('POST', '/v1/ingest', [ev('unknown', 3, now - 3_600_000, `bc-nobody-${tag}`)]);
check('An event for an unknown customer is accepted (200), not refused', unknown.status === 200, `HTTP ${unknown.status}`);

const after = await settled(base + 5);
check('Counted: only the first value of the duplicate (5); nothing from the refused batch (its valid event included)', after === base + 5, `counted +${after - base}`);

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} of ${results.length} checks match docs/metronome-verification.md (run ${new Date().toISOString().slice(0, 10)}).`);
process.exit(failed ? 1 : 0);
