import { describe, expect, it } from 'vitest';
import { parseLedger, reconcileRevenue } from '@billconcile/core';
import {
  chargebeeClient, fetchChargebeeInvoices, fetchChargebeeUsage, fetchOpenMeterInvoices, fetchOpenMeterUsage, fetchPolarInvoices, fetchPolarUsage,
  openmeterClient, polarClient, POLAR_SANDBOX, type FetchLike,
} from '../src/index.js';

const JAN = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };

/** A fake API that records requests and checks the Authorization header. */
function api(routes: Record<string, (q: URLSearchParams) => unknown>, auth: string) {
  const calls: { method: string; path: string; query: URLSearchParams; auth?: string }[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, query: u.searchParams, auth: init.headers.Authorization });
    if (init.headers.Authorization !== auth) return { status: 401, text: async () => '{"message":"unauthorized"}' };
    const r = Object.keys(routes).find((k) => new RegExp(`^${k}$`).test(u.pathname));
    return r ? { status: 200, text: async () => JSON.stringify(routes[r]!(u.searchParams)) } : { status: 404, text: async () => '{"message":"not found"}' };
  };
  return { fetch, calls };
}

describe('OpenMeter reader', () => {
  const om = api({
    '/api/v1/meters/tokens/query': () => ({ data: [
      { value: 1500.25, windowStart: '2026-01-02T00:00:00Z', windowEnd: '2026-01-03T00:00:00Z', subject: 'acme', groupBy: { model: 'small' } },
      { value: 500, windowStart: '2026-01-31T00:00:00Z', windowEnd: '2026-02-01T00:00:00Z', subject: 'acme', groupBy: { model: 'large' } },
      { value: 99, windowStart: '2026-02-01T00:00:00Z', windowEnd: '2026-02-02T00:00:00Z', subject: 'acme', groupBy: {} }, // the inclusive `to`
    ] }),
    '/api/v1/customers': (q) => ({ items: q.get('key') === 'acme' ? [{ id: '01HCUST', key: 'acme' }] : [] }),
    '/api/v1/billing/invoices': () => ({ totalCount: 1, page: 1, pageSize: 100, items: [{ id: '01HINV', number: 'OM-1', currency: 'USD', status: 'issued', lines: [
      { id: 'l1', name: 'Tokens', type: 'usage_based', featureKey: 'tokens', meteredQuantity: '2000.25', quantity: '2000.25', totals: { amount: '40.01', discountsTotal: '5' }, period: { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' },
        // As OpenMeter's rating writes it: a commitment's money is in chargesTotal, its amount is zero.
        children: [{ id: 'c1', name: 'Minimum spend', category: 'commitment', totals: { amount: '0', chargesTotal: '9.99' } }, { id: 'c2', name: 'Tier 1', category: 'regular', totals: { amount: '40.01' } }] },
    ] }] }),
  }, 'Bearer om_key');
  const client = () => openmeterClient('om_key', { fetch: om.fetch, allowLiveRead: true });

  it('sums whole UTC days inside the period, per subject and per dimension value', async () => {
    const r = await fetchOpenMeterUsage(client(), 'tokens', ['acme', 'ghost'], JAN, { dimensionKey: 'model' });
    // A subject with no row is unknown (unused, or not a subject): never read as zero.
    expect(r.totals).toEqual({ acme: '2000.25' });
    expect(r.unread).toEqual({ ghost: 'OpenMeter returned no usage for this subject' });
    expect(r.byValue).toEqual({ small: { acme: '1500.25' }, large: { acme: '500' } });
    const q = om.calls[0]!.query;
    expect([q.get('windowSize'), q.getAll('groupBy'), q.getAll('subject')]).toEqual(['DAY', ['subject', 'model'], ['acme', 'ghost']]);
  });

  it('reads usage-based lines with their metered quantity, discounts and commitment top-ups', async () => {
    const r = await fetchOpenMeterInvoices(client(), ['acme', 'ghost'], JAN, [{ plan: 'pro', meter: 'tokens' }]);
    expect(r.invoices[0]!.lines.map((l) => [l.kind, l.quantity, l.amountMinor])).toEqual([['usage', '2000.25', 4001], ['minimum', undefined, 999], ['discount', undefined, -500]]);
    expect(r.warnings).toEqual(['OpenMeter has no customer with key "ghost"; their invoices could not be read.']);
  });
});

describe('Polar reader', () => {
  const polar = api({
    '/v1/meters/m1/quantities': (q) => ({ total: 0, quantities: q.get('external_customer_id') === 'acme' ? [{ timestamp: '2026-01-05T00:00:00Z', quantity: 700 }, { timestamp: '2026-01-06T00:00:00Z', quantity: 300.5 }, { timestamp: '2026-02-01T00:00:00Z', quantity: 9 }] : [] }),
    '/v1/orders/': () => ({ pagination: { total_count: 1, max_page: 1 }, items: [{ id: 'o1', status: 'paid', currency: 'usd', invoice_number: 'POL-1', billing_reason: 'subscription_cycle', discount_amount: 0, subtotal_amount: 0, items: [
      { id: 'i1', label: 'Tokens (metered)', amount: 1500, proration: false, product_price_id: 'price_metered', start_timestamp: '2026-01-01T00:00:00Z', end_timestamp: '2026-02-01T00:00:00Z' },
      { id: 'i2', label: 'Pro plan', amount: 2900, proration: false, product_price_id: 'price_base', start_timestamp: '2026-01-01T00:00:00Z', end_timestamp: '2026-02-01T00:00:00Z' },
    ] }] }),
  }, 'Bearer polar_oat');

  it('needs no consent for the sandbox, and does for production', () => {
    expect(polarClient('polar_oat', { baseUrl: POLAR_SANDBOX }).mode).toBe('test');
    expect(() => polarClient('polar_oat')).toThrow(/explicit consent/);
  });

  it('prices order items without quantities at what the meter counted', async () => {
    const c = polarClient('polar_oat', { baseUrl: POLAR_SANDBOX, fetch: polar.fetch });
    const usage = await fetchPolarUsage(c, 'm1', ['acme'], JAN);
    expect(usage.totals).toEqual({ acme: '1000.5' });
    const inv = await fetchPolarInvoices(c, ['acme'], JAN, [{ plan: 'pro', meter: 'm1', price: 'price_metered' }]);
    expect(inv.invoices[0]!.lines.map((l) => [l.kind, l.quantity, l.amountMinor])).toEqual([['usage', undefined, 1500], ['base_fee', undefined, 2900]]);
    // The plan charges 2¢ per token: 1,000.5 tokens are 20.01, the order charges 15.00.
    const r = reconcileRevenue({
      period: JAN, aggregation: 'sum', usage: parseLedger('customer,quantity\nacme,1000.5', 'l'), usageSource: 'l',
      plan: { name: 'pro', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.02' } } },
      providerTotals: usage.totals, providerSource: 'Polar', invoices: inv.invoices, invoicesSource: 'Polar orders',
    });
    expect(r.discrepancies.map((d) => [d.category, d.confidence, d.impact.amount])).toEqual([['pricing', 'confirmed', '5.01']]);
    expect(r.discrepancies[0]!.impact.method).toContain('what the provider counted (1000.5; the invoice shows no quantity)');
    expect(r.notChecked.join(' ')).toContain('the invoices show usage amounts without quantities');
  });
});

describe('Chargebee reader', () => {
  const basic = `Basic ${Buffer.from('cb_key:').toString('base64')}`;
  const cb = api({
    '/api/v2/subscriptions': () => ({ list: [{ subscription: { id: 'sub_1', status: 'active' } }] }),
    '/api/v2/usages': (q) => q.get('offset') === 'p2'
      ? { list: [{ usage: { quantity: '0.5', item_price_id: 'tokens-USD' } }] }
      : { list: [{ usage: { quantity: '1200', item_price_id: 'tokens-USD' } }], next_offset: 'p2' },
    '/api/v2/invoices': () => ({ list: [{ invoice: { id: 'cb_inv_1', status: 'paid', currency_code: 'USD', line_items: [
      { id: 'li1', date_from: 1767225600, date_to: 1769903999, quantity_in_decimal: '1200.5', amount: 2401, metered: true, entity_type: 'addon_item_price', entity_id: 'tokens-USD', discount_amount: 100 },
      { id: 'li2', date_from: 1767225600, date_to: 1769904000, quantity: 1, amount: 4900, entity_type: 'plan_item_price', entity_id: 'pro-USD-monthly' },
    ] } }] }),
  }, basic);

  it('treats a -test site as test data and any other site as live', () => {
    expect(chargebeeClient('cb_key', 'acme-test').mode).toBe('test');
    expect(() => chargebeeClient('cb_key', 'acme')).toThrow(/explicit consent/);
    expect(() => chargebeeClient('cb_key', undefined)).toThrow(/CHARGEBEE_SITE/);
  });

  it('sums metered usage across pages and reads metered lines with Basic auth', async () => {
    const c = chargebeeClient('cb_key', 'acme-test', { fetch: cb.fetch });
    expect((await fetchChargebeeUsage(c, 'tokens-USD', ['acme'], JAN)).totals).toEqual({ acme: '1200.5' });
    const u = cb.calls.find((x) => x.path === '/api/v2/usages')!.query;
    expect(u.get('usage_date[between]')).toBe('[1767225600,1769903999]');
    const r = await fetchChargebeeInvoices(c, ['acme'], JAN, [{ plan: 'pro', itemPrice: 'tokens-USD' }]);
    expect(r.invoices[0]!.lines.map((l) => [l.kind, l.quantity, l.amountMinor])).toEqual([['usage', '1200.5', 2401], ['discount', undefined, -100], ['base_fee', undefined, 4900]]);
    expect(r.invoices[0]!.lines[0]!.period).toEqual({ start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' });
    expect(cb.calls.every((x) => x.method === 'GET' && x.auth === basic)).toBe(true);
  });
});
