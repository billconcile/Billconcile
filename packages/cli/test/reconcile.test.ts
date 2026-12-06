import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { aggregateLedger, parseLedger, reconcileUsage } from '../../core/src/index.js';
import { main } from '../src/cli.js';
import { fakeCatalog, KEY, metered } from '../../stripe/test/fake-catalog.js';
import type { FetchLike } from '../../stripe/src/index.js';

const dir = mkdtempSync(join(tmpdir(), 'billconcile-reconcile-'));
const write = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p, text); return p; };
const CONFIG = write('billing.yml', `version: 1
meter: { eventName: api_requests, profile: stripe }
plans:
  api: { currency: usd, usage: { type: per_unit, unitPrice: "0.05" }, stripe: { price: price_usage } }
`);
const line = (sentAt: string, id: string, customer: string, value: number, ts = 1768478400) =>
  JSON.stringify({ provider: 'stripe', sentAt, body: { event_name: 'api_requests', identifier: id, timestamp: String(ts), payload: { stripe_customer_id: customer, value: String(value) } } });
// cus_a: 1 + 2, then 2 again as a retry under a new identifier (over-billed); cus_b reuses cus_a's identifier
// (dropped); cus_c's 4 units were never sent.
const RECORDING = write('rec.jsonl', [
  line('2026-01-15T12:00:01Z', 'cus_a_r1', 'cus_a', 1),
  line('2026-01-15T12:00:02Z', 'cus_a_r2', 'cus_a', 2),
  line('2026-01-15T12:00:03Z', 'retry-uuid', 'cus_a', 2),
  line('2026-01-15T12:00:04Z', 'cus_a_r1', 'cus_b', 5),
].join('\n'));
const LEDGER = write('ledger.csv', 'customer,quantity,timestamp\ncus_a,1,2026-01-15T12:00:00Z\ncus_a,2,2026-01-15T12:00:00Z\ncus_b,5,2026-01-15T12:00:00Z\ncus_c,4,2026-01-15T12:00:00Z\n');

async function cli(args: string[], extra: Record<string, unknown> = {}) {
  let out = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { out += s; }, color: false, ...extra };
  return { code: await main(args, io), out };
}

describe('ledger parsing and comparison', () => {
  it('reads CSV and JSON Lines with common column names, and aggregates within a period', () => {
    const csv = parseLedger('customer_id,units,created_at\n"cus_a",2,2026-01-02T00:00:00Z\ncus_a,3,2026-02-02T00:00:00Z\n', 'l.csv');
    expect(aggregateLedger(csv, 'sum', { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' })).toEqual({ cus_a: '2' });
    const jsonl = parseLedger('{"customer":"c","value":1.5,"timestamp":"1767225600"}\n{"customer":"c","value":2}', 'l.jsonl');
    expect(aggregateLedger(jsonl, 'sum')).toEqual({ c: '3.5' });
    expect(aggregateLedger(jsonl, 'count')).toEqual({ c: '2' });
    expect(() => parseLedger('customer,quantity\nc,abc', 'bad.csv')).toThrow(/bad.csv: row 1: quantity "abc"/);
  });

  it('classifies missing usage, over-billing and customers billed but not in the ledger', () => {
    const r = reconcileUsage({ a: '3', b: '5', c: '4' }, { a: '5', b: '0', d: '1' });
    expect(r.lines.map((l) => [l.customer, l.status, l.difference])).toEqual([
      ['a', 'over_billed', '+2'], ['b', 'missing', '-5'], ['c', 'missing', '-4'], ['d', 'not_in_ledger', '+1'],
    ]);
    expect([r.missing, r.overBilled, r.ok]).toEqual(['9', '3', false]);
    expect(reconcileUsage({ a: '3' }, { a: '3.4' }, { tolerance: '0.5' }).ok).toBe(true);
  });
});

describe('billconcile reconcile (recording)', () => {
  it('finds leakage and over-billing, and says why each customer differs', async () => {
    const r = await cli(['reconcile', '--ledger', LEDGER, '--recording', RECORDING, '-c', CONFIG]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/cus_a\s+3\s+5\s+\+2\s+✗ over-billed/);
    expect(r.out).toMatch(/cus_b\s+5\s+0\s+-5\s+✗ missing\n\s+→ cus_a_r1 duplicate: identifier "cus_a_r1" was already used by customer cus_a/);
    expect(r.out).toMatch(/cus_c\s+4\s+0\s+-4\s+✗ missing\n\s+→ no dropped event explains it: this usage was never sent/);
    expect(r.out).toContain('Revenue leakage: 9 units in the ledger were not billed. Over-billing: 2 units');
  });

  it('exits 0 when everything reconciles', async () => {
    const ledger = write('ok.csv', 'customer,quantity\ncus_a,5\n');
    const rec = write('ok.jsonl', [line('2026-01-15T12:00:01Z', 'x1', 'cus_a', 2), line('2026-01-15T12:00:02Z', 'x2', 'cus_a', 3)].join('\n'));
    const r = await cli(['reconcile', '--ledger', ledger, '--recording', rec, '-c', CONFIG]);
    expect(r.out).toContain('Reconciled');
    expect(r.code).toBe(0);
  });
});

describe('billconcile stripe reconcile (test mode)', () => {
  const withSummaries = (usage: Record<string, number>): FetchLike => {
    const catalog = fakeCatalog([metered()]).fetch;
    return async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/event_summaries')) {
        const c = u.searchParams.get('customer')!;
        return { status: 200, text: async () => JSON.stringify({ data: usage[c] === undefined ? [] : [{ id: `s_${c}`, aggregated_value: usage[c] }], has_more: false }) };
      }
      return catalog(url, init);
    };
  };

  it('reads the meter from the linked plan, compares per customer, and only uses GET', async () => {
    const calls: string[] = [];
    const f = withSummaries({ cus_a: 3, cus_b: 0, cus_c: 4 });
    const fetch: FetchLike = async (url, init) => { calls.push(init.method); return f(url, init); };
    const r = await cli(['stripe', 'reconcile', '--ledger', LEDGER, '-c', CONFIG, '--start', '2026-01-01T00:00:00Z', '--end', '2026-02-01T00:00:00Z'],
      { env: { STRIPE_SECRET_KEY: KEY }, fetch });
    expect(r.out).toMatch(/Meter mtr_1/);
    expect(r.out).toMatch(/cus_b\s+5\s+0\s+-5\s+✗ missing/);
    expect(r.code).toBe(1);
    expect(calls.every((m) => m === 'GET')).toBe(true);
  });

  it('requires whole-minute bounds and refuses live keys', async () => {
    const bad = await cli(['stripe', 'reconcile', '--ledger', LEDGER, '--meter', 'mtr_1', '--start', '2026-01-01T00:00:30Z', '--end', '2026-02-01T00:00:00Z'],
      { env: { STRIPE_SECRET_KEY: KEY }, fetch: withSummaries({}) });
    expect(bad.code).toBe(2);
    expect(bad.out).toMatch(/whole minute/);
    const live = await cli(['stripe', 'reconcile', '--ledger', LEDGER, '--meter', 'mtr_1', '--start', '2026-01-01T00:00:00Z', '--end', '2026-02-01T00:00:00Z'],
      { env: { STRIPE_SECRET_KEY: 'sk_live_x' } });
    expect(live.code).toBe(2);
  });
});
