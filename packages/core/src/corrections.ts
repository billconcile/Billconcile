/**
 * The corrections pack: what to do about a report's findings, as files a person reviews and then sends or bills
 * themselves. Billconcile never sends them (no usage is submitted and no invoice changed without the customer's
 * explicit action).
 *
 * - resend.jsonl: the usage events to send again, one request per line in the recording format
 *   ({ provider, body }), so the body is exactly what the provider's ingest API takes and the file can itself be
 *   checked against the provider's rules. Each keeps its ledger ID as the identifier: sending the file twice
 *   bills once.
 * - cancel.jsonl: duplicates to cancel while the provider still allows it (Stripe meter event adjustments).
 * - charges.csv: amounts to bill or credit by hand (too late to send, wrong price, unbilled overage).
 *
 * Only confirmed, open findings become corrections. Potential findings are listed to confirm first: acting on a
 * prediction can bill twice (a resend of an event the provider did count under another identifier).
 */
import { DIAGNOSTIC_NOTICE } from './notice.js';
import { parseTimestamp } from './meter.js';
import type { AssuranceReport, Discrepancy } from './assurance.js';
import type { LedgerRow } from './reconcile.js';

export interface CorrectionsOptions {
  /** stripe, metronome, lago, orb, openmeter, polar; anything else writes Billconcile events. */
  provider: string;
  eventName: string;
  /** The ledger the report was made from (the rows are what gets resent). */
  usage: LedgerRow[];
  /** Your customer ID → the provider's, when a customer map was used. */
  toProvider?: (customer: string) => string | undefined;
  /** Stripe payload keys. */
  customerKey?: string;
  valueKey?: string;
  /** Where other providers take the quantity (properties, metadata or data). Unset: events are counted. */
  quantityProperty?: string;
}

export interface CorrectionLine { finding: string; customer: string; deadline?: string; line: string }
export interface Charge { finding: string; customer: string; providerCustomer: string; customerName: string; kind: 'charge' | 'credit'; amount: string; currency: string; reason: string; confidence: string; /** start..end, the period the finding is about. */ period: string }
export interface ManualItem { finding: string; customer: string; amount: string | null; action: string; text: string; why: string }

export interface CorrectionsPack {
  resend: CorrectionLine[];
  cancel: CorrectionLine[];
  charges: Charge[];
  /** Confirmed findings whose correction can't be written as a file: done by hand, following the advice. */
  manual: ManualItem[];
  /** Potential findings: confirm in the provider before acting. */
  toConfirm: ManualItem[];
  currency: string;
}

const unix = (t: string) => Math.floor((parseTimestamp(t) ?? (/^\d+$/.test(t) ? Number(t) * 1000 : NaN)) / 1000);
const isoOf = (t: string) => {
  const ms = parseTimestamp(t) ?? (/^\d+$/.test(t) ? Number(t) * 1000 : NaN);
  return Number.isNaN(ms) ? t : new Date(ms).toISOString().replace('.000Z', 'Z');
};

/** One request that sends this ledger row, in the provider's ingest shape. Null when the provider needs more. */
function requestFor(o: CorrectionsOptions, row: LedgerRow, customer: string): { provider: string; body: unknown } | string {
  const id = row.id!;
  const q = row.quantity;
  const props = o.quantityProperty ? { [o.quantityProperty.replace(/^\$\./, '')]: q } : {};
  const ts = row.timestamp ?? '';
  switch (o.provider) {
    case 'stripe':
      return { provider: 'stripe', body: { event_name: o.eventName, identifier: id, timestamp: String(unix(ts)), payload: { [o.customerKey ?? 'stripe_customer_id']: customer, [o.valueKey ?? 'value']: q } } };
    case 'metronome':
      return { provider: 'metronome', body: [{ transaction_id: id, customer_id: customer, event_type: o.eventName, timestamp: isoOf(ts), properties: props }] };
    case 'orb':
      return { provider: 'orb', body: { events: [{ idempotency_key: id, external_customer_id: customer, event_name: o.eventName, timestamp: isoOf(ts), properties: props }] } };
    case 'polar':
      return { provider: 'polar', body: { events: [{ name: o.eventName, external_customer_id: customer, external_id: id, timestamp: isoOf(ts), metadata: props }] } };
    case 'openmeter':
      // The same source every time, so sending the file twice is deduplicated (OpenMeter keys on source and id).
      return { provider: 'openmeter', body: { specversion: '1.0', id, source: 'billconcile-corrections', type: o.eventName, subject: customer, time: isoOf(ts), data: props } };
    case 'lago':
      // Lago bills an event only through a subscription, and an unknown one is accepted with 200 but never billed.
      return 'Lago needs the subscription (external_subscription_id), which the ledger does not have';
    case 'chargebee':
      // Chargebee records usage per subscription (POST /subscriptions/{id}/usages), not per customer.
      return 'Chargebee records usage on a subscription (POST /subscriptions/{id}/usages), which the ledger does not name';
    case 'threescale':
      // 3scale counts usage per application (its app_id or user_key), not per account.
      return '3scale counts usage per application (app_id or user_key), which the ledger does not name';
    default:
      return { provider: 'billconcile', body: { id, customer, eventName: o.eventName, quantity: q, timestamp: ts } };
  }
}

/** A resend line: the recording format, so the file can be checked against the provider's rules like a recording. */
function lineFor(req: { provider: string; body: unknown }, finding: string): string {
  // Billconcile events are written as themselves (a recording line without a provider).
  return JSON.stringify(req.provider === 'billconcile' ? { ...(req.body as object), finding } : { ...req, finding });
}

const amountText = (d: Discrepancy) => (d.impact.amount === null ? null : `${d.impact.amount} ${d.impact.currency.toUpperCase()}`);

export function buildCorrections(report: AssuranceReport, o: CorrectionsOptions): CorrectionsPack {
  const pack: CorrectionsPack = { resend: [], cancel: [], charges: [], manual: [], toConfirm: [], currency: report.currency };
  const rowsById = new Map<string, LedgerRow[]>();
  for (const r of o.usage) if (r.id) (rowsById.get(r.id) ?? rowsById.set(r.id, []).get(r.id)!).push(r);
  const manual = (d: Discrepancy, why: string) => pack.manual.push({ finding: d.id, customer: d.customer, amount: amountText(d), action: d.recovery.action, text: d.recovery.text, why });

  for (const d of report.discrepancies) {
    if (d.status !== 'open' && d.status !== 'investigating') continue;
    const action = d.recovery?.action;
    if (!action || action === 'none' || action === 'investigate') continue;
    if (d.confidence !== 'confirmed') {
      pack.toConfirm.push({ finding: d.id, customer: d.customer, amount: amountText(d), action, text: d.recovery.text, why: `${d.confidence}: ${d.title}` });
      continue;
    }
    const providerCustomer = o.toProvider ? o.toProvider(d.customer) : d.customer;
    if (action === 'resend') {
      const ids = d.evidence.filter((e) => e.kind === 'ledger').map((e) => e.ref);
      const rows = ids.flatMap((id) => (rowsById.get(id) ?? []).filter((r) => r.customer === d.customer && r.billable !== false));
      if (rows.length === 0) { manual(d, 'no single events to resend: the difference is in the totals, so the events that never arrived have to be found first'); continue; }
      if (!providerCustomer) { manual(d, `no provider customer is mapped to ${d.customer}`); continue; }
      const lines: string[] = [];
      let problem: string | undefined;
      for (const row of rows) {
        if (!row.timestamp || Number.isNaN(unix(row.timestamp))) { problem = `ledger row ${row.id} has no readable timestamp`; break; }
        const req = requestFor(o, row, providerCustomer);
        if (typeof req === 'string') { problem = req; break; }
        lines.push(lineFor(req, d.id));
      }
      if (problem) { manual(d, problem); continue; }
      for (const line of lines) pack.resend.push({ finding: d.id, customer: d.customer, ...(d.recovery.deadline ? { deadline: d.recovery.deadline } : {}), line });
    } else if (action === 'cancel') {
      if (o.provider !== 'stripe' || !d.recovery.identifier) { manual(d, 'only Stripe takes cancellations by identifier'); continue; }
      pack.cancel.push({ finding: d.id, customer: d.customer, ...(d.recovery.deadline ? { deadline: d.recovery.deadline } : {}), line: JSON.stringify({ provider: 'stripe', body: { type: 'cancel', event_name: o.eventName, cancel: { identifier: d.recovery.identifier } }, finding: d.id }) });
    } else if (action === 'invoice_item' || action === 'credit') {
      if (d.impact.amountMinor === null || d.impact.amount === null) { manual(d, 'the amount could not be priced'); continue; }
      const credit = d.impact.amountMinor < 0;
      pack.charges.push({
        finding: d.id, customer: d.customer, providerCustomer: providerCustomer ?? '', customerName: d.customerName ?? '',
        kind: credit ? 'credit' : 'charge', amount: d.impact.amount.replace(/^[−-]/, ''), currency: d.impact.currency.toUpperCase(),
        reason: d.title, confidence: d.confidence, period: `${d.period.start.slice(0, 10)}..${d.period.end.slice(0, 10)}`,
      });
    } else {
      manual(d, 'a setup change, not a billing correction');
    }
  }
  return pack;
}

/**
 * A CSV cell, safe to open in a spreadsheet. A leading = + - @ (or a tab or carriage return) would run as a formula
 * (customer names, event IDs and titles come from your export), so such a cell gets a leading apostrophe; plain
 * numbers, negative ones included, are left alone. Every CSV Billconcile writes, in the CLI and the hub, uses this.
 */
export function csvCell(value: unknown): string {
  const v = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function chargesCsv(pack: CorrectionsPack): string {
  const head = ['finding', 'customer', 'provider_customer', 'customer_name', 'kind', 'amount', 'currency', 'reason', 'period'];
  return `${[head, ...pack.charges.map((c) => [c.finding, c.customer, c.providerCustomer, c.customerName, c.kind, c.amount, c.currency, c.reason, c.period])].map((r) => r.map(csvCell).join(',')).join('\n')}\n`;
}

/** Sums of major-unit decimal strings, without floating point. */
function sumAmounts(amounts: string[], digits: number): string {
  const minor = amounts.reduce((t, a) => {
    const [i = '0', f = ''] = a.split('.');
    return t + BigInt(i) * 10n ** BigInt(digits) + BigInt((f + '0'.repeat(digits)).slice(0, digits) || '0');
  }, 0n);
  const s = minor.toString().padStart(digits + 1, '0');
  return digits ? `${s.slice(0, -digits)}.${s.slice(-digits)}` : s;
}

/** CORRECTIONS.md: what is in the pack, the deadlines, and how to send it. */
export function correctionsSummary(pack: CorrectionsPack, report: AssuranceReport, o: { provider: string; files: { resend: string; cancel: string; charges: string } }): string {
  const cur = report.currency.toUpperCase();
  const digits = report.minorUnitDigits;
  const out: string[] = [`# Corrections for ${report.period.start.slice(0, 10)} to ${report.period.end.slice(0, 10)}`, ''];
  out.push('Billconcile wrote these files and sent nothing. Review them, then send or bill them yourself.', '');
  out.push(`> ${DIAGNOSTIC_NOTICE}`, '');
  const byFinding = <T extends { finding: string; deadline?: string }>(xs: T[]) => [...new Map(xs.map((x) => [x.finding, x])).values()];
  const earliest = (xs: { deadline?: string }[]) => xs.map((x) => x.deadline).filter(Boolean).sort()[0];
  const resendFindings = byFinding(pack.resend);
  const amountOf = (id: string) => report.discrepancies.find((d) => d.id === id)?.impact.amount ?? null;
  if (pack.resend.length) {
    const total = sumAmounts(resendFindings.map((r) => amountOf(r.finding)).filter((a): a is string => a !== null), digits);
    out.push(`## Send again: ${pack.resend.length} event${pack.resend.length === 1 ? '' : 's'} (${resendFindings.length} finding${resendFindings.length === 1 ? '' : 's'}, ${total} ${cur})`, '');
    out.push(`\`${o.files.resend}\`: one ingest request per line; \`body\` is what ${o.provider === 'billconcile' ? 'your provider' : o.provider}'s API takes.${earliest(pack.resend) ? ` **Send before ${earliest(pack.resend)!.replace('T', ' ').replace(/:\d\dZ$/, ' UTC')}**: after that, the provider won't bill them on this period's invoice.` : ''}`);
    out.push('Each event keeps its ledger ID as its identifier, so sending the file twice bills once.', '');
  }
  if (pack.cancel.length) {
    out.push(`## Cancel: ${pack.cancel.length} duplicate${pack.cancel.length === 1 ? '' : 's'}`, '');
    out.push(`\`${o.files.cancel}\`: Stripe meter event adjustments. **Before ${earliest(pack.cancel)!.replace('T', ' ').replace(/:\d\dZ$/, ' UTC')}**: Stripe accepts a cancellation only within 24 hours of the event.`, '');
  }
  if (pack.charges.length) {
    const charges = pack.charges.filter((c) => c.kind === 'charge');
    const credits = pack.charges.filter((c) => c.kind === 'credit');
    out.push(`## Bill or credit by hand: ${pack.charges.length}`, '');
    out.push(`\`${o.files.charges}\`:${charges.length ? ` ${charges.length} charge${charges.length === 1 ? '' : 's'} (${sumAmounts(charges.map((c) => c.amount), digits)} ${cur})` : ''}${charges.length && credits.length ? ',' : ''}${credits.length ? ` ${credits.length} credit${credits.length === 1 ? '' : 's'} (${sumAmounts(credits.map((c) => c.amount), digits)} ${cur})` : ''}. Add them to each customer's next invoice, or issue credit notes.`, '');
  }
  if (pack.manual.length) {
    out.push(`## By hand: ${pack.manual.length}`, '');
    for (const m of pack.manual) out.push(`- **${m.customer}**${m.amount ? ` · ${m.amount}` : ''} (${m.finding}): ${m.text} _Not in a file: ${m.why}._`);
    out.push('');
  }
  if (pack.toConfirm.length) {
    out.push(`## Confirm first: ${pack.toConfirm.length}`, '');
    out.push('Predicted, not proven. Check each in the provider before acting: acting on a wrong prediction can bill twice.', '');
    for (const m of pack.toConfirm) out.push(`- **${m.customer}**${m.amount ? ` · ${m.amount}` : ''} (${m.finding}): ${m.why}. If confirmed: ${m.text}`);
    out.push('');
  }
  if (!pack.resend.length && !pack.cancel.length && !pack.charges.length && !pack.manual.length && !pack.toConfirm.length) out.push('Nothing to correct: no open finding needs action.', '');
  out.push('Mark each finding resolved once it is done (on the hub, or in the report passed as --previous), so the next run stops reporting it.');
  return `${out.join('\n')}\n`;
}
