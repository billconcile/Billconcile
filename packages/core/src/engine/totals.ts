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
  },
): string[] {
  const { input, aggregation, drafts, notChecked, tol, rowUnits, fmt } = ctx;
  const { ledger, unmappedRows, billedSource, billed, invoicesFor, modelDropped, explained, eventLevel } = layers;
  const afterLog = layers.afterLog ?? new Map<string, Draft[]>();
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
      const b = billed.get(c) ?? new D(0);
      const gap = l.minus(b); // positive = units not billed
      // Provider totals confirm model-predicted drops when the provider's shortfall covers them.
      const potentials = modelDropped.get(c) ?? [];
      if (billedSource === 'provider') {
        const predicted = potentials.reduce((s, d) => s.plus(d.units!), new D(0));
        if (gap.greaterThanOrEqualTo(predicted)) {
          for (const d of potentials) {
            d.confidence = 'confirmed';
            d.evidence.push({ kind: 'provider_total', ref: input.providerSource ?? 'provider', detail: `the provider counted ${fmt(b)} for ${c}, ${fmt(gap)} below the ledger, which covers this event` });
          }
        }
      }
      // "Never sent" events after the send log's end: what was billed decides. A shortfall that covers them (beyond
      // what the other findings explain) confirms them; none at all means they were sent after the log was copied.
      const pending = afterLog.get(c) ?? [];
      if (pending.length > 0 && (billedSource === 'provider' || billedSource === 'invoice')) {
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
      const residual = gap.minus(explained.get(c) ?? new D(0));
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
      if (shortfall && billedSource !== 'model') {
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
            // Only the model's prediction reaches here as a shortfall: one counted by the provider or invoiced is confirmed above.
            ? `${fmt(residual)} units in the ledger for ${c} are not billed and no event explains it`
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
