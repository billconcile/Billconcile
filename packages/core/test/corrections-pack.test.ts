import { describe, expect, it } from 'vitest';
import { buildCorrections, chargesCsv, correctionsSummary, type AssuranceReport, type Discrepancy } from '../src/index.js';

const finding = (over: Partial<Discrepancy>): Discrepancy => ({
  id: 'disc_1', category: 'missing_usage', confidence: 'confirmed', severity: 'high', customer: 'acme',
  period: { start: '2026-02-01T00:00:00Z', end: '2026-03-01T00:00:00Z' }, title: 'Event e1 was never sent', expected: '5', actual: '0',
  measure: 'units', units: '5', impact: { amountMinor: 50, amount: '0.50', currency: 'usd', direction: 'under_billed', method: '' },
  evidence: [{ kind: 'ledger', ref: 'e1', detail: '' }], detectedAt: '2026-02-10T00:00:00Z', status: 'open', cause: 'never_sent', group: 'g',
  recovery: { action: 'resend', deadline: '2026-03-01T00:00:00Z', identifier: 'e1', text: 'Send it now.' }, ...over,
});
const report = (ds: Discrepancy[]) => ({ version: 1, period: ds[0]!.period, currency: 'usd', minorUnitDigits: 2, discrepancies: ds }) as unknown as AssuranceReport;
const usage = [{ id: 'e1', customer: 'acme', quantity: '5', timestamp: '2026-02-04T10:00:00Z' }];

describe('buildCorrections', () => {
  it('leaves Chargebee and 3scale resends to be done by hand: both take usage per subscription or application', () => {
    for (const [provider, why] of [['chargebee', /Chargebee records usage on a subscription/], ['threescale', /3scale counts usage per application/]] as const) {
      const pack = buildCorrections(report([finding({})]), { provider, eventName: 'api', usage });
      expect(pack.resend).toEqual([]);
      expect(pack.manual.map((m) => m.why)).toEqual([expect.stringMatching(why)]);
    }
  });

  it('turns a confirmed Stripe duplicate into a cancellation by identifier, with its deadline', () => {
    const d = finding({ id: 'disc_dup', category: 'duplicate_usage', impact: { amountMinor: -50, amount: '-0.50', currency: 'usd', direction: 'over_billed', method: '' }, recovery: { action: 'cancel', deadline: '2026-02-05T10:00:00Z', identifier: 'e1-retry', text: 'Cancel it.' } });
    const pack = buildCorrections(report([d]), { provider: 'stripe', eventName: 'api', usage });
    expect(pack.cancel.map((c) => JSON.parse(c.line))).toEqual([{ provider: 'stripe', body: { type: 'cancel', event_name: 'api', cancel: { identifier: 'e1-retry' } }, finding: 'disc_dup' }]);
    expect(correctionsSummary(pack, report([d]), { provider: 'stripe', files: { resend: 'r', cancel: 'c', charges: 'x' } })).toContain('**Before 2026-02-05 10:00 UTC**');
    // Metronome has no cancellation by identifier: by hand.
    expect(buildCorrections(report([d]), { provider: 'metronome', eventName: 'api', usage }).manual).toHaveLength(1);
  });

  it('sends to the provider\'s customer ID through the map, and leaves unmapped customers to do by hand', () => {
    const mapped = buildCorrections(report([finding({})]), { provider: 'orb', eventName: 'api', usage, toProvider: (c) => (c === 'acme' ? 'orb_cus_9' : undefined) });
    expect(JSON.parse(mapped.resend[0]!.line).body.events[0].external_customer_id).toBe('orb_cus_9');
    const unmapped = buildCorrections(report([finding({})]), { provider: 'orb', eventName: 'api', usage, toProvider: () => undefined });
    expect(unmapped.resend).toEqual([]);
    expect(unmapped.manual[0]!.why).toBe('no provider customer is mapped to acme');
  });

  it('skips resolved and ignored findings, and keeps investigate findings out of the pack', () => {
    const pack = buildCorrections(report([
      finding({ id: 'a', status: 'resolved' }), finding({ id: 'b', status: 'ignored' }),
      finding({ id: 'c', confidence: 'investigate', recovery: { action: 'investigate', text: 'Look.' } }),
    ]), { provider: 'stripe', eventName: 'api', usage });
    expect([pack.resend, pack.cancel, pack.charges, pack.manual, pack.toConfirm].flat()).toEqual([]);
  });

  it('a totals-only shortfall has no events to resend: by hand, saying why', () => {
    const d = finding({ cause: 'provider_shortfall', evidence: [{ kind: 'ledger', ref: 'ledger.csv', detail: 'acme: 5 units' }] });
    expect(buildCorrections(report([d]), { provider: 'stripe', eventName: 'api', usage }).manual[0]!.why).toMatch(/difference is in the totals/);
  });

  it('writes charges as CSV with quoting, and sums amounts without floating point', () => {
    const ds = [
      finding({ id: 'x', recovery: { action: 'invoice_item', text: '' }, title: 'Price, "wrong"', impact: { amountMinor: 10, amount: '0.10', currency: 'usd', direction: 'under_billed', method: '' } }),
      finding({ id: 'y', recovery: { action: 'invoice_item', text: '' }, impact: { amountMinor: 20, amount: '0.20', currency: 'usd', direction: 'under_billed', method: '' } }),
    ];
    const pack = buildCorrections(report(ds), { provider: 'stripe', eventName: 'api', usage });
    expect(chargesCsv(pack).split('\n')[1]).toBe('x,acme,acme,,charge,0.10,USD,"Price, ""wrong""",2026-02-01..2026-03-01');
    // A customer name from the export that a spreadsheet would run as a formula is kept as text.
    const named = buildCorrections(report([finding({ id: 'z', customerName: '=HYPERLINK("http://x")', recovery: { action: 'invoice_item', text: '' } })]), { provider: 'stripe', eventName: 'api', usage });
    expect(chargesCsv(named).split('\n')[1]).toContain(`"'=HYPERLINK(""http://x"")"`);
    // 0.1 + 0.2 in floating point is 0.30000000000000004.
    expect(correctionsSummary(pack, report(ds), { provider: 'stripe', files: { resend: 'r', cancel: 'c', charges: 'x' } })).toContain('2 charges (0.30 USD)');
  });
});
