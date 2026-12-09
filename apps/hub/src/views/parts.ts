/** Small pieces the hub pages share: dates, chips, amounts, form fields, labels. */
import { evidenceLabel, PROVIDER_NAMES as PROVIDER } from '@billconcile/core';
export { evidenceLabel, PROVIDER };
import { html, raw, type Raw } from './html.js';
import { money } from '../money.js';
import type { DiscrepancyRow } from '../queries.js';
import { RESOLUTION_LABELS, WORKFLOW, WORKFLOW_HELP, WORKFLOW_LABELS, isActiveStatus, workflowOf, type CauseRow, type Workflow } from '../queries.js';
import { causeInfo, type RecoveryPath } from '@billconcile/core';
import { exactMinor, addMinor } from '@billconcile/core';

export const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
export const when = (d: Date | string | null) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—');
export const period = (s: Date | string, e: Date | string) => `${day(s)} → ${day(e)}`;
export const csrfField = (csrf: string) => html`<input type="hidden" name="csrf" value="${csrf}">`;

export function impact(minor: string | number | null, digits: number, currency: string | null): Raw {
  if (minor === null) return html`<span class="muted">not priced</span>`;
  const n = BigInt(minor);
  if (n === 0n) return html`<span class="muted">0</span>`;
  return html`<span class="${n > 0n ? 'under' : 'over'}">${n > 0n ? '+' : ''}${money(n, digits, currency)}</span>`;
}
export const chip = (text: string, kind: string) => html`<span class="chip ${kind}">${text}</span>`;
/** A customer in a table: the name people know with the ID under it, or the ID alone when there is no name. */
export const customerCell = (base: string, id: string, name?: string | null) => html`<a href="${base}/customers/${encodeURIComponent(id)}">${name ?? html`<span class="mono">${id}</span>`}</a>${name ? html`<br><span class="muted mono">${id}</span>` : ''}`;
export const confidenceChip = (c: string) => chip(c, c === 'confirmed' ? 'fail' : c === 'potential' ? 'warn' : 'neutral');
export const WORKFLOW_KIND: Record<Workflow, string> = { new: 'fail', acknowledged: 'warn', investigating: 'warn', correction_prepared: 'warn', recovered: 'ok', accepted_risk: 'neutral', false_positive: 'neutral' };
export const statusChip = (s: string, resolution?: string | null) => { const w = workflowOf(s, resolution); return chip(WORKFLOW_LABELS[w], WORKFLOW_KIND[w]); };
/** Open findings below the project's materiality threshold: folded into one line, never hidden from exports. */
export const isSmall = (d: Pick<DiscrepancyRow, 'impact_minor' | 'status' | 'still_detected'>, materialityMinor: number) =>
  materialityMinor > 0 && d.impact_minor !== null && exactMinor(d.impact_minor) !== 0 && Math.abs(exactMinor(d.impact_minor)) < materialityMinor && isActiveStatus(d.status) && d.still_detected;
/** A cause whose open money is all below the threshold (and nothing unexplained in it). */
export const isSmallCause = (g: CauseRow, materialityMinor: number) => {
  const total = addMinor(Math.abs(exactMinor(g.confirmed)), Math.abs(exactMinor(g.potential)));
  return materialityMinor > 0 && exactMinor(g.investigate) === 0 && total > 0 && total < materialityMinor;
};
export const smallLine = (count: number, totalMinor: number, materialityMinor: number, digits: number, currency: string | null, href: string | null, what = 'open finding') =>
  html`${count} ${what}${count === 1 ? '' : 's'} under ${money(materialityMinor, digits, currency)} each, ${money(totalMinor, digits, currency)} in all.${href ? html` <a href="${href}">Show ${count === 1 ? 'it' : 'them'}</a>` : ''}`;

/** Evidence sources in plain words; the raw kind stays in the technical detail. */

/** The workflow statuses a person can choose; New only where a finding can be reopened. */
export const workflowOptions = (current?: Workflow, withNew = true) => WORKFLOW.filter((w) => withNew || w !== 'new').map((w) => html`<option value="${w}" title="${WORKFLOW_HELP[w]}"${w === current ? raw` selected` : ''}>${WORKFLOW_LABELS[w]}</option>`);

/** "13 identifiers were each used by several events… (customer)" from a cause row. */
export function causeTitle(g: CauseRow): string {
  const info = causeInfo(g.cause);
  const eventLevel = g.cause.startsWith('dropped:') || ['never_sent', 'retry_new_identifier', 'resent_after_window', 'wrong_quantity', 'identifier_mismatch', 'not_in_ledger', 'billed_non_billable', 'shared_identifier'].includes(g.cause);
  const n = eventLevel ? g.findings : g.customers;
  return `${n} ${n === 1 && info.one ? info.one : info.label}${g.one_customer ? ` (${g.one_customer_name ?? g.one_customer})` : ` across ${g.customers} customers`}`;
}

export function causeMoney(g: CauseRow, digits: number, currency: string | null): Raw {
  const parts: Raw[] = [];
  if (exactMinor(g.confirmed)) parts.push(html`<span class="${exactMinor(g.confirmed) > 0 ? 'under' : 'over'}">confirmed ${exactMinor(g.confirmed) > 0 ? '+' : ''}${money(g.confirmed, digits, currency)}</span>`);
  if (exactMinor(g.potential)) parts.push(html`<span>potential ${exactMinor(g.potential) > 0 ? '+' : ''}${money(g.potential, digits, currency)}</span>`);
  if (exactMinor(g.investigate)) parts.push(html`<span class="muted">to investigate ${money(g.investigate, digits, currency)}</span>`);
  return parts.length ? html`${parts.map((p, i) => html`${i ? ' · ' : ''}${p}`)}` : html`<span class="muted">no money impact</span>`;
}

export const RECOVERED_HOW = ['invoiced', 'usage_corrected', 'credited'] as const;

/** Alert rules: a minimum amount (major units) and a minimum confidence. */
export const trimAmount = (a: string) => a.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
export const CONF_LABEL: Record<string, string> = { confirmed: 'confirmed only', potential: 'confirmed or potential', investigate: 'any confidence' };
export const ruleText = (amount: string, confidence: string) => `${Number(amount) === 0 ? 'any amount' : `from ${trimAmount(amount)}`}, ${CONF_LABEL[confidence] ?? confidence}`;
export const ruleFields = (id: string, amount: string, confidence: string, button: Raw) => html`<label for="${id}amt">Money alerts from</label>
  <input id="${id}amt" name="min_amount" inputmode="decimal" size="7" value="${Number(amount) === 0 ? '' : trimAmount(amount)}" placeholder="any amount">
  <select name="min_confidence" aria-label="Confidence">${Object.entries(CONF_LABEL).map(([k, v]) => html`<option value="${k}"${k === confidence ? raw` selected` : ''}>${v}</option>`)}</select>${button}`;
export const resolutionFields = (prefix: string, current?: string | null, reference?: string | null) => html`<span class="field"><label for="${prefix}res">If recovered, how</label>
  <select id="${prefix}res" name="resolution"><option value="">—</option>${RECOVERED_HOW.map((r) => html`<option value="${r}"${r === current ? raw` selected` : ''}>${RESOLUTION_LABELS[r]}</option>`)}</select></span>
  <span class="field"><label for="${prefix}ref">The provider document (billed after or credited)</label>
  <input id="${prefix}ref" name="reference" maxlength="200" value="${reference ?? ''}" placeholder="in_..., ii_..., cn_... or an invoice ID" autocomplete="off"></span>
  <p class="muted">Money billed after all, or credited back, counts as recovered only with the invoice, invoice item or credit note that shows it.</p>`;

export const PATHS: { key: RecoveryPath; title: string; how: string }[] = [
  { key: 'before_close', title: 'Recoverable before the invoice closes', how: 'Send the missing usage or cancel the duplicate: billed the normal way.' },
  { key: 'investigate', title: 'Confirm first', how: 'Potential or unexplained: check in the provider before acting, or you may bill twice.' },
  { key: 'manual', title: 'Bill by hand', how: 'Past the normal way: an invoice item or one-off charge on the next invoice.' },
  { key: 'credit', title: 'Credit back', how: 'Customers charged too much: a credit note or balance adjustment.' },
];
export const until = (iso: string, now: Date) => {
  const ms = Date.parse(iso) - now.getTime();
  if (ms <= 0) return 'passed';
  const m = Math.round(ms / 60_000);
  return m < 90 ? `in ${m}m` : m < 2880 ? `in ${Math.round(m / 6) / 10}h` : `in ${Math.round(m / 1440)} days`;
};

export const COVERAGE_MARK: Record<string, { mark: string; word: string }> = {
  checked: { mark: '✓', word: 'Checked' },
  partial: { mark: '◐', word: 'In part' },
  not_checked: { mark: '✗', word: 'Not checked' },
};

export const secs = (n: number) => (n < 60 ? `${n}s` : n < 3600 ? `${Math.round(n / 60)}m` : n < 172_800 ? `${Math.round(n / 360) / 10}h` : `${Math.round(n / 86_400)} days`);

/** For pages people file: how to keep a PDF copy (the page prints without navigation, forms or buttons). */
export const printHint = html`<p class="muted no-print">To keep a copy for the close file, print this page or save it as a PDF (Ctrl+P or ⌘P, then Save as PDF): navigation, forms and buttons are left out, and Stripe links show their address.</p>`;

/** "5 minutes ago", "3 days ago": for freshness, next to the exact time. */
export const ago = (d: Date | string | null, now: Date) => {
  if (!d) return 'never';
  const m = Math.round((now.getTime() - new Date(d).getTime()) / 60_000);
  if (m < 1) return 'just now';
  if (m < 90) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
};

/** A date and time people read, with the exact UTC time in a tooltip. */
export const time = (d: Date | string | null, now: Date) => (d ? html`<time datetime="${new Date(d).toISOString()}" title="${when(d)}">${ago(d, now)}</time>` : html`<span class="muted">never</span>`);

export type UrgencyKind = 'fail' | 'warn' | 'info' | 'neutral';
export interface Urgency { label: string; kind: UrgencyKind; help: string }

/**
 * How urgent an open finding is, from what is stored with it: its deadline to fix it the normal way (the provider's
 * rules: invoice close, age and cancellation limits), its confidence and its period. No deadline is ever invented:
 * without one, a finding is either still in an open period or past its invoice, to bill or credit by hand.
 */
export function urgency(d: Pick<DiscrepancyRow, 'status' | 'still_detected' | 'confidence' | 'recovery_action' | 'recovery_deadline' | 'period_end' | 'impact_minor'>, now: Date): Urgency | null {
  if (!isActiveStatus(d.status) || !d.still_detected) return null;
  const deadline = d.recovery_deadline ? new Date(d.recovery_deadline).getTime() : null;
  const fixable = (d.recovery_action === 'resend' || d.recovery_action === 'cancel') && deadline !== null && deadline > now.getTime();
  if (fixable) {
    const hours = (deadline - now.getTime()) / 3_600_000;
    if (d.confidence !== 'confirmed') return { label: 'Confirm, then fix', kind: 'warn', help: 'Can still be fixed before the invoice closes, once confirmed with the provider' };
    if (hours <= 24) return { label: 'Action required', kind: 'fail', help: 'Can be fixed the normal way for less than a day' };
    if (hours <= 72) return { label: 'Closing soon', kind: 'warn', help: 'Can be fixed the normal way for less than three days' };
    return { label: 'Still actionable', kind: 'info', help: 'Can be fixed the normal way before the invoice closes' };
  }
  if (d.confidence !== 'confirmed') return { label: 'Confirm first', kind: 'neutral', help: 'Rests on the provider\'s rules or a heuristic: check with the provider before acting' };
  if (d.impact_minor === null || exactMinor(d.impact_minor) === 0) return { label: 'No money', kind: 'neutral', help: 'A setup problem with no amount' };
  if (new Date(d.period_end).getTime() > now.getTime()) return { label: 'Period open', kind: 'info', help: 'The billing period has not ended' };
  return { label: 'After invoice close', kind: 'neutral', help: exactMinor(d.impact_minor) > 0 ? 'Too late to fix the normal way: bill by hand on the next invoice' : 'Too late to fix the normal way: credit the customer' };
}
export const urgencyTag = (u: Urgency | null) => (u ? html`<span class="tag ${u.kind}" title="${u.help}">${u.label}</span>` : '');

/** The next step for a finding, in a few words, from its stored recovery action. */
export const NEXT_STEP: Record<string, string> = {
  resend: 'Send the usage', cancel: 'Cancel the duplicate', invoice_item: 'Bill by hand', credit: 'Credit the customer',
  fix_setup: 'Fix the setup', investigate: 'Investigate', none: 'Nothing to recover',
};

/** An amount with its direction in words, so colour is never the only signal. */
export function exposure(minor: string | number | null, digits: number, currency: string | null): Raw {
  if (minor === null) return html`<span class="muted">not priced</span>`;
  const n = BigInt(minor);
  if (n === 0n) return html`<span class="muted">no money</span>`;
  return html`<span class="amount ${n > 0n ? 'under' : 'over'}">${money(n > 0n ? n : -n, digits, currency)}</span> <span class="dir">${n > 0n ? 'not billed' : 'over-billed'}</span>`;
}
