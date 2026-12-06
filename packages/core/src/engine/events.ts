/**
 * Layer 2: what was sent, matched event by event to the ledger when the IDs allow it. Every finding here has a
 * cause (never sent, dropped by the provider's rules, sent twice, sent to the wrong customer…), and the units each
 * explains are recorded, so the totals layer only reports what nothing explains.
 */
import { providerName as providerWord } from '../labels.js';
import type { AppUsageRecord, Evidence, SubmittedEvent } from '../assurance.js';
import { parseTimestamp } from '../meter.js';
import { D, groupByCustomer, ledgerTime, pushTo, type Draft, type EngineContext } from './context.js';
import type { Decimal } from 'decimal.js';

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
/** "3h 20m", "45s": for wording only. */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return `${Math.round(h / 24)} days`;
}


export function matchEvents(ctx: EngineContext, ledgerRows: AppUsageRecord[]) {
  const { input, aggregation, warnings, notChecked, drafts, units, fmt } = ctx;
  const explained = new Map<string, Decimal>(); // units of (ledger − billed) explained per customer, by event-level findings
  const explain = (customer: string, u: Decimal) => explained.set(customer, (explained.get(customer) ?? new D(0)).plus(u));
  const modelTotals = new Map<string, Decimal>();
  const modelDropped = new Map<string, Draft[]>(); // potential findings a provider total may confirm
  // Events that reached the provider after the invoice closed, where its usage total still counts them
  // (lateEvents counted_not_billed): the invoice check confirms them against the invoice's own quantity.
  const lateNotInvoiced = new Map<string, Draft[]>();
  // Events the send log does not have, dated after its last entry: the log may have been copied before they were
  // sent. Potential until what the provider counted (or invoiced) shows the shortfall.
  const afterLog = new Map<string, Draft[]>();
  const lateMode = input.rules?.lateEvents ?? 'not_counted';
  // Late events the provider bills on the next invoice (billed_next_period): not lost, so not findings.
  let billedNext = 0;
  const inTotal = (e: { status: string }) => e.status === 'counted' || (e.status === 'late' && lateMode !== 'not_counted');
  let eventLevel = false;

  if (input.submitted) {
    const usageEvents = input.submitted.filter((e) => e.status !== 'adjustment');
    // The model's view of layer 3.
    if (aggregation === 'last') {
      const last = new Map<string, { t: number; q: Decimal }>();
      for (const e of usageEvents) {
        if (!inTotal(e)) continue;
        const t = parseTimestamp(e.timestamp) ?? 0;
        const prev = last.get(e.customer);
        if (!prev || t >= prev.t) last.set(e.customer, { t, q: new D(e.quantity) });
      }
      for (const [c, v] of last) modelTotals.set(c, v.q);
    } else {
      for (const e of usageEvents) if (inTotal(e)) modelTotals.set(e.customer, (modelTotals.get(e.customer) ?? new D(0)).plus(units(e.quantity)));
    }

    const withId = ledgerRows.filter((r) => r.id !== undefined);
    const sentIds = new Set(usageEvents.map((e) => e.id));
    const matched = withId.filter((r) => sentIds.has(r.id!)).length;
    if (aggregation === 'last') {
      notChecked.push('Event-by-event matching (the meter keeps only the last value, so totals are compared instead).');
    } else if (withId.length === 0) {
      warnings.push('The ledger has no event IDs, so events could not be matched one by one; only totals were compared. Export the identifier your app sends to the provider as an "id" column.');
    } else if (matched === 0 && usageEvents.length > 0) {
      warnings.push('No ledger ID matches an identifier sent to the provider, so events could not be matched one by one; only totals were compared. Is the ledger "id" the same value your app sends as the provider identifier?');
    } else {
      eventLevel = true;
      if (withId.length < ledgerRows.length) warnings.push(`${ledgerRows.length - withId.length} ledger rows have no ID and are compared only through totals.`);
    }

    if (eventLevel) {
      const byId = new Map<string, SubmittedEvent[]>();
      for (const e of usageEvents) pushTo(byId, e.id, e);
      // Several ledger events can share one identifier: an ID generator that repeats itself. The provider keeps
      // one of them per identifier and drops the rest as duplicates.
      const groups = new Map<string, AppUsageRecord[]>();
      for (const r of withId) pushTo(groups, r.id!, r);
      const ledgerIds = groups;
      const countedFor = new Set<string>(); // ledger IDs whose usage was counted at least once
      // Submissions whose identifier is not in the ledger, by customer|quantity|time: a ledger event with no
      // submission of its own may have been sent under another identifier (a retry that made a new one).
      const fieldKey = (customer: string, quantity: string, t: number | null) => `${customer}|${new D(quantity).toString()}|${t}`;
      const strays = new Map<string, SubmittedEvent[]>();
      for (const e of usageEvents) {
        if (groups.has(e.id)) continue;
        const k = fieldKey(e.customer, e.quantity, parseTimestamp(e.timestamp));
        pushTo(strays, k, e);
      }
      const consumed = new Set<SubmittedEvent>();
      // When the send log ends, and the slowest delivery in it: an event newer than the log's end and younger (at
      // this run) than the slowest delivery may still be on its way, so it is not called "never sent".
      const arrivals = input.submitted.filter((e) => !e.arrivalAssumed && e.receivedAt).map((e) => ({ at: parseTimestamp(e.receivedAt!), t: parseTimestamp(e.timestamp) }));
      const sendLogEnd = arrivals.reduce<number | null>((m, a) => (a.at !== null && (m === null || a.at > m) ? a.at : m), null);
      const slowest = Math.max(3_600_000, ...arrivals.map((a) => (a.at !== null && a.t !== null ? a.at - a.t : 0)));
      const now = parseTimestamp(input.detectedAt) ?? Date.now();
      const inFlight = (t: number) => sendLogEnd !== null && t > sendLogEnd && now - t <= slowest;
      // Where the send log's evidence stops: its last arrival, else (no arrival times) its newest event, else (an
      // empty log) nowhere. A missing event after that point may have been sent after the log was copied.
      const logTimes = usageEvents.map((e) => parseTimestamp(e.timestamp)).filter((t): t is number => t !== null);
      const evidenceEnd = sendLogEnd ?? (logTimes.length ? Math.max(...logTimes) : Number.NEGATIVE_INFINITY);
      if (sendLogEnd !== null) {
        const after = withId.filter((r) => { const t = r.timestamp ? ledgerTime(r.timestamp) : null; return t !== null && t > sendLogEnd && !inFlight(t) && !sentIds.has(r.id!); });
        if (after.length > 0) warnings.push(`The send log ends at ${iso(sendLogEnd)}, but the ledger has ${after.length} later event${after.length === 1 ? '' : 's'} that ${after.length === 1 ? 'is' : 'are'} not in it. They are potential, not confirmed, unless what the provider counted shows them missing. If the send log was copied before the ledger, copy both at the same time; if not, sending stopped at ${iso(sendLogEnd)}.`);
      }
      const rowEv = (x: AppUsageRecord): Evidence => ({ kind: 'ledger', ref: x.id!, detail: `${x.customer}: ${x.quantity}${x.timestamp ? ` at ${x.timestamp}` : ''}` });

      for (const [, rows] of groups) {
        const r = rows[0]!;
        const q = units(r.quantity);
        const ledgerEv = rowEv(r);
        const subs = byId.get(r.id!) ?? [];
        const ev = (e: SubmittedEvent): Evidence => ({ kind: 'submitted', ref: e.ref ?? e.id, detail: `${e.customer}: ${e.quantity} at ${e.timestamp} → ${e.status}: ${e.message}` });
        if (subs.length === 0 && rows.length === 1 && r.timestamp) {
          const twin = (strays.get(fieldKey(r.customer, r.quantity, ledgerTime(r.timestamp))) ?? []).find((e) => !consumed.has(e));
          if (twin) {
            // Sent, but under another identifier. Not a loss when it was counted; never call it "never sent".
            consumed.add(twin);
            const twinEv: Evidence = { kind: 'submitted', ref: twin.ref ?? twin.id, detail: `${twin.customer}: ${twin.quantity} at ${twin.timestamp}, identifier ${twin.id} → ${twin.status}: ${twin.message}` };
            if (twin.status === 'counted') {
              countedFor.add(r.id!);
              drafts.push({
                category: 'identifier_mismatch', confidence: 'investigate', customer: r.customer, key: r.id!,
                cause: 'identifier_mismatch',
                title: `Event ${r.id} was sent under identifier ${twin.id} instead (same customer, quantity and time); it was billed, but retries made with a new identifier can bill it twice`,
                expected: fmt(q), actual: fmt(units(twin.quantity)), measure: 'units', units: new D(0),
                evidence: [ledgerEv, twinEv],
              });
            } else {
              const d: Draft = {
                category: 'missing_usage', confidence: 'potential', customer: r.customer, key: r.id!,
                cause: `dropped:${twin.status}${twin.reason ? `:${twin.reason}` : ''}`,
                title: `Event ${r.id} was sent under identifier ${twin.id} and the provider would not count it (${twin.status}${twin.reason ? `: ${twin.reason}` : ''})`,
                expected: fmt(q), actual: '0', measure: 'units', units: q,
                evidence: [ledgerEv, twinEv, { kind: 'model', ref: 'meter model', detail: 'outcome predicted by Billconcile\'s model of the provider\'s rules' }],
              };
              drafts.push(d);
              pushTo(modelDropped, r.customer, d);
              explain(r.customer, q);
            }
            continue;
          }
        }
        if (subs.length === 0) {
          for (const [cust, rs] of groupByCustomer(rows)) {
            const u = rs.reduce((t, x) => t.plus(units(x.quantity)), new D(0));
            const t = r.timestamp ? ledgerTime(r.timestamp) : null;
            if (t !== null && inFlight(t)) {
              // Newer than everything in the send log, and younger than the slowest delivery seen: it may still be
              // on its way. Never a confirmed loss.
              drafts.push({
                category: 'delayed_usage', confidence: 'potential', customer: cust, key: r.id!,
                cause: 'not_yet_sent',
                title: `Event ${r.id} is not in the send log yet: it happened after the log's last event (${iso(sendLogEnd!)})`,
                expected: fmt(u), actual: '0', measure: 'units', units: u,
                evidence: [...rs.map(rowEv), { kind: 'submitted', ref: r.id!, detail: `the send log ends at ${iso(sendLogEnd!)}; events take up to ${duration(slowest)} to arrive` }],
              });
              explain(cust, u);
              continue;
            }
            const pastLog = t !== null && t > evidenceEnd;
            const d: Draft = {
              category: 'missing_usage', confidence: pastLog ? 'potential' : 'confirmed', customer: cust, key: r.id!,
              cause: 'never_sent',
              title: rows.length === 1 ? `Event ${r.id} was never sent to the provider` : `${rs.length} events with identifier ${r.id} were never sent to the provider`,
              expected: fmt(u), actual: '0', measure: 'units', units: u,
              evidence: [...rs.map(rowEv), pastLog
                ? { kind: 'submitted', ref: r.id!, detail: Number.isFinite(evidenceEnd) ? `not in the send log, which ends at ${iso(evidenceEnd)}, before this event` : 'not in the send log, which is empty' }
                : { kind: 'submitted', ref: r.id!, detail: 'no request with this identifier was sent' }],
            };
            drafts.push(d);
            if (pastLog) pushTo(afterLog, cust, d);
            explain(cust, u);
          }
          continue;
        }
        if (rows.length > 1) {
          // The first counted submission covers the first ledger event; each further counted one (sent after the
          // dedupe window) covers one more. The rest were dropped as duplicates.
          const countedSame = subs.filter((e) => e.status === 'counted').length;
          const lost = rows.slice(Math.max(1, countedSame));
          for (const [cust, rs] of groupByCustomer(lost)) {
            const u = rs.reduce((t, x) => t.plus(units(x.quantity)), new D(0));
            const d: Draft = {
              category: 'missing_usage', confidence: 'potential', customer: cust, key: `${r.id}:shared`,
              cause: 'shared_identifier',
              title: `${rows.length} usage events share identifier ${r.id}; the provider keeps ${Math.max(1, countedSame)} and drops ${lost.length} as duplicates`,
              expected: fmt(rows.filter((x) => x.customer === cust).reduce((t, x) => t.plus(units(x.quantity)), new D(0))),
              actual: fmt(rows.filter((x) => x.customer === cust).reduce((t, x) => t.plus(units(x.quantity)), new D(0)).minus(u)),
              measure: 'units', units: u,
              evidence: [...rows.map(rowEv), ...subs.map(ev), { kind: 'model', ref: 'meter model', detail: 'the provider deduplicates by identifier: distinct events need distinct identifiers' }],
            };
            drafts.push(d);
            pushTo(modelDropped, cust, d);
            explain(cust, u);
          }
        }
        const counted = subs.filter((e) => e.status === 'counted');
        const wrongCustomer = counted.filter((e) => e.customer !== r.customer);
        const rightCustomer = counted.filter((e) => e.customer === r.customer);
        if (counted.length > 0) countedFor.add(r.id!);
        for (const e of wrongCustomer) {
          const eq = units(e.quantity);
          drafts.push({
            category: 'customer_attribution', confidence: 'confirmed', customer: r.customer, key: `${r.id}:${e.ref ?? ''}:from`,
            cause: 'wrong_customer',
            title: `Event ${r.id} belongs to ${r.customer} but was billed to ${e.customer}`,
            expected: fmt(q), actual: '0', measure: 'units', units: q,
            evidence: [ledgerEv, ev(e)],
          });
          explain(r.customer, q);
          drafts.push({
            category: 'customer_attribution', confidence: 'confirmed', customer: e.customer, key: `${r.id}:${e.ref ?? ''}:to`,
            cause: 'wrong_customer',
            title: `${e.customer} was billed for event ${r.id}, which belongs to ${r.customer}`,
            expected: '0', actual: fmt(eq), measure: 'units', units: eq.neg(),
            evidence: [ledgerEv, ev(e)],
          });
          explain(e.customer, eq.neg());
        }
        if (rightCustomer.length === 0 && wrongCustomer.length === 0) {
          // Sent but not counted: the reason comes from the meter model, so it is potential until provider totals confirm it.
          const dropped = subs.find((e) => e.customer === r.customer) ?? subs[0]!;
          const delayed = dropped.status === 'late' || dropped.status === 'outside_period' || dropped.reason === 'too_old' || dropped.reason === 'stripe:timestamp_too_far_in_past';
          // Rejected by the provider's own error report: evidence, not a prediction.
          // Every attempt must be in the report: a resend after it may have been accepted.
          const reported = subs.length > 0 && subs.every((e) => e.reportedBy);
          if (!reported && lateMode !== 'not_counted' && subs.every((e) => e.status === 'late')) {
            if (lateMode === 'billed_next_period') { billedNext++; continue; }
            // Counted by the provider (by its timestamp), on no invoice. Not explained against the provider's total,
            // which includes it; the invoice check confirms it.
            const provider = providerWord(input.rules?.provider);
            const d: Draft = {
              category: 'delayed_usage', confidence: 'potential', customer: r.customer, key: r.id!,
              cause: 'late_not_invoiced',
              title: `Event ${r.id} reached ${provider} after this period's invoice was finalized: counted, but not billed`,
              expected: fmt(q), actual: '0', measure: 'units', units: q,
              evidence: [ledgerEv, ...subs.map(ev), { kind: 'model', ref: 'meter model', detail: `${provider} counts events that arrive after the invoice is finalized in its usage totals, but bills them on no invoice` }],
            };
            drafts.push(d);
            pushTo(lateNotInvoiced, r.customer, d);
            continue;
          }
          const d: Draft = {
            category: delayed ? 'delayed_usage' : 'missing_usage', confidence: reported ? 'confirmed' : 'potential', customer: r.customer, key: r.id!,
            cause: `dropped:${dropped.status}${dropped.reason ? `:${dropped.reason}` : ''}`,
            title: delayed
              ? `Event ${r.id} was sent but arrived outside the window the provider bills this period from (${dropped.status}${dropped.reason ? `: ${dropped.reason}` : ''})`
              : reported
                ? `Event ${r.id} was sent but the provider rejected it (${dropped.reason?.replace(/^stripe:/, '').replace(/^http:/, 'HTTP ') ?? dropped.status})`
                : `Event ${r.id} was sent but the provider would not count it (${dropped.status}${dropped.reason ? `: ${dropped.reason}` : ''})`,
            expected: fmt(q), actual: '0', measure: 'units', units: q,
            evidence: [ledgerEv, ...subs.map(ev), reported
              ? { kind: 'provider_rejected', ref: dropped.reportedBy!, detail: dropped.refusedOnSend ? `the provider answered the request with an error: ${dropped.message}` : 'the provider\'s own error report lists this identifier as invalid' }
              : { kind: 'model', ref: 'meter model', detail: 'outcome predicted by Billconcile\'s model of the provider\'s rules' }],
          };
          drafts.push(d);
          if (!reported) pushTo(modelDropped, r.customer, d);
          explain(r.customer, q);
          continue;
        }
        if (rightCustomer.length > 0) {
          const sent = rightCustomer.reduce((s, e) => s.plus(units(e.quantity)), new D(0));
          if (rightCustomer.length > rows.length) {
            // Same identifier counted more often than the ledger has events for it: resent after the dedupe window.
            const extra = rightCustomer.slice(rows.length).reduce((s, e) => s.plus(units(e.quantity)), new D(0));
            drafts.push({
              category: 'duplicate_usage', confidence: 'potential', customer: r.customer, key: `${r.id}:same-id`,
              cause: 'resent_after_window',
              title: `Event ${r.id} was counted ${rightCustomer.length} times for ${rows.length} ledger event${rows.length === 1 ? '' : 's'} (resent after the provider's duplicate window)`,
              expected: fmt(q), actual: fmt(sent), measure: 'units', units: extra.neg(),
              evidence: [ledgerEv, ...rightCustomer.map(ev)],
            });
            explain(r.customer, extra.neg());
          }
          const first = units(rightCustomer[0]!.quantity);
          if (!first.equals(q)) {
            drafts.push({
              category: 'quantity_mismatch', confidence: 'confirmed', customer: r.customer, key: `${r.id}:quantity`,
              cause: 'wrong_quantity',
              title: `Event ${r.id} was sent with quantity ${rightCustomer[0]!.quantity}; the ledger says ${r.quantity}`,
              expected: fmt(q), actual: fmt(first), measure: 'units', units: q.minus(first),
              evidence: [ledgerEv, ev(rightCustomer[0]!)],
            });
            explain(r.customer, q.minus(first));
          }
        }
      }

      // Counted events the ledger does not know: retries under a new identifier, or usage the ledger missed.
      const ledgerKey = new Map<string, string>(); // customer|quantity|time → ledger id
      for (const r of withId) if (r.timestamp && countedFor.has(r.id!) && !ledgerKey.has(`${r.customer}|${new D(r.quantity).toString()}|${ledgerTime(r.timestamp)}`)) ledgerKey.set(`${r.customer}|${new D(r.quantity).toString()}|${ledgerTime(r.timestamp)}`, r.id!);
      for (const e of usageEvents) {
        if (e.status !== 'counted' || ledgerIds.has(e.id) || consumed.has(e)) continue;
        const q = units(e.quantity);
        const twin = ledgerKey.get(`${e.customer}|${new D(e.quantity).toString()}|${parseTimestamp(e.timestamp)}`);
        const ev: Evidence = { kind: 'submitted', ref: e.ref ?? e.id, detail: `${e.customer}: ${e.quantity} at ${e.timestamp}, identifier ${e.id} → counted` };
        if (twin !== undefined) {
          drafts.push({
            category: 'duplicate_usage', confidence: 'potential', customer: e.customer, key: e.id,
            cause: 'retry_new_identifier',
            title: `Event ${e.id} repeats ledger event ${twin} (same customer, quantity and time) under a new identifier, so it was counted twice`,
            expected: '0', actual: fmt(q), measure: 'units', units: q.neg(),
            evidence: [{ kind: 'ledger', ref: twin, detail: 'the original, already counted' }, ev],
          });
        } else {
          drafts.push({
            category: 'not_in_ledger', confidence: 'investigate', customer: e.customer, key: e.id,
            cause: 'not_in_ledger',
            title: `Event ${e.id} was billed but is not in the ledger`,
            expected: '0', actual: fmt(q), measure: 'units', units: q.neg(),
            evidence: [ev],
          });
        }
        explain(e.customer, q.neg());
      }
    }
  }
  if (billedNext > 0) notChecked.push(`${billedNext} ${billedNext === 1 ? 'event' : 'events'} reached ${providerWord(input.rules?.provider)} after this period's invoice: it bills ${billedNext === 1 ? 'it' : 'them'} on the next invoice, so ${billedNext === 1 ? 'it is' : 'they are'} not reported as lost. Check the next invoice.`);
  return { explained, modelTotals, modelDropped, lateNotInvoiced, afterLog, eventLevel };
}
