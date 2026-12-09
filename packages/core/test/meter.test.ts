import { describe, expect, it } from 'vitest';
import { DEFAULT_METER, METER_PROFILES, processEvents, type MeterConfig, type UsageEvent } from '../src/index.js';

const meter: MeterConfig = { ...DEFAULT_METER, eventName: 'api_call' };
const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const ev = (id: string, extra: Partial<UsageEvent> = {}): UsageEvent => ({
  id, eventName: 'api_call', customerId: 'cus_a', quantity: 1, timestamp: '2026-01-10T00:00:00Z', ...extra,
});
const statuses = (r: ReturnType<typeof processEvents>) => r.outcomes.map((o) => o.status);

describe('processEvents', () => {
  it('sums quantities per customer, sorted by customer', () => {
    const r = processEvents(meter, [ev('1', { customerId: 'cus_b', quantity: 2 }), ev('2', { quantity: '0.5' }), ev('3', { quantity: 3 })], period);
    expect(r.usageByCustomer).toEqual({ cus_a: '3.5', cus_b: '2' });
    expect(Object.keys(r.usageByCustomer)).toEqual(['cus_a', 'cus_b']);
  });

  it('dedupes by idempotencyKey, falling back to id', () => {
    const r = processEvents(meter, [ev('a'), ev('a'), ev('b', { idempotencyKey: 'k' }), ev('c', { idempotencyKey: 'k' })], period);
    expect(statuses(r)).toEqual(['counted', 'duplicate', 'counted', 'duplicate']);
    expect(r.outcomes[3]!.duplicateOf).toBe('b');
  });

  it('with identifiersAcrossMeters, an event of another meter takes its identifier first', () => {
    const across: MeterConfig = { ...meter, identifiersAcrossMeters: true };
    const events = [
      ev('run_1', { eventName: 'task_runs', receivedAt: '2026-01-10T00:00:01Z' }),
      ev('compute_1', { idempotencyKey: 'run_1', quantity: 12, receivedAt: '2026-01-10T00:00:02Z' }),
      ev('compute_2', { quantity: 5, receivedAt: '2026-01-10T00:00:03Z' }),
    ];
    const r = processEvents(across, events, period);
    expect(statuses(r)).toEqual(['rejected', 'duplicate', 'counted']);
    expect(r.outcomes[1]!.message).toMatch(/already used by an event for meter "task_runs".*account-wide/);
    expect(r.usageByCustomer).toEqual({ cus_a: '5' });
    // Without it (the default), identifiers are compared within the meter only.
    expect(statuses(processEvents(meter, events, period))).toEqual(['rejected', 'counted', 'counted']);
  });

  it('the stripe and metronome profiles treat identifiers as account-wide', () => {
    expect(METER_PROFILES.stripe.identifiersAcrossMeters).toBe(true);
    expect(METER_PROFILES.metronome.identifiersAcrossMeters).toBe(true);
    expect(METER_PROFILES.lago.identifiersAcrossMeters).toBeUndefined();
  });

  it('dedupes in ARRIVAL order, not input order', () => {
    const r = processEvents(meter, [ev('x', { receivedAt: '2026-01-10T00:05:00Z' }), ev('y', { idempotencyKey: 'x', receivedAt: '2026-01-10T00:01:00Z' })], period);
    expect(statuses(r)).toEqual(['duplicate', 'counted']);
  });

  it('counts a repeated identifier again after the dedupe window expires', () => {
    // The window is inclusive: exactly 24h later is still a duplicate, 1 ms more is not.
    expect(statuses(processEvents(meter, [ev('a'), ev('a', { receivedAt: '2026-01-11T00:00:00.000Z' })], period))).toEqual(['counted', 'duplicate']);
    const r = processEvents(meter, [ev('a'), ev('a', { receivedAt: '2026-01-11T00:00:00.001Z' })], period);
    expect(statuses(r)).toEqual(['counted', 'counted']);
    expect(r.outcomes[1]!.dedupeWindowExpiredFor).toBe('a');
    expect(r.usageByCustomer.cus_a).toBe('2');
  });

  it('dedupes forever when the window is null', () => {
    const r = processEvents({ ...meter, dedupeWindowHours: null }, [ev('a'), ev('a', { receivedAt: '2026-01-25T00:00:00Z' })], period);
    expect(statuses(r)).toEqual(['counted', 'duplicate']);
  });

  it('dedupes across period boundaries (identifiers are global)', () => {
    const r = processEvents(meter, [ev('a', { timestamp: '2026-01-31T23:00:00Z' }), ev('a', { timestamp: '2026-02-01T01:00:00Z', receivedAt: '2026-02-01T01:00:00Z' })], period);
    expect(statuses(r)).toEqual(['counted', 'duplicate']);
  });

  it('treats the period as [start, end)', () => {
    const r = processEvents(meter, [
      ev('before', { timestamp: '2025-12-31T23:59:59Z' }),
      ev('start', { timestamp: '2026-01-01T00:00:00Z' }),
      ev('end', { timestamp: '2026-02-01T00:00:00Z' }),
    ], period);
    expect(statuses(r)).toEqual(['outside_period', 'counted', 'outside_period']);
    expect(r.outcomes.map((o) => o.reason)).toEqual(['before_period', undefined, 'after_period']);
  });

  it('marks events arriving after the cutoff as late, honoring grace', () => {
    const late = ev('l', { timestamp: '2026-01-31T23:59:00Z', receivedAt: '2026-02-01T00:30:00Z' });
    expect(statuses(processEvents(meter, [late], period))).toEqual(['late']);
    expect(statuses(processEvents({ ...meter, lateArrivalGraceSeconds: 3600 }, [late], period))).toEqual(['counted']);
  });

  it('rejects invalid events with specific reasons', () => {
    const r = processEvents({ ...meter, integerOnly: true }, [
      ev('ts', { timestamp: '2026-01-10T00:00:00' }), // no timezone
      ev('name', { eventName: 'other' }),
      ev('nan', { quantity: 'abc' }),
      ev('exp', { quantity: '1e3' }),
      ev('neg', { quantity: -1 }),
      ev('frac', { quantity: '1.5' }),
      ev('old', { timestamp: '2026-01-01T00:00:00Z', receivedAt: '2026-02-06T00:00:00Z' }),
      ev('future', { timestamp: '2026-01-10T00:10:00Z', receivedAt: '2026-01-10T00:00:00Z' }),
    ], period);
    expect(r.outcomes.map((o) => o.reason)).toEqual([
      'invalid_timestamp', 'wrong_event_name', 'invalid_quantity', 'invalid_quantity',
      'negative_quantity', 'non_integer_quantity', 'too_old', 'too_far_in_future',
    ]);
    expect(r.usageByCustomer).toEqual({});
  });

  it('does not let a rejected event claim an identifier', () => {
    const r = processEvents(meter, [ev('a', { quantity: 'bad' }), ev('a', { receivedAt: '2026-01-10T00:00:01Z' })], period);
    expect(statuses(r)).toEqual(['rejected', 'counted']);
  });

  it('allows negative quantities when configured', () => {
    const r = processEvents({ ...meter, allowNegative: true }, [ev('a', { quantity: 10 }), ev('b', { quantity: -3 })], period);
    expect(r.usageByCustomer.cus_a).toBe('7');
  });

  it('count aggregation ignores quantity', () => {
    const r = processEvents({ ...meter, aggregation: 'count' }, [ev('a', { quantity: 50 }), ev('b', { quantity: 7 })], period);
    expect(r.usageByCustomer.cus_a).toBe('2');
  });

  it('last aggregation uses latest timestamp, then latest arrival', () => {
    const m = { ...meter, aggregation: 'last' as const };
    expect(processEvents(m, [ev('a', { quantity: 9, timestamp: '2026-01-20T00:00:00Z' }), ev('b', { quantity: 4, timestamp: '2026-01-10T00:00:00Z', receivedAt: '2026-01-25T00:00:00Z' })], period).usageByCustomer.cus_a).toBe('9');
    expect(processEvents(m, [ev('a', { quantity: 5, receivedAt: '2026-01-10T00:00:02Z' }), ev('b', { quantity: 7, receivedAt: '2026-01-10T00:00:01Z' })], period).usageByCustomer.cus_a).toBe('5');
  });

  it('rejects invalid billing periods', () => {
    expect(() => processEvents(meter, [], { start: '2026-01-01', end: '2026-02-01T00:00:00Z' })).toThrow(/timezone/);
    expect(() => processEvents(meter, [], { start: period.end, end: period.start })).toThrow(/after start/);
  });

  it('is deterministic for a large shuffled batch', () => {
    const events = Array.from({ length: 5000 }, (_, i) => ev(`e${i % 4000}`, {
      customerId: `cus_${i % 7}`, quantity: (i % 13) + 0.25,
      receivedAt: new Date(Date.UTC(2026, 0, 10, 0, 0, i)).toISOString(),
    }));
    const a = processEvents(meter, events, period);
    const b = processEvents(meter, [...events].reverse(), period);
    expect(a.usageByCustomer).toEqual(b.usageByCustomer);
    expect(a.outcomes.filter((o) => o.status === 'duplicate')).toHaveLength(1000);
  });
});
