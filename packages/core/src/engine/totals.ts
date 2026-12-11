/**
 * Layer 3 against layer 1: each customer's total in the ledger against what was billed, after the event-level
 * findings. What the events explain is not reported twice; a provider shortfall that covers predicted drops
 * confirms them.
 */
import type { AppUsageRecord, Evidence } from '../assurance.js';
import { D, type Draft, type EngineContext } from './context.js';
import type { BilledSource, InvoiceLayer } from './invoices.js';
import type { Decimal } from 'decimal.js';

export function compareTotals(
  ctx: EngineContext,
  layers: {
    ledger: Map<string, Decimal>; unmappedRows: Map<string, AppUsageRecord[]>; billedSource: BilledSource; billed: Map<string, Decimal>;
    invoicesFor: InvoiceLayer['invoicesFor']; modelDropped: Map<string, Draft[]>; explained: Map<string, Decimal>; eventLevel: boolean;
    /** "Never sent" events dated after the send log's end: confirmed or withdrawn here by what was billed. */
    afterLog?: Map<string, Draft[]>;
    /** "Never sent" events inside the send log's time: kept confirmed only if what was billed shows the shortfall too. */
    absentFromLog?: Map<string, Draft[]>;
    /** Usage quantities on invoices, per customer: the evidence for the above when the provider's count was not read. */
    invoicedUsage?: Map<string, Decimal>;
    /** Customers whose invoiced quantity is the period's usage (engine/invoices.ts): only theirs is such evidence. */
    invoicedUsageExact?: Set<string>;
    /** Customers with ledger rows that have no time (they may belong to another period): never confirmed here. */
    undated?: Set<string>;
    /** Units of ledger rows that repeat another exactly, per customer (engine/ledger.ts): never confirmed. */
    repeated?: Map<string, { rows: number; units: Decimal }>;
    /** Customers whose provider usage could not be read, with why: compared with nothing, reported to investigate. */
    unread?: Map<string, string>;
  },
): string[] {
  const { input, aggregation, drafts, notChecked, tol, rowUnits, fmt } = ctx;
  const { ledger, unmappedRows, billedSource, billed, invoicesFor, modelDropped, explained, eventLevel } = layers;
  const afterLog = layers.afterLog ?? new Map<string, Draft[]>();
  const absentFromLog = layers.absentFromLog ?? new Map<string, Draft[]>();
  const undated = layers.undated ?? new Set<string>();
  const repeated = layers.repeated ?? new Map<string, { rows: number; units: Decimal }>();
  const unread = layers.unread ?? new Map<string, string>();
  const { warnings } = ctx;
  for (const [c, rows] of unmappedRows) {
    const u = aggregation === 'last' ? new D(rows.at(-1)!.quantity) : rows.reduce((t, r) => t.plus(rowUnits(r)), new D(0));
    drafts.push({
      category: 'unmapped_customer', confidence: 'investigate', customer: c, key: 'unmapped',
      cause: 'unmapped_customer',
      title: `${c} has ${fmt(u)} units of usage but no ${input.unmapped!.provider} customer in ${input.unmapped!.source}: add it to the map, or set the customer up for billing`,
      expected: fmt(u), actual: '0', measure: 'units', units: u,
      evidence: [{ kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${rows.reduce((n, r) => n + (r.count ?? 1), 0)} rows, ${fmt(u)} units` }, { kind: 'model', ref: input.unmapped!.source, detail: `no ${input.unmapped!.provider} customer is mapped to ${c}` }],
    });
  }
  const customers = [...new Set([...ledger.keys(), ...billed.keys(), ...invoicesFor.keys()])].sort();

  // Totals: ledger vs billed, after event-level findings.
  if (billedSource) {
    for (const c of customers) {
      const l = ledger.get(c) ?? new D(0);
      const why = billedSource === 'provider' ? unread.get(c) : undefined;
      if (why !== undefined) {
        // Nothing to compare with: what the events already prove stands; the rest is unknown.
        const rest = l.minus(explained.get(c) ?? new D(0));
        if (rest.abs().greaterThan(tol)) {
          drafts.push({
            category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'total',
            cause: 'provider_unread',
            title: `${input.providerSource ?? 'The provider'} gave no usage for ${c} (${why}), so ${fmt(rest)} units in the ledger could not be compared`,
            expected: fmt(l), actual: 'unknown', measure: 'units', units: rest,
            evidence: [
              { kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: ${fmt(l)} billable units in the period` },
              { kind: 'provider_total', ref: input.providerSource ?? 'provider', detail: `${c}: ${why}` },
            ],
          });
        }
        continue;
      }
      const b = billed.get(c) ?? new D(0);
      const gap = l.minus(b); // positive = units not billed
      const potentials = modelDropped.get(c) ?? [];
      // "Never sent" events inside the send log's time. The log's silence alone is not proof: a send log is written
      // after the request and can miss a line (a crash between the two, a failed write, a sender that does not log).
      // Where the provider's count or an invoice was read, it must show the shortfall as well. If it covers these
      // events (beyond what the certain findings explain) they stay confirmed; if it shows none, the gap is in the
      // log and nothing is reported; in between, they cannot all be missing, so none is confirmed.
      // An invoice is such evidence only when its quantity is this period's usage: one that reaches outside the
      // period (a month-to-date draft read for a day) or shows no quantity leaves the findings on the log's word.
      const absent = absentFromLog.get(c) ?? [];
      const invoiceProves = Boolean(layers.invoicedUsageExact?.has(c));
      const proof: { kind: 'provider' | 'invoice'; total: Decimal } | null = billedSource === 'provider' ? { kind: 'provider', total: b }
        : billedSource === 'invoice' ? (invoiceProves ? { kind: 'invoice', total: b } : null)
        : billedSource === 'model' && invoiceProves && layers.invoicedUsage?.has(c) ? { kind: 'invoice', total: layers.invoicedUsage.get(c)! } : null;
      if (absent.length > 0 && proof && !undated.has(c)) {
        const sum = (ds: Draft[]) => ds.reduce((s, d) => s.plus(d.units!), new D(0));
        const claimed = sum(absent);
        const shortfall = l.minus(proof.total);
        // Against the provider's count, sent events the model predicts dropped (and events after the log's end) may
        // be part of the shortfall too: they do not reduce what is left for these. Against an invoice read beside
        // the model's totals, only these events were explained from the ledger, so the whole shortfall is theirs.
        const certain = proof.kind === billedSource ? (explained.get(c) ?? new D(0)).minus(claimed).minus(sum(potentials)).minus(sum(afterLog.get(c) ?? [])) : new D(0);
        const room = shortfall.minus(certain);
        const fromInvoice = proof.kind === 'invoice';
        const source = (fromInvoice ? input.invoicesSource : input.providerSource) ?? (fromInvoice ? 'invoice' : 'provider');
        const says = `${fromInvoice ? 'the invoice bills' : 'the provider counted'} ${fmt(proof.total)} for ${c}`;
        if (room.greaterThanOrEqualTo(claimed.minus(tol))) {
          for (const d of absent) d.evidence.push({ kind: fromInvoice ? 'invoice' : 'provider_total', ref: source, detail: `${says}, ${fmt(shortfall)} below the ledger, which covers this event` });
        } else if (room.lessThanOrEqualTo(tol)) {
          for (const d of absent) drafts.splice(drafts.indexOf(d), 1);
          // Against the model's totals (which lack these events too) they still explain the model's own gap.
          if (proof.kind === billedSource) explained.set(c, (explained.get(c) ?? new D(0)).minus(claimed));
          warnings.push(`${absent.length} ${absent.length === 1 ? 'event' : 'events'} for ${c} ${absent.length === 1 ? 'is' : 'are'} not in the send log, but ${says}, which leaves no usage unaccounted for: the send log has a gap (a crash or a failed write between a request and its log line, or a sender that does not write to it), so ${absent.length === 1 ? 'it is' : 'they are'} not reported as never sent.`);
        } else {
          for (const d of absent) {
            d.confidence = 'potential';
            d.evidence.push({ kind: fromInvoice ? 'invoice' : 'provider_total', ref: source, detail: `${says}, only ${fmt(room)} units short of the ledger for these ${fmt(claimed)}: not all of them can be missing, and the send log may have a gap` });
          }
          if (proof.kind === billedSource) explained.set(c, (explained.get(c) ?? new D(0)).minus(claimed).plus(room));
        }
      }
      // Provider totals confirm model-predicted drops when the provider's shortfall covers them, beyond what the
      // other findings already explain (a never-sent event explains its own units; it cannot also prove a drop).
      if (billedSource === 'provider') {
        const predicted = potentials.reduce((s, d) => s.plus(d.units!), new D(0));
        const afterLogUnits = (afterLog.get(c) ?? []).reduce((s, d) => s.plus(d.units!), new D(0));
        const otherExplained = (explained.get(c) ?? new D(0)).minus(predicted).minus(afterLogUnits);
        if (!undated.has(c) && predicted.isPositive() && gap.minus(otherExplained).greaterThanOrEqualTo(predicted)) {
          for (const d of potentials) {
            d.confidence = 'confirmed';
            d.evidence.push({ kind: 'provider_total', ref: input.providerSource ?? 'provider', detail: `the provider counted ${fmt(b)} for ${c}, ${fmt(gap)} below the ledger, which covers this event` });
          }
        }
      }
      // "Never sent" events after the send log's end: what was billed decides. A shortfall that covers them (beyond
      // what the other findings explain) confirms them; none at all means they were sent after the log was copied.
      const pending = afterLog.get(c) ?? [];
      if (pending.length > 0 && !undated.has(c) && (billedSource === 'provider' || billedSource === 'invoice')) {
        const predicted = pending.reduce((s, d) => s.plus(d.units!), new D(0));
        const otherExplained = (explained.get(c) ?? new D(0)).minus(predicted);
        const room = gap.minus(otherExplained);
        const source = (billedSource === 'provider' ? input.providerSource : input.invoicesSource) ?? billedSource;
        if (room.greaterThanOrEqualTo(predicted)) {
          for (const d of pending) {
            d.confidence = 'confirmed';
            d.evidence.push({ kind: billedSource === 'provider' ? 'provider_total' : 'invoice', ref: source, detail: `${billedSource === 'provider' ? 'the provider counted' : 'the invoice bills'} ${fmt(b)} for ${c}, ${fmt(gap)} below the ledger, which covers this event` });
          }
        } else if (room.lessThanOrEqualTo(tol)) {
          for (const d of pending) drafts.splice(drafts.indexOf(d), 1);
          explained.set(c, otherExplained);
          warnings.push(`${pending.length} ${pending.length === 1 ? 'event' : 'events'} for ${c} after the send log's end ${pending.length === 1 ? 'is' : 'are'} not in the send log, but ${billedSource === 'provider' ? 'the provider counted' : 'the invoice bills'} ${c}'s full usage: ${pending.length === 1 ? 'it was' : 'they were'} sent after the log was copied, so ${pending.length === 1 ? 'it is' : 'they are'} not reported.`);
        }
      }
      // A customer with no invoice at all is reported once, as missing_invoice.
      if (billedSource === 'invoice' && !invoicesFor.has(c)) continue;
      let residual = gap.minus(explained.get(c) ?? new D(0));
      if (residual.abs().lessThanOrEqualTo(tol) || residual.isZero()) continue;
      const fromProvider = billedSource === 'provider';
      const shortfall = residual.isPositive();
      const evidence: Evidence[] = [
        { kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: ${fmt(l)} billable units in the period` },
        { kind: billedSource === 'provider' ? 'provider_total' : billedSource === 'invoice' ? 'invoice' : 'model', ref: (billedSource === 'provider' ? input.providerSource : billedSource === 'invoice' ? input.invoicesSource : input.submittedSource) ?? billedSource, detail: `${c}: ${fmt(b)} units billed` },
      ];
      if (eventLevel) evidence.push({ kind: 'model', ref: 'events', detail: `event-by-event findings explain ${fmt(explained.get(c) ?? new D(0))} of the ${fmt(gap)} difference` });
      // A shortfall against what the provider counted or invoiced is the same fact with or without a send log: the
      // ledger has usage that is not billed. A send log adds detail; it must not weaken the finding (the accuracy
      // benchmark found it did). Only the model's own prediction is not proof.
      // Without event matching, repeated ledger rows are part of the shortfall: up to their units it may be the export
      // repeating rows (no loss) or an ID that repeats (lost), so that part is potential and only the rest is confirmed.
      const rep = !eventLevel && shortfall && billedSource !== 'model' && !undated.has(c) ? repeated.get(c) : undefined;
      if (rep?.units.isPositive()) {
        const maybe = D.min(residual, rep.units);
        drafts.push({
          category: 'missing_usage', confidence: 'potential', customer: c, key: 'repeated',
          cause: 'ledger_duplicate',
          title: `${fmt(maybe)} of the units ${billedSource === 'invoice' ? 'the invoice' : 'the provider'} did not count for ${c} come from ${rep.rows} ledger rows that repeat another row exactly (same ID, quantity and time)`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: maybe,
          evidence: [...evidence, { kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${rep.rows} rows repeat another exactly, ${fmt(rep.units)} units: repeated export rows (nothing lost) or distinct usage under an ID that repeats (lost)` }],
        });
        if (residual.minus(maybe).abs().lessThanOrEqualTo(tol)) continue;
        residual = residual.minus(maybe);
      }
      if (shortfall && billedSource !== 'model' && !undated.has(c)) {
        drafts.push({
          category: 'missing_usage', confidence: 'confirmed', customer: c, key: 'total',
          cause: 'provider_shortfall',
          title: `The ${billedSource === 'invoice' ? 'invoice' : 'provider'} counted ${fmt(residual)} units less than the ledger for ${c}${eventLevel ? ', beyond what the event-by-event findings explain' : ''}`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: residual, evidence,
        });
      } else {
        drafts.push({
          category: 'unexplained_difference', confidence: 'investigate', customer: c, key: 'total',
          cause: 'unexplained',
          title: shortfall
            // Only the model's prediction, or a customer with undated rows, reaches here as a shortfall: others are confirmed above.
            ? undated.has(c)
              ? `${fmt(residual)} units in the ledger for ${c} are not billed, but some of ${c}'s ledger rows have no time and may belong to another period`
              : `${fmt(residual)} units in the ledger for ${c} are not billed and no event explains it`
            : `${fmt(residual.neg())} units billed to ${c} beyond the ledger and no event explains it${fromProvider && input.submitted ? ' (the provider counted more than the requests sent predict)' : ''}`,
          expected: fmt(l), actual: fmt(b), measure: 'units', units: residual, evidence,
        });
      }
    }
  } else {
    notChecked.push('Billed usage: no recording, provider totals or invoices were given, so only the expected bill was calculated.');
  }
  return customers;
}
