/**
 * Stripe Billing Meters probe: sends a fixed set of edge-case meter events to Stripe TEST mode, reads back
 * what Stripe actually recorded (meter event summaries), and compares it with what Billconcile's `stripe`
 * profile predicts for the same events at the same arrival times.
 *
 * A 200 from POST /v1/billing/meter_events only means "received"; Stripe processes events asynchronously
 * and reports some errors later. The recorded summary is the evidence, never the API response.
 *
 * Every case gets its own customer, so each case's recorded total is isolated. Identifiers carry a
 * per-run prefix, so runs never collide with each other (identifiers are account-wide).
 */
import { Decimal } from 'decimal.js';
import { METER_PROFILES, processEvents, type MeterConfig, type UsageEvent } from '@billconcile/core';
import { StripeApiError, type StripeClient } from './client.js';

const DAY = 86_400;

interface SendSpec {
  /** Customer slot within the case. */
  customer: string;
  value: string;
  /** Identifier suffix shared by sends that should collide; omitted = no identifier (Stripe generates one). */
  identifier?: string;
  /** Event timestamp relative to the moment it is sent, in seconds. */
  offsetSeconds?: number;
}

export interface ProbeCase {
  name: string;
  question: string;
  sends: SendSpec[];
}

export const PROBE_CASES: ProbeCase[] = [
  {
    name: 'duplicate_identifier',
    question: 'Is a repeated identifier dropped (counted once)?',
    sends: [{ customer: 'a', value: '10', identifier: 'dup' }, { customer: 'a', value: '10', identifier: 'dup' }],
  },
  {
    name: 'same_identifier_new_payload',
    question: 'With the same identifier and a different value, which one is kept?',
    sends: [{ customer: 'a', value: '10', identifier: 'chg' }, { customer: 'a', value: '99', identifier: 'chg' }],
  },
  {
    name: 'cross_customer_identifier',
    question: 'Are identifiers account-wide, so a second customer reusing one loses that usage?',
    sends: [{ customer: 'a', value: '10', identifier: 'shared' }, { customer: 'b', value: '7', identifier: 'shared' }],
  },
  {
    name: 'no_identifier',
    question: 'Without an identifier, are two identical events both counted?',
    sends: [{ customer: 'a', value: '5' }, { customer: 'a', value: '5' }],
  },
  { name: 'decimal_value', question: 'Is a fractional value (1.5) accepted and summed exactly?', sends: [{ customer: 'a', value: '1.5', identifier: 'dec' }] },
  { name: 'zero_value', question: 'Is a zero value accepted?', sends: [{ customer: 'a', value: '0', identifier: 'zero' }] },
  { name: 'negative_value', question: 'Is a negative value subtracted (verified 2026-11-30)?', sends: [{ customer: 'a', value: '-5', identifier: 'neg' }] },
  { name: 'age_34_days', question: 'Is a 34-day-old timestamp accepted?', sends: [{ customer: 'a', value: '3', identifier: 'age34', offsetSeconds: -34 * DAY }] },
  {
    name: 'age_35_days_plus_1h',
    question: 'Is a timestamp older than 35 days rejected?',
    sends: [{ customer: 'a', value: '3', identifier: 'age35', offsetSeconds: -35 * DAY - 3600 }],
  },
  { name: 'future_4_minutes', question: 'Is a timestamp 4 minutes ahead accepted?', sends: [{ customer: 'a', value: '2', identifier: 'fut4', offsetSeconds: 240 }] },
  { name: 'future_6_minutes', question: 'Is a timestamp 6 minutes ahead rejected (5-minute limit)?', sends: [{ customer: 'a', value: '2', identifier: 'fut6', offsetSeconds: 360 }] },
];

export interface SendResult {
  customer: string;
  value: string;
  identifier?: string;
  timestamp: string;
  sentAt: string;
  /** "accepted" (HTTP 200) or the synchronous error. */
  response: string;
  predicted: string;
}

export interface CaseResult {
  name: string;
  question: string;
  sends: SendResult[];
  /** Per customer slot: Billconcile's predicted usage and Stripe's recorded usage. */
  customers: { slot: string; predicted: string; recorded: string | null; match: boolean }[];
  match: boolean;
}

export interface ProbeResult {
  runId: string;
  meterId: string;
  eventName: string;
  cases: CaseResult[];
  waitedSeconds: number;
  cleanedUp: boolean;
  cleanupErrors: string[];
}

export interface ProbeOptions {
  cases?: ProbeCase[];
  /** Give up waiting for Stripe to process events after this long. */
  timeoutSeconds?: number;
  /** Keep polling at least this long even once everything matches, to catch late double counts. */
  minWaitSeconds?: number;
  pollSeconds?: number;
  keep?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

const iso = (sec: number) => new Date(sec * 1000).toISOString().replace('.000Z', 'Z');
const floorMin = (sec: number) => Math.floor(sec / 60) * 60;
const ceilMin = (sec: number) => Math.ceil(sec / 60) * 60;
const sameDecimal = (a: string, b: string) => /^-?\d+(\.\d+)?$/.test(a) && /^-?\d+(\.\d+)?$/.test(b) && new Decimal(a).eq(b);

export async function runStripeProbe(client: StripeClient, opts: ProbeOptions = {}): Promise<ProbeResult> {
  const cases = opts.cases ?? PROBE_CASES;
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const log = opts.log ?? (() => {});
  const runId = `${now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const eventName = `billconcile_probe_${runId}`;

  log(`Creating test-mode meter ${eventName}`);
  const meter = await client.request<{ id: string }>('POST', '/v1/billing/meters', {
    display_name: `Billconcile probe ${runId}`,
    event_name: eventName,
    default_aggregation: { formula: 'sum' },
    customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' },
    value_settings: { event_payload_key: 'value' },
  });

  const customerIds = new Map<string, string>(); // `${case}/${slot}` -> cus_...
  const cleanupErrors: string[] = [];
  // Summaries report what the meter recorded, with no invoice cutoff, so lateness never applies here.
  const meterCfg: MeterConfig = { ...METER_PROFILES.stripe, eventName, lateArrivalGraceSeconds: 40 * DAY };
  const results: CaseResult[] = [];
  const windows = new Map<string, { start: number; end: number }>();
  const start = now();

  try {
    for (const c of cases) {
      for (const slot of new Set(c.sends.map((s) => s.customer))) {
        const cus = await client.request<{ id: string }>('POST', '/v1/customers', {
          name: `Billconcile probe ${runId} ${c.name}/${slot}`,
          metadata: { billconcile_probe: runId },
        });
        customerIds.set(`${c.name}/${slot}`, cus.id);
      }
    }

    log(`Sending ${cases.reduce((n, c) => n + c.sends.length, 0)} meter events across ${cases.length} cases`);
    for (const c of cases) {
      const sends: SendResult[] = [];
      const events: UsageEvent[] = [];
      for (const [i, s] of c.sends.entries()) {
        const sentAt = now();
        const ts = sentAt + (s.offsetSeconds ?? 0);
        const identifier = s.identifier === undefined ? undefined : `${runId}_${c.name}_${s.identifier}`;
        let response = 'accepted';
        try {
          await client.request('POST', '/v1/billing/meter_events', {
            event_name: eventName,
            timestamp: ts,
            identifier,
            payload: { stripe_customer_id: customerIds.get(`${c.name}/${s.customer}`)!, value: s.value },
          });
        } catch (err) {
          if (!(err instanceof StripeApiError)) throw err;
          response = `HTTP ${err.status}${err.code ? ` ${err.code}` : ''}: ${err.message}`;
        }
        sends.push({ customer: s.customer, value: s.value, ...(identifier ? { identifier } : {}), timestamp: iso(ts), sentAt: iso(sentAt), response, predicted: '' });
        events.push({
          // Without an identifier Stripe generates a unique one, so each send gets its own key.
          id: identifier ?? `${runId}_${c.name}_auto_${i}`,
          eventName,
          customerId: s.customer,
          quantity: s.value,
          timestamp: iso(ts),
          receivedAt: iso(sentAt),
        });
      }
      const window = {
        start: floorMin(Math.min(...events.map((e) => Date.parse(e.timestamp) / 1000))),
        end: ceilMin(Math.max(...events.map((e) => Date.parse(e.timestamp) / 1000)) + 60),
      };
      windows.set(c.name, window);
      const predicted = processEvents(meterCfg, events, { start: iso(window.start), end: iso(window.end) });
      predicted.outcomes.forEach((o, i) => (sends[i]!.predicted = o.status + (o.reason ? ` (${o.reason})` : '')));
      const slots = [...new Set(c.sends.map((s) => s.customer))];
      results.push({
        name: c.name,
        question: c.question,
        sends,
        customers: slots.map((slot) => ({ slot, predicted: predicted.usageByCustomer[slot] ?? '0', recorded: null, match: false })),
        match: false,
      });
    }

    // Poll recorded usage until it matches the prediction (and minWait has passed) or we time out.
    const timeout = opts.timeoutSeconds ?? 300;
    const minWait = opts.minWaitSeconds ?? 60;
    const poll = opts.pollSeconds ?? 15;
    log(`Waiting for Stripe to process events (up to ${timeout}s)`);
    for (;;) {
      for (const r of results) {
        const w = windows.get(r.name)!;
        for (const cu of r.customers) {
          const summary = await client.request<{ data: { aggregated_value: number | string }[] }>(
            'GET',
            `/v1/billing/meters/${meter.id}/event_summaries`,
            { customer: customerIds.get(`${r.name}/${cu.slot}`)!, start_time: w.start, end_time: w.end },
          );
          // Added as exact decimals: floating point would turn 0.1 + 0.2 into 0.30000000000000004 and call it a mismatch.
          cu.recorded = summary.data.reduce((acc, d) => acc.plus(d.aggregated_value), new Decimal(0)).toFixed();
          cu.match = sameDecimal(cu.recorded, cu.predicted);
        }
        r.match = r.customers.every((cu) => cu.match);
      }
      const elapsed = now() - start;
      const matched = results.filter((r) => r.match).length;
      log(`  ${elapsed}s: ${matched}/${results.length} cases match the prediction`);
      if ((matched === results.length && elapsed >= minWait) || elapsed >= timeout) break;
      await sleep(poll * 1000);
    }

    return { runId, meterId: meter.id, eventName, cases: results, waitedSeconds: now() - start, cleanedUp: !opts.keep, cleanupErrors };
  } finally {
    if (!opts.keep) {
      for (const id of customerIds.values()) {
        await client.request('DELETE', `/v1/customers/${id}`).catch((e: Error) => cleanupErrors.push(`customer ${id}: ${e.message}`));
      }
      // Stripe meters cannot be deleted; deactivating stops them accepting events.
      await client.request('POST', `/v1/billing/meters/${meter.id}/deactivate`).catch((e: Error) => cleanupErrors.push(`meter ${meter.id}: ${e.message}`));
    }
  }
}

export function formatProbe(r: ProbeResult): string {
  const lines = [`Stripe test-mode probe ${r.runId} (meter ${r.meterId}, waited ${r.waitedSeconds}s)`, ''];
  for (const c of r.cases) {
    lines.push(`${c.match ? '✓' : '✗'} ${c.name}: ${c.question}`);
    for (const s of c.sends) {
      lines.push(`    send customer=${s.customer} value=${s.value} ts=${s.timestamp}${s.identifier ? ` id=…${s.identifier.slice(-12)}` : ''} -> Stripe: ${s.response}; Billconcile: ${s.predicted}`);
    }
    for (const cu of c.customers) lines.push(`    customer ${cu.slot}: Billconcile predicted ${cu.predicted}, Stripe recorded ${cu.recorded ?? '?'}`);
  }
  const bad = r.cases.filter((c) => !c.match).length;
  lines.push('', bad ? `${bad} of ${r.cases.length} cases differ from Billconcile's stripe profile.` : `All ${r.cases.length} cases match Billconcile's stripe profile.`);
  lines.push(r.cleanedUp ? `Cleaned up: customers deleted, meter deactivated${r.cleanupErrors.length ? ` (errors: ${r.cleanupErrors.join('; ')})` : ''}.` : 'Kept the test objects (--keep).');
  return `${lines.join('\n')}\n`;
}
