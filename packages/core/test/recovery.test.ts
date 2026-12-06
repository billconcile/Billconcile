import { describe, expect, it } from 'vitest';
import { formatAssurance, parseLedger, parseTestFile, reconcileRevenue, recoveryFor, submittedFromRecording, type RecordedEvent } from '../src/index.js';

const STRIPE = { provider: 'stripe', maxEventAgeDays: 35, cancelWindowHours: 24, lateArrivalGraceSeconds: 0 };
const day = 86_400_000;
const periodEnd = Date.parse('2026-02-01T00:00:00Z');
const base = { periodEnd, rules: STRIPE, customer: 'Acme (acct_1)', amount: '100.00 USD', amountMinor: 10000, unitsText: '500 tokens' };

describe('recoveryFor', () => {
  it('an event never sent can be sent until its period closes or it gets too old, whichever is first', () => {
    const now = Date.parse('2026-01-20T00:00:00Z');
    const r = recoveryFor('never_sent', { ...base, now, eventTime: Date.parse('2026-01-15T00:00:00Z'), identifier: 'evt_3' });
    expect(r).toMatchObject({ action: 'resend', deadline: '2026-02-01T00:00:00Z' });
    expect(r.text).toBe('Send it now with its original identifier (evt_3) by 2026-02-01 00:00 UTC: Stripe then bills it on this period\'s invoice (100.00 USD).');
    // An event from December: Stripe's 35-day limit comes first.
    const old = recoveryFor('never_sent', { ...base, now, eventTime: Date.parse('2025-12-20T00:00:00Z') });
    expect(old.deadline).toBe('2026-01-24T00:00:00Z');
  });

  it('after the deadline, only by hand: an invoice item on Stripe', () => {
    const r = recoveryFor('never_sent', { ...base, now: periodEnd + day, eventTime: periodEnd - 10 * day });
    expect(r.action).toBe('invoice_item');
    expect(r.text).toContain('Bill 100.00 USD by hand, as an invoice item on the next invoice for Acme (acct_1)');
  });

  it('reused identifiers are sent again under new ones', () => {
    expect(recoveryFor('shared_identifier', { ...base, now: periodEnd - 5 * day }).text).toMatch(/^Send the dropped events again, each under a new, unique identifier by/);
  });

  it('a duplicate can be cancelled within Stripe\'s 24 hours; after that, a credit', () => {
    const receivedAt = Date.parse('2026-01-20T10:00:00Z');
    const over = { ...base, amount: '−50.00 USD', amountMinor: -5000, identifier: 'retry-1', receivedAt };
    expect(recoveryFor('retry_new_identifier', { ...over, now: receivedAt + 3_600_000 })).toMatchObject({ action: 'cancel', deadline: '2026-01-21T10:00:00Z' });
    const late = recoveryFor('retry_new_identifier', { ...over, now: receivedAt + 2 * day });
    expect(late.action).toBe('credit');
    expect(late.text).toContain('Credit 50.00 USD to Acme (acct_1)');
    // Metronome has no per-event cancellation.
    expect(recoveryFor('retry_new_identifier', { ...over, rules: { ...STRIPE, provider: 'metronome', cancelWindowHours: null }, now: receivedAt + 3_600_000 }).action).toBe('credit');
  });

  it('nothing to recover inside the allowance; investigate before acting on the unexplained', () => {
    expect(recoveryFor('never_sent', { ...base, now: periodEnd - day, amountMinor: 0 }).action).toBe('none');
    expect(recoveryFor('unexplained', { ...base, now: periodEnd - day }).action).toBe('investigate');
    expect(recoveryFor('identifier_mismatch', { ...base, now: periodEnd - day }).action).toBe('none');
  });
});

describe('reports say how to recover, by when, in your words', () => {
  const file = parseTestFile({ version: 1, meter: { eventName: 'tokens', profile: 'stripe', unit: 'tokens' }, plans: { p: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.01' } } } });
  const rec = (id: string, customer: string, quantity: string, t: string): RecordedEvent => ({ id, customer, eventName: 'tokens', quantity, timestamp: t, receivedAt: t });

  it('lists deadlines first, names customers and units, and says what a prediction rests on', () => {
    const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
    const usage = parseLedger(['id,customer,name,quantity,timestamp', 'e1,acct_1,Acme Corp,500,2026-01-10T00:00:00Z', 'e2,acct_1,Acme Corp,300,2026-01-11T00:00:00Z'].join('\n'), 'l');
    const r = reconcileRevenue({
      period, aggregation: 'sum', detectedAt: '2026-01-20T00:00:00Z', unit: 'tokens',
      plan: { name: 'p', model: { currency: 'usd', usage: { type: 'per_unit', unitPrice: '0.01' } } },
      rules: { ...STRIPE, verified: true },
      usage, submitted: submittedFromRecording(file, [rec('e2', 'acct_1', '300', '2026-01-11T00:00:00Z')], period),
    });
    const d = r.discrepancies[0]!;
    expect(d).toMatchObject({ customerName: 'Acme Corp', recovery: { action: 'resend', deadline: '2026-02-01T00:00:00Z' } });
    const text = formatAssurance(r);
    expect(text).toContain('Act before:\n  2026-02-01 00:00 UTC · Acme Corp (acct_1) · send the usage (5.00 USD)');
    expect(text).toContain('Confirmed · Missing usage · Acme Corp (acct_1) · not billed 5.00 USD');
    expect(text).toContain('800 tokens recorded');
    expect(text).toContain('Compared: your records against what was sent, event by event; what the provider would count (predicted from what was sent).');
    expect(text).toContain('→ How to recover: Send it now with its original identifier (e1)');
  });
});

describe('recoveryFor: finalized invoices', () => {
  it('sends the money to an invoice item, and offers no usage correction, once the invoice is finalized', () => {
    const now = periodEnd - 5 * day;
    expect(recoveryFor('provider_shortfall', { ...base, now, invoiceClosed: true })).toMatchObject({ action: 'invoice_item' });
    const over = recoveryFor('unexplained_over', { ...base, now, amount: '−100.00 USD', amountMinor: -10000, invoiceClosed: true });
    expect(over.text).not.toContain('correct the usage');
  });
});
