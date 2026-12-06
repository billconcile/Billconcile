/**
 * Several meters on Metronome, shaped like the sandbox check of 3 December 2026 (docs/metronome-verification.md):
 * API requests (metric REQ, sums `value`, 10¢) and output tokens (metric TOK, sums `tokens`, 0.2¢), one plan each,
 * `dimension: { key: event_name }`. One token event was never sent. December's invoice is a DRAFT; November's,
 * FINALIZED, ends where December starts and is not part of the run.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const CUST = '6410b767-5e62-43ff-b8aa-e5d2ca386f0e';
const REQ = 'b79dbd80-8e12-44cb-a9bd-88337c523090';
const TOK = 'cde97f98-6d14-4b04-9f43-2e1d7890980e';
const P_REQ = '0ddfb2f4-9c7d-403b-9051-3361ebe6bcf3';
const P_TOK = 'f0a300c2-35b9-4a95-863a-9fb1e06bcc75';
const USD = { id: 'c', name: 'USD (cents)' };

function fake() {
  const calls: string[] = [];
  const fetch = async (url: string, init: { method: string; body?: string }) => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}`);
    const body = (() => {
      if (u.pathname === '/v1/customers') return { data: [{ id: CUST }], next_page: null };
      if (u.pathname === `/v1/billable-metrics/${REQ}`) return { data: { id: REQ, aggregation_type: 'sum', aggregation_key: 'value', event_type_filter: { in_values: ['api_requests'] } } };
      if (u.pathname === `/v1/billable-metrics/${TOK}`) return { data: { id: TOK, aggregation_type: 'sum', aggregation_key: 'tokens', event_type_filter: { in_values: ['api_tokens'] } } };
      if (u.pathname === '/v1/usage') {
        const metric = (JSON.parse(init.body ?? '{}') as { billable_metrics?: { id: string }[] }).billable_metrics?.[0]?.id;
        return { data: [{ customer_id: CUST, billable_metric_id: metric, value: metric === TOK ? 5000 : 60 }], next_page: null };
      }
      if (u.pathname === `/v1/customers/${CUST}/invoices`) {
        return { data: [
          { id: 'inv-nov', customer_id: CUST, status: 'FINALIZED', type: 'USAGE', total: 0, credit_type: USD, start_timestamp: '2026-11-01T00:00:00+00:00', end_timestamp: '2026-12-01T00:00:00+00:00', line_items: [{ name: 'API requests', type: 'usage', product_id: P_REQ, quantity: 0, total: 0, credit_type: USD }] },
          { id: 'inv-dec', customer_id: CUST, status: 'DRAFT', type: 'USAGE', total: 1600, credit_type: USD, start_timestamp: '2026-12-01T00:00:00+00:00', end_timestamp: '2027-01-01T00:00:00+00:00', line_items: [
            { name: 'API requests', type: 'usage', product_id: P_REQ, quantity: 60, total: 600, credit_type: USD },
            { name: 'mt-output-tokens', type: 'usage', product_id: P_TOK, quantity: 5000, total: 1000, credit_type: USD },
          ] },
        ], next_page: null };
      }
      return undefined;
    })();
    return body === undefined ? { status: 404, text: async () => '{"message":"not found"}' } : { status: 200, text: async () => JSON.stringify(body) };
  };
  return { calls, fetch };
}

describe('several meters on Metronome (dimension by event_name, one billable metric per plan)', () => {
  it('reads each metric, takes each event type\'s quantity from its own metric, and confirms the lost token event fixable before the close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'billconcile-metronome-multi-'));
    writeFileSync(join(dir, 'ledger.csv'), 'id,customer,event_name,quantity,timestamp\nmt-dec,mt-acme,api_requests,50,2026-12-02T12:00:00Z\nmt-req-9,mt-acme,api_requests,10,2026-12-03T04:17:51Z\nmt-tok-1,mt-acme,api_tokens,5000,2026-12-03T04:16:51Z\nmt-tok-lost,mt-acme,api_tokens,1000,2026-12-02T09:00:00Z\n');
    writeFileSync(join(dir, 'sent.jsonl'), [
      { provider: 'metronome', sentAt: '2026-12-03T03:51:00Z', body: [{ transaction_id: 'mt-dec', customer_id: 'mt-acme', event_type: 'api_requests', timestamp: '2026-12-02T12:00:00Z', properties: { value: 50 } }] },
      { provider: 'metronome', sentAt: '2026-12-03T04:37:00Z', body: [{ transaction_id: 'mt-tok-1', customer_id: 'mt-acme', event_type: 'api_tokens', timestamp: '2026-12-03T04:16:51Z', properties: { tokens: 5000 } }, { transaction_id: 'mt-req-9', customer_id: 'mt-acme', event_type: 'api_requests', timestamp: '2026-12-03T04:17:51Z', properties: { value: 10 } }] },
    ].map((x) => JSON.stringify(x)).join('\n'));
    writeFileSync(join(dir, 'billconcile.yml'), `version: 1
meter: { eventName: api_requests, profile: metronome }
dimension: { key: event_name, plans: { api_requests: requests, api_tokens: tokens } }
plans:
  requests: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" }, metronome: { billableMetric: ${REQ}, product: ${P_REQ} } }
  tokens: { currency: usd, usage: { type: per_unit, unitPrice: "0.002" }, metronome: { billableMetric: ${TOK}, product: ${P_TOK} } }
assure: { ledger: ledger.csv, period: this-month, recording: sent.jsonl, usage: metronome, invoices: metronome, allowLiveRead: true, failOn: never }
`);
    const { calls, fetch } = fake();
    let out = '';
    const io = { stdout: (s: string) => { out += s; }, stderr: () => {}, color: false, now: () => new Date('2026-12-03T05:00:00Z'), env: { METRONOME_API_TOKEN: 'tok' }, metronomeFetch: fetch };
    expect(await main(['assure', '-c', join(dir, 'billconcile.yml'), '--json'], io)).toBe(0);
    const r = JSON.parse(out) as { discrepancies: { confidence: string; cause: string; customer: string; dimension?: { value: string }; impact: { amountMinor: number }; recovery: { action: string } }[]; warnings: string[]; close: { state: string } };
    expect(r.discrepancies).toEqual([expect.objectContaining({ confidence: 'confirmed', cause: 'never_sent', dimension: { key: 'event_name', value: 'api_tokens' }, impact: expect.objectContaining({ amountMinor: 200 }), recovery: expect.objectContaining({ action: 'resend' }) })]);
    expect(r.close.state).toBe('period_open'); // a DRAFT invoice is not a closed one
    expect(r.warnings.join('\n')).not.toMatch(/several plans|counted as 1 each|inv-nov/);
    expect(calls).toContain(`GET /v1/billable-metrics/${TOK}`);
    expect(calls.every((c) => c.startsWith('GET ') || c === 'POST /v1/usage')).toBe(true);
  });
});
