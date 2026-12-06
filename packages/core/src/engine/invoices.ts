/**
 * Layer 4: the invoices. First the lines that belong to the period, per customer; then the checks against the
 * plan: quantities, usage prices, minimum charges, base fees, missing invoices.
 */
import { calculateInvoice } from '@billconcile/pricing-engine';
import type { CustomerSummary, Evidence, NormalizedInvoice, Period } from '../assurance.js';
import { parseTimestamp } from '../meter.js';
import { D, pushTo, type Draft, type EngineContext } from './context.js';
import type { Decimal } from 'decimal.js';

export type BilledSource = CustomerSummary['billedSource'];

/** The invoice lines in the period, per customer, and what they invoiced. */
/** Invoice statuses whose amounts can still change (any provider, any case). */
const OPEN_STATUSES = new Set(['draft', 'pending']);

export function collectInvoices(ctx: EngineContext, billedSource: BilledSource) {
  const { input, start, end, warnings, notChecked } = ctx;
  const invoicesFor = new Map<string, NormalizedInvoice[]>();
  const overlaps = (p: Period) => {
    const s = parseTimestamp(p.start);
    const e = parseTimestamp(p.end);
    return s !== null && e !== null && s < end && e > start;
  };
  const contained = (p: Period) => parseTimestamp(p.start)! >= start && parseTimestamp(p.end)! <= end;
  for (const inv of input.invoices ?? []) {
    // One invoice can hold several periods (Stripe bills usage in arrears and fees in advance on the same
    // invoice), so lines with their own period are kept only when that period overlaps this one.
    const lines = inv.lines.filter((l) => (l.period ? overlaps(l.period) : overlaps(inv.period)));
    if (lines.length === 0 && !(inv.lines.length === 0 && overlaps(inv.period))) continue;
    for (const l of lines) {
      if (l.kind === 'usage' && l.period && !contained(l.period)) warnings.push(`Invoice ${inv.id} line ${l.id} covers ${l.period.start} – ${l.period.end}, which is not inside the reconciliation period; compare the same billing periods.`);
    }
    pushTo(invoicesFor, inv.customer, { ...inv, lines });
  }
  // Customers whose usage for the period is already on a finalized invoice: usage sent now is not billed on it.
  // Statuses compared without case: Metronome writes DRAFT, the others draft.
  const invoiceClosed = new Set([...invoicesFor].filter(([, invs]) => invs.some((i) => !OPEN_STATUSES.has((i.status ?? '').toLowerCase()) && i.lines.some((l) => l.kind === 'usage'))).map(([c]) => c));
  const invoicedUsage = new Map<string, Decimal>();
  // Some providers (Polar) show usage charges without their quantity: those invoices are priced at what the
  // provider counted, and their quantity is not compared.
  const quantityUnknown = new Set<string>();
  for (const [c, invs] of invoicesFor) {
    const usageLines = invs.flatMap((i) => i.lines).filter((l) => l.kind === 'usage');
    if (usageLines.some((l) => l.quantity === undefined)) quantityUnknown.add(c);
    invoicedUsage.set(c, usageLines.reduce((s, l) => s.plus(l.quantity ?? '0'), new D(0)));
  }
  if (quantityUnknown.size > 0) {
    notChecked.push(`Invoice quantities for ${quantityUnknown.size} customer${quantityUnknown.size === 1 ? '' : 's'}: the invoices show usage amounts without quantities, so amounts are checked against what the provider counted.`);
  }
  if (!billedSource && input.invoices && quantityUnknown.size > 0 && !input.submitted) {
    notChecked.push('Usage charges on invoices without quantities need what the provider counted (its usage totals) to be checked.');
  }
  return { invoicesFor, invoiceClosed, invoicedUsage, quantityUnknown };
}

export type InvoiceLayer = ReturnType<typeof collectInvoices>;

/** Checks each customer's invoices against the plan. Returns what each customer was invoiced in total. */
export function checkInvoices(ctx: EngineContext, customers: string[], ledger: Map<string, Decimal>, billedSource: BilledSource, billed: Map<string, Decimal>, inv: InvoiceLayer, lateNotInvoiced: Map<string, Draft[]> = new Map()) {
  const { input, end, drafts, notChecked, currency, tol, fmt, toMajor, planFor, price, digits } = ctx;
  const { invoicesFor, invoicedUsage, quantityUnknown } = inv;
  const invoiceTotals = new Map<string, number>();
  {
    // Before the period ends, its usage is not invoiced yet: a missing invoice is expected, not a finding.
    const periodOpen = (parseTimestamp(input.detectedAt) ?? Date.now()) < end;
    let notYetInvoiced = 0;
    for (const c of customers) {
      const invs = invoicesFor.get(c) ?? [];
      const expectedUsage = ledger.get(c) ?? new D(0);
      if (invs.length === 0) {
        const expectedMinor = price(c, expectedUsage);
        if (expectedMinor > 0 && periodOpen) notYetInvoiced++;
        else if (expectedMinor > 0) {
          drafts.push({
            // Potential, priced at the plan: the money is known, the cause is not (the invoice may be issued later,
            // or sit in another period's file). Unpriced, it never showed in revenue at risk.
            category: 'missing_invoice', confidence: 'potential', customer: c, key: 'invoice',
            cause: 'missing_invoice',
            title: `No invoice for ${c} covers the period, but the plan charges ${toMajor(expectedMinor)} ${currency.toUpperCase()} for its usage`,
            expected: String(expectedMinor), actual: '0', measure: 'amount_minor', amountMinor: expectedMinor,
            method: `The plan's charge for ${fmt(expectedUsage)} units, which no invoice for the period bills. Potential: the invoice may not be issued yet.`,
            evidence: [{ kind: 'ledger', ref: input.usageSource ?? 'ledger', detail: `${c}: ${fmt(expectedUsage)} units` }],
          });
        }
        continue;
      }
      invoiceTotals.set(c, invs.reduce((s, i) => s + i.lines.reduce((t, l) => t + l.amountMinor, 0), 0));
      const lines = invs.flatMap((i) => i.lines.map((l) => ({ ...l, invoice: i })));
      const usageLines = lines.filter((l) => l.kind === 'usage');
      const noQty = quantityUnknown.has(c);
      if (noQty && (billedSource === 'invoice' || !billedSource)) continue;
      const invQty = noQty ? (billed.get(c) ?? new D(0)) : (invoicedUsage.get(c) ?? new D(0));
      const invEvidence: Evidence[] = usageLines.map((l) => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'usage'}: quantity ${l.quantity ?? '?'}, ${toMajor(l.amountMinor)} ${l.invoice.currency.toUpperCase()}` }));
      const wrongCurrency = invs.filter((i) => i.currency !== currency);
      if (wrongCurrency.length > 0) {
        drafts.push({
          category: 'pricing', confidence: 'investigate', customer: c, key: 'currency',
          cause: 'currency',
          title: `Invoice ${wrongCurrency.map((i) => i.id).join(', ')} is in ${wrongCurrency[0]!.currency.toUpperCase()}, the plan is in ${currency.toUpperCase()}`,
          expected: currency, actual: wrongCurrency[0]!.currency, measure: 'amount_minor', amountMinor: null, method: 'Not priced: different currencies.',
          evidence: invEvidence,
        });
        continue;
      }
      // Invoice quantity vs what the provider counted (when layer 3 is not the invoice itself).
      if (!noQty && (billedSource === 'provider' || billedSource === 'model')) {
        let b = billed.get(c) ?? new D(0);
        // Late events the provider counted but bills on no invoice explain the invoice being short by their units.
        // When they cover the shortfall, the invoice and the provider's count together confirm them (one finding each,
        // instead of a separate invoice-quantity finding for the same units).
        const late = lateNotInvoiced.get(c) ?? [];
        const lateUnits = late.reduce((s, d) => s.plus(d.units!), new D(0));
        if (late.length > 0 && b.minus(invQty).greaterThanOrEqualTo(lateUnits.minus(tol))) {
          for (const d of late) {
            if (billedSource === 'provider') d.confidence = 'confirmed';
            d.evidence.push({ kind: 'invoice', ref: usageLines.map((l) => `${l.invoice.id}/${l.id}`).join(', ') || 'invoice', detail: `the invoice bills ${fmt(invQty)} units; the ${billedSource === 'provider' ? 'provider' : 'model'} counted ${fmt(b)}, which includes this event` });
          }
          b = b.minus(lateUnits);
        }
        if (!invQty.minus(b).abs().lessThanOrEqualTo(tol)) {
          const amount = price(c, b) - price(c, invQty);
          drafts.push({
            category: 'invoice_quantity', confidence: billedSource === 'provider' ? 'confirmed' : 'potential', customer: c, key: 'invoice-quantity',
            cause: 'invoice_quantity',
            title: `The invoice bills ${fmt(invQty)} units; the ${billedSource === 'provider' ? 'provider' : 'model'} counted ${fmt(b)}`,
            expected: fmt(b), actual: fmt(invQty), measure: 'units', amountMinor: amount,
            method: `price(${fmt(b)}) − price(${fmt(invQty)}) with plan ${planFor(c).name}`,
            evidence: invEvidence,
          });
        }
      }
      // Pricing: re-price the invoice's own quantity with the plan.
      const expected = calculateInvoice(planFor(c).model, { usage: D.max(invQty, 0).toString() });
      const expectedUsageMinor = expected.lines.filter((l) => l.kind === 'usage' || l.kind === 'tier_flat_fee').reduce((s, l) => s + l.amountMinor, 0);
      const actualUsageMinor = usageLines.reduce((s, l) => s + l.amountMinor, 0);
      if (expectedUsageMinor !== actualUsageMinor) {
        const diff = expectedUsageMinor - actualUsageMinor;
        const overage = actualUsageMinor === 0 && expectedUsageMinor > 0;
        drafts.push({
          category: overage ? 'unbilled_overage' : 'pricing', confidence: 'confirmed', customer: c, key: 'usage-amount',
          cause: overage ? 'unbilled_overage' : 'usage_price',
          title: overage
            ? `${c} used ${fmt(invQty)} units (${expected.billableUnits} above the allowance) but the invoice has no usage charge`
            : `The invoice charges ${toMajor(actualUsageMinor)} for ${fmt(invQty)} units; plan ${planFor(c).name} prices them at ${toMajor(expectedUsageMinor)}`,
          expected: String(expectedUsageMinor), actual: String(actualUsageMinor), measure: 'amount_minor', amountMinor: diff,
          method: `plan ${planFor(c).name} applied to ${noQty ? `what the provider counted (${fmt(invQty)}; the invoice shows no quantity)` : `the invoice's own quantity (${fmt(invQty)})`}: ${expected.lines.filter((l) => l.kind === 'usage' || l.kind === 'tier_flat_fee').map((l) => `${l.description} ${l.amount}`).join(' + ') || '0'}; minus the invoiced usage amount`,
          evidence: invEvidence,
        });
      }
      if (planFor(c).model.minimumCharge !== undefined) {
        // The minimum true-up the plan calls for at the invoice's own usage, against the invoice's minimum lines.
        const expectedMin = expected.lines.filter((l) => l.kind === 'minimum_adjustment').reduce((s, l) => s + l.amountMinor, 0);
        const minLines = lines.filter((l) => l.kind === 'minimum');
        const actualMin = minLines.reduce((s, l) => s + l.amountMinor, 0);
        if (expectedMin !== actualMin) {
          // No minimum line at all may be a provider that charges minimums another way: potential, not confirmed.
          const shown = minLines.length > 0;
          drafts.push({
            category: 'pricing', confidence: shown ? 'confirmed' : 'potential', customer: c, key: 'minimum',
            cause: 'minimum',
            title: shown
              ? `The invoice tops up to the minimum by ${toMajor(actualMin)}; plan ${planFor(c).name} calls for ${toMajor(expectedMin)}`
              : `Plan ${planFor(c).name} calls for a minimum top-up of ${toMajor(expectedMin)} and the invoice has no minimum line`,
            expected: String(expectedMin), actual: String(actualMin), measure: 'amount_minor', amountMinor: expectedMin - actualMin,
            method: `plan minimum charge ${planFor(c).model.minimumCharge} minus the charges before it, at the invoice's own quantity; minus the invoice's minimum lines`,
            evidence: minLines.length ? minLines.map((l) => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'minimum'}: ${toMajor(l.amountMinor)}` })) : invEvidence,
          });
        }
      }
      if (planFor(c).model.baseFee !== undefined) {
        const expectedBase = expected.lines.filter((l) => l.kind === 'base_fee').reduce((s, l) => s + l.amountMinor, 0);
        const baseLines = lines.filter((l) => l.kind === 'base_fee');
        const actualBase = baseLines.reduce((s, l) => s + l.amountMinor, 0);
        if (baseLines.length > 0 && expectedBase !== actualBase) {
          drafts.push({
            category: 'pricing', confidence: 'confirmed', customer: c, key: 'base-fee',
            cause: 'base_fee',
            title: `The invoice charges a base fee of ${toMajor(actualBase)}; plan ${planFor(c).name} says ${toMajor(expectedBase)}`,
            expected: String(expectedBase), actual: String(actualBase), measure: 'amount_minor', amountMinor: expectedBase - actualBase,
            method: 'plan base fee minus invoiced base fee lines',
            evidence: baseLines.map((l) => ({ kind: 'invoice', ref: `${l.invoice.id}/${l.id}`, detail: `${l.description ?? 'base fee'}: ${toMajor(l.amountMinor)}` })),
          });
        }
      }
    }
    if (notYetInvoiced) notChecked.push(`Invoices for ${notYetInvoiced} customer${notYetInvoiced === 1 ? '' : 's'}: the period has not ended, so their usage is not invoiced yet.`);
    // Discounts and credits have no model in the plan: say how much they took off, so nobody has to guess.
    const allLines = [...invoicesFor.values()].flat().flatMap((i) => (i.currency === currency ? i.lines : []));
    const off = (k: string) => allLines.filter((l) => l.kind === k).reduce((s, l) => s + l.amountMinor, 0);
    const discounts = off('discount');
    const credits = off('credit');
    // Agreed discounts (customer terms): the discount each invoice should carry, from its own charges. Potential,
    // not confirmed: a coupon may apply to some lines only, or round differently.
    const terms = input.customerTerms ?? {};
    let discountsChecked = 0;
    for (const c of customers) {
      const invs = (invoicesFor.get(c) ?? []).filter((i) => i.currency === currency);
      if (invs.length === 0) continue;
      const lines = invs.flatMap((i) => i.lines.map((l) => ({ ...l, invoice: i })));
      const charged = lines.filter((l) => l.kind === 'usage' || l.kind === 'base_fee' || l.kind === 'minimum').reduce((s, l) => s + l.amountMinor, 0);
      const actual = -lines.filter((l) => l.kind === 'discount').reduce((s, l) => s + l.amountMinor, 0);
      const pct = terms[c]?.discountPercent;
      if (pct === undefined) continue;
      discountsChecked++;
      const expected = new D(charged).times(pct).div(100).toDecimalPlaces(0, D.ROUND_HALF_UP).toNumber();
      if (Math.abs(expected - actual) <= 1) continue; // a provider may round a discount per line
      drafts.push({
        category: 'pricing', confidence: 'potential', customer: c, key: 'discount',
        cause: 'wrong_discount',
        title: actual > expected
          ? `The invoices discount ${toMajor(actual)}; ${c}'s agreed ${pct}% of ${toMajor(charged)} is ${toMajor(expected)}`
          : `The invoices discount ${toMajor(actual)}; ${c}'s agreed ${pct}% of ${toMajor(charged)} is ${toMajor(expected)}: more was billed than agreed`,
        expected: String(expected), actual: String(actual), measure: 'amount_minor', amountMinor: actual - expected,
        method: `agreed discount (${pct}% of the usage, base fee and minimum lines, rounded half up) minus the invoices' discount lines; potential: the coupon may cover some lines only`,
        evidence: [
          { kind: 'model', ref: input.customerTermsSource ?? 'customer terms', detail: `${c}: ${pct}% discount` },
          ...invs.map((i) => ({ kind: 'invoice' as const, ref: i.id, detail: `charges ${toMajor(i.lines.filter((l) => l.kind === 'usage' || l.kind === 'base_fee' || l.kind === 'minimum').reduce((s, l) => s + l.amountMinor, 0))}, discount ${toMajor(-i.lines.filter((l) => l.kind === 'discount').reduce((s, l) => s + l.amountMinor, 0))}` })),
        ],
      });
    }
    // Prepaid credits (--credits): an invoice should use the customer's balance on its usage, up to the balance.
    // More than that is revenue given away; less, and the customer paid cash for usage their credit covered. Potential:
    // credits granted during the period, or credits limited to some prices, can explain either.
    const balances = input.creditBalances ?? {};
    let creditsChecked = 0;
    const startMs = parseTimestamp(input.period.start) ?? 0;
    for (const c of customers) {
      const b = balances[c];
      if (!b) continue;
      const invs = (invoicesFor.get(c) ?? []).filter((i) => i.currency === currency);
      if (invs.length === 0) continue;
      const exp = b.expiresAt ? parseTimestamp(b.expiresAt) : null;
      if (exp !== null && exp < end) {
        if (exp > startMs) notChecked.push(`Prepaid credit for ${c}: it expires inside the period, so how much the invoice could use is not checked.`);
        else creditsChecked++; // expired before the period: nothing is available
        if (exp > startMs) continue;
      } else creditsChecked++;
      const available = exp !== null && exp <= startMs ? 0 : new D(b.balance).times(new D(10).pow(digits)).toDecimalPlaces(0, D.ROUND_HALF_UP).toNumber();
      const lines = invs.flatMap((i) => i.lines);
      const usageCharges = lines.filter((l) => l.kind === 'usage').reduce((s, l) => s + l.amountMinor, 0);
      const discountsOff = lines.filter((l) => l.kind === 'discount').reduce((s, l) => s + l.amountMinor, 0);
      const applicable = Math.max(0, usageCharges + discountsOff);
      const applied = -lines.filter((l) => l.kind === 'credit').reduce((s, l) => s + l.amountMinor, 0);
      const expected = Math.min(available, applicable);
      if (Math.abs(applied - expected) <= 1) continue;
      const over = applied > expected;
      drafts.push({
        category: 'pricing', confidence: 'potential', customer: c, key: 'credit',
        cause: over ? 'credit_overapplied' : 'credit_not_applied',
        title: over
          ? `The invoices use ${toMajor(applied)} of prepaid credit; ${c} had ${toMajor(available)} for ${toMajor(applicable)} of usage, so at most ${toMajor(expected)} applies`
          : `The invoices use ${toMajor(applied)} of prepaid credit; ${c} had ${toMajor(available)} for ${toMajor(applicable)} of usage, so ${toMajor(expected)} should apply: the customer paid for usage their credit covered`,
        expected: String(expected), actual: String(applied), measure: 'amount_minor', amountMinor: applied - expected,
        method: `the smaller of the credit balance at the start of the period and the usage charges after discounts, minus the invoices' credit lines; potential: credits granted during the period, or limited to some prices, can explain it`,
        evidence: [
          { kind: 'model', ref: input.creditBalancesSource ?? 'credit balances', detail: `${c}: ${toMajor(available)} ${currency.toUpperCase()} of prepaid credit at the start of the period${b.expiresAt ? `, expiring ${b.expiresAt}` : ''}` },
          ...invs.map((i) => ({ kind: 'invoice' as const, ref: i.id, detail: `usage ${toMajor(i.lines.filter((l) => l.kind === 'usage').reduce((s, l) => s + l.amountMinor, 0))}, credit applied ${toMajor(-i.lines.filter((l) => l.kind === 'credit').reduce((s, l) => s + l.amountMinor, 0))}` })),
        ],
      });
    }
    if (creditsChecked) notChecked.push(`Prepaid credit is checked against the balance at the start of the period for ${creditsChecked} customer${creditsChecked === 1 ? '' : 's'}, on usage charges only: credit granted during the period is not known.`);
    const extras = [discounts ? `discounts ${toMajor(Math.abs(discounts))}` : '', credits ? `credits ${toMajor(Math.abs(credits))}` : ''].filter(Boolean);
    notChecked.push(`${discountsChecked ? `Discounts are checked against the agreed terms for ${discountsChecked} customer${discountsChecked === 1 ? '' : 's'}; other discounts, credits` : 'Discounts, credits'}, proration and tax on invoices are not compared with the plan${extras.length ? ` (these invoices carry ${extras.join(' and ')} ${currency.toUpperCase()})` : ''}.`);
  }
  return invoiceTotals;
}
