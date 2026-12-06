// Renders "Revenue leakage scenarios" into /docs/ at build time from the engine's own cause table
// (packages/core/src/causes.ts): every way Billconcile knows revenue leaks, and what it tells you to do.
import { CAUSES, DROPPED_CAUSES, type CauseInfo } from '@billconcile/core/browser';

export const LEAKAGE_MARKER = '<!-- leakage-scenarios -->';

/** Where in the chain each cause happens. Every cause is in exactly one group (tested). */
export const LEAKAGE_GROUPS: { title: string; where: string; causes: string[] }[] = [
  { title: 'Usage that never reached the provider', where: 'your app → the provider', causes: ['never_sent', 'not_yet_sent', 'unmapped_customer', 'usage_stopped'] },
  {
    title: 'Usage the provider received but would not count', where: 'the provider\'s ingest rules',
    causes: ['dropped:duplicate', 'shared_identifier', 'dropped:rejected:too_old', 'dropped:rejected:too_far_in_future', 'dropped:late', 'dropped:outside_period'],
  },
  {
    title: 'Usage counted wrongly', where: 'what the provider counted',
    causes: ['retry_new_identifier', 'resent_after_window', 'wrong_quantity', 'wrong_customer', 'not_in_ledger', 'provider_shortfall', 'unexplained', 'identifier_mismatch'],
  },
  { title: 'Usage invoiced wrongly', where: 'the invoice', causes: ['missing_invoice', 'late_not_invoiced', 'invoice_quantity', 'usage_price', 'unbilled_overage', 'minimum', 'base_fee', 'wrong_discount', 'credit_overapplied', 'credit_not_applied', 'currency'] },
];

export const causeFor = (key: string): CauseInfo => (key.startsWith('dropped:') ? DROPPED_CAUSES[key.slice('dropped:'.length)]! : CAUSES[key]!);

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const code = (s: string) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');

export function renderLeakageScenarios(): string {
  return LEAKAGE_GROUPS.map((g) => `
      <h3>${esc(g.title)} <small class="muted">(${esc(g.where)})</small></h3>
      <div class="table-scroll"><table><thead><tr><th>What happens</th><th>What Billconcile tells you to do</th></tr></thead><tbody>${g.causes.map((k) => {
        const c = causeFor(k);
        return `<tr><td>${esc(sentence(c.label))}</td><td>${code(c.advice)}</td></tr>`;
      }).join('')}</tbody></table></div>`).join('');
}
