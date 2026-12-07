import { describe, expect, it } from 'vitest';
import { fetchOrbInvoices, fetchOrbUsage, orbClient } from '../src/index.js';
import { fakeApi } from './fake.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const KEY = 'orb_key_456';
const day = (d: string, q: number) => ({ quantity: q, timeframe_start: `2026-01-${d}T00:00:00+00:00`, timeframe_end: `2026-01-${String(Number(d) + 1).padStart(2, '0')}T00:00:00+00:00` });
const line = (id: string, type: 'usage_price' | 'fixed_price', subtotal: string, quantity: number, adjustments: unknown[] = []) => ({
  id, name: id, quantity, subtotal, amount: subtotal, adjusted_subtotal: subtotal, start_date: '2026-01-01T00:00:00+00:00', end_date: '2026-02-01T00:00:00+00:00', grouping: null, adjustments,
  price: { id: `p_${id}`, price_type: type, billable_metric: type === 'usage_price' ? { id: 'bm_tokens' } : null },
});

const api = fakeApi({
  '/subscriptions': (q) => ({ data: q.get('external_customer_id[]') === 'acme' ? [{ id: 'sub_1', status: 'active' }] : [], pagination_metadata: { has_more: false, next_cursor: null } }),
  '/subscriptions/sub_1/usage': () => ({ data: [{ billable_metric: { id: 'bm_tokens', name: 'Tokens' }, view_mode: 'periodic', usage: [day('03', 1000.5), day('04', 2000), { quantity: 9, timeframe_start: '2025-12-31T00:00:00+00:00', timeframe_end: '2026-01-01T00:00:00+00:00' }] }] }),
  '/invoices': (q) => q.get('cursor') === 'page2'
    ? { data: [{ id: 'inv_2', invoice_number: 'ORB-2', currency: 'USD', status: 'issued', invoice_source: 'subscription', line_items: [line('frac', 'usage_price', '0.005', 1)] }], pagination_metadata: { has_more: false, next_cursor: null } }
    : { data: [{ id: 'inv_1', invoice_number: 'ORB-1', currency: 'USD', status: 'paid', invoice_source: 'subscription', line_items: [
      line('usage', 'usage_price', '30.01', 3000.5, [{ adjustment_type: 'amount_discount', amount: '-5.00' }, { adjustment_type: 'minimum', amount: '19.99' }]),
      line('base', 'fixed_price', '49.00', 1),
    ] }], pagination_metadata: { has_more: true, next_cursor: 'page2' } },
}, KEY);
const client = () => orbClient(KEY, { fetch: api.fetch, allowLiveRead: true });

describe('Orb reader', () => {
  it('sums daily usage inside the period, reading quantities as decimals', async () => {
    const r = await fetchOrbUsage(client(), 'bm_tokens', ['acme', 'ghost'], JAN);
    // No subscription is unknown, not zero: a wrong customer ID must not read as total loss.
    expect(r.totals).toEqual({ acme: '3000.5' });
    expect(r.unread).toEqual({ ghost: 'no Orb subscription' });
    expect(r.warnings).toEqual(['ghost has no Orb subscription: their usage is not compared (check the customer ID; if it is right, nothing bills their usage).']);
    const q = api.calls.find((c) => c.path.endsWith('/usage'))!.query;
    expect([q.get('billable_metric_id'), q.get('granularity'), q.get('view_mode')]).toEqual(['bm_tokens', 'day', 'periodic']);
  });

  it('reads invoices across pages, in minor units, with discounts and minimums, and skips one it cannot price exactly', async () => {
    const r = await fetchOrbInvoices(client(), ['acme'], JAN, [{ plan: 'pro', billableMetric: 'bm_tokens' }]);
    expect(r.invoices.map((i) => i.id)).toEqual(['ORB-1']);
    expect(r.invoices[0]!.lines.map((l) => [l.kind, l.quantity, l.amountMinor])).toEqual([
      ['usage', '3000.5', 3001], ['discount', undefined, -500], ['minimum', undefined, 1999], ['base_fee', undefined, 4900],
    ]);
    expect(r.warnings).toEqual(['Orb invoice ORB-2 has amounts finer than the USD minor unit; it is not compared.']);
    expect(api.calls.every((c) => c.method === 'GET')).toBe(true);
  });
});
