/**
 * Root causes. One bug usually produces many findings: an ID generator that repeats itself drops a dozen events,
 * an outage leaves a block of hours unsent. Findings with the same cause form a group with one title, one total and
 * one piece of advice, so a team fixes the cause once instead of reading every finding.
 */

import { STRIPE_METER_ERROR_CODES } from './meter-errors.js';

export interface CauseInfo {
  /** "events were never sent to the provider" — completes "N …". */
  label: string;
  /** The same for one: "event was never sent to the provider". */
  one?: string;
  /** What usually produces it and what to do. */
  advice: string;
}

/** Causes for events the provider received but would not count (findings with cause `dropped:<key>`). */
export const DROPPED_CAUSES: Record<string, CauseInfo> = {
  duplicate: {
    label: 'events were dropped as duplicates of an identifier already used',
    one: 'event was dropped as a duplicate of an identifier already used',
    advice: 'The provider keeps one event per identifier, across all customers. Make identifiers unique per usage event and stable across retries: derive them from the request (customer and request ID), not from a counter or a timestamp.',
  },
  'rejected:too_old': {
    label: 'events arrived too old for the provider to accept',
    one: 'event arrived too old for the provider to accept',
    advice: 'They were sent after the provider\'s age limit (Stripe 35 days, Metronome 34). Send usage as it happens, and alert when a backlog builds up; once rejected, it can only be billed by hand.',
  },
  'rejected:too_far_in_future': {
    label: 'events were rejected as dated in the future',
    one: 'event was rejected as dated in the future',
    advice: 'Check clocks and time zones where the events are built: timestamps must be UTC and not ahead of the provider\'s clock.',
  },
  late: {
    label: 'events arrived after the period\'s invoice was cut off',
    one: 'event arrived after the period\'s invoice was cut off',
    advice: 'Usage for a period must reach the provider before its invoice is finalized. Flush queues at the end of each period, or bill late usage in the next one deliberately.',
  },
  outside_period: {
    label: 'events were counted in another period',
    one: 'event was counted in another period',
    advice: 'Their timestamps fall outside this billing period. Check the time zone and the timestamp the usage is dated with (when it happened, not when it was sent).',
  },
};

export const CAUSES: Record<string, CauseInfo> = {
  not_yet_sent: {
    label: 'events are not in the send log yet',
    one: 'event is not in the send log yet',
    advice: 'They happened after the send log\'s last event, more recently than your slowest delivery: they may still be on their way. Run again shortly before the invoice closes; if they are still missing then, they were never sent.',
  },
  never_sent: {
    label: 'events were never sent to the provider',
    one: 'event was never sent to the provider',
    advice: 'Your records have them; no request carried them. Look for an outage, a crashed worker or a queue that stopped in that window, then send them (with their original identifiers) before the invoice closes.',
  },
  shared_identifier: {
    label: 'identifiers were each used by several events, so the extra events were dropped',
    one: 'identifier was used by several events, so the extra events were dropped',
    advice: 'Your ID generator repeated itself (a counter that was reset, not saved, or shared by two workers). Derive identifiers from the event itself, such as the customer and the request ID.',
  },
  retry_new_identifier: {
    label: 'events were counted twice: a retry went out under a new identifier',
    one: 'event was counted twice: a retry went out under a new identifier',
    advice: 'Retries must reuse the original identifier. Generate it once, when the usage happens, and store it with the request; never per attempt.',
  },
  resent_after_window: {
    label: 'events were counted again after the deduplication window',
    one: 'event was counted again after the deduplication window',
    advice: 'The provider only remembers identifiers for a while (Stripe about 24 hours). Replays and backfills must skip events already delivered: keep a record of what was sent.',
  },
  wrong_quantity: {
    label: 'events were sent with a different quantity from your records',
    one: 'event was sent with a different quantity from your records',
    advice: 'Compare how the quantity is computed where usage is recorded and where it is reported: rounding, units (seconds vs minutes, tokens vs thousands) and partial updates.',
  },
  wrong_customer: {
    label: 'findings come from usage billed to the wrong customer',
    one: 'finding comes from usage billed to the wrong customer',
    advice: 'The customer field of the request does not match your records. Check how customers are looked up when usage is reported, especially for accounts that were merged or moved.',
  },
  identifier_mismatch: {
    label: 'events were billed under a different identifier from your records',
    one: 'event was billed under a different identifier from your records',
    advice: 'No money is lost here, but a retry that creates a new identifier will bill twice the next time a response is lost. Make the identifier in your records the one you send.',
  },
  not_in_ledger: {
    label: 'events were billed that your records do not have',
    one: 'event was billed that your records do not have',
    advice: 'Either your export misses some usage, or something else reports usage for these customers. Find the source of these identifiers before refunding anyone.',
  },
  billed_non_billable: {
    label: 'events were billed that your records mark as not billable',
    one: 'event was billed that your records mark as not billable',
    advice: 'Your records hold this usage with billable = false (a failed job, internal or test traffic), yet it was sent and billed. Make the pipeline apply the same rule as your records before it sends usage, and credit what was billed.',
  },
  one_off_charge: {
    label: 'one-off charges no plan describes are on invoices',
    one: 'one-off charge no plan describes is on an invoice',
    advice: 'A charge was added to the invoice outside the subscription (a Stripe invoice item, a manual line). It may have been agreed, such as a setup fee or services; if not, credit it and find what added it. Shown to investigate, never counted as exposure.',
  },
  unmapped_customer: {
    label: 'customers have usage but no billing customer',
    one: 'customer has usage but no billing customer',
    advice: 'Add them to the customer map, or set them up for billing. Until then their usage is not billed.',
  },
  ledger_duplicate: {
    label: 'customers have rows repeated exactly in your usage export',
    one: 'customer has rows repeated exactly in your usage export',
    advice: 'Rows with the same ID, customer, quantity and time are counted once. A repeated row is usually the export (a join that fans out, a batch exported twice); if they are distinct usage, give each its own ID.',
  },
  provider_unread: {
    label: 'customers whose usage the provider could not report',
    one: 'customer whose usage the provider could not report',
    advice: 'The provider had no data for them (no such customer, no subscription, or billing periods that do not line up with this run). Check the customer map and the period before treating any of it as lost.',
  },
  rounding: {
    label: 'invoices differ from the plan by rounding only',
    one: 'invoice differs from the plan by rounding only',
    advice: 'A difference of a minor unit per price line is how the provider rounds (per line, per tier or on the total). Set the plan\'s rounding to the provider\'s if it recurs.',
  },
  duplicate_invoice: {
    label: 'customers were invoiced twice for the same usage',
    one: 'customer was invoiced twice for the same usage',
    advice: 'Two finalized invoices bill the same period and usage. Void or credit the duplicate, and check what issued it (a retried job, a second subscription).',
  },
  provider_shortfall: {
    label: 'customers were billed for less usage than your records show',
    one: 'customer was billed for less usage than your records show',
    advice: 'The provider counted less than your records. Without an ID per event, Billconcile cannot say which events: export the identifier you send, or record a test run, to find out.',
  },
  unexplained: {
    label: 'customers\' totals differ and no event explains it',
    one: 'customer\'s total differs and no event explains it',
    advice: 'Check that your export and the provider cover the same period, customers and meter, and that IDs match.',
  },
  missing_invoice: {
    label: 'customers have billable usage but no invoice for the period',
    one: 'customer has billable usage but no invoice for the period',
    advice: 'The invoice may not be issued yet. If it should be, check the customer\'s subscription: usage from a customer with no active subscription (a lapsed or cancelled plan) is never billed unless someone notices.',
  },
  currency: {
    label: 'invoices are in a different currency from the plan',
    one: 'invoice is in a different currency from the plan',
    advice: 'The plan and the customer\'s price use different currencies; they are not compared.',
  },
  late_not_invoiced: {
    label: 'events reached the provider after the invoice was finalized: counted, but not billed',
    one: 'event reached the provider after the invoice was finalized: counted, but not billed',
    advice: 'The provider counts late usage but bills it on no invoice, this one or the next: bill it by hand. Then find what delays sending (a queue, a batch job, retries) and flush usage before the period closes, or ask the provider for a longer grace period.',
  },
  invoice_quantity: {
    label: 'invoices bill a different quantity from what the provider counted',
    one: 'invoice bills a different quantity from what the provider counted',
    advice: 'Usage may have changed after the invoice was finalized, or the invoice includes adjustments. Check the invoice lines.',
  },
  usage_price: {
    label: 'invoices charge a different price from the plan',
    one: 'invoice charges a different price from the plan',
    advice: 'The price in the billing system differs from your plan: a stale price, a changed tier or a missing allowance. Run `billconcile drift` and correct the price or the plan.',
  },
  unbilled_overage: {
    label: 'customers used more than their allowance with no usage charge',
    one: 'customer used more than the allowance with no usage charge',
    advice: 'The usage price is missing from the customer\'s subscription, or set to zero.',
  },
  minimum: {
    label: 'invoices top up to the minimum charge differently from the plan',
    one: 'invoice tops up to the minimum charge differently from the plan',
    advice: 'Check the minimum (commitment) on the subscription against the plan\'s minimumCharge. A minimum charged as an ordinary fee shows up here as missing.',
  },
  usage_stopped: {
    label: 'customers still invoiced had usage before and none recorded now',
    one: 'customer still invoiced had usage before and none recorded now',
    advice: 'Check whether the customer stopped using the product. If not, their usage stopped being recorded or sent: find where, send what is missing before the invoice closes, and add a test for that path.',
  },
  credit_overapplied: {
    label: 'invoices used more prepaid credit than the customer had',
    one: 'invoice used more prepaid credit than the customer had',
    advice: 'Check the customer\'s credit grants and balance with the provider: a grant you do not know about explains it; otherwise the usage beyond the balance was given away.',
  },
  credit_not_applied: {
    label: 'customers paid for usage their prepaid credit should have covered',
    one: 'customer paid for usage their prepaid credit should have covered',
    advice: 'Check which prices the credit applies to and whether it was active: if it should have applied, credit the customer the difference.',
  },
  commitment_shortfall: {
    label: 'commitments ended with a true-up that does not match what was unused',
    one: 'commitment ended with a true-up that does not match what was unused',
    advice: 'A minimum-spend commitment ended below its amount: the shortfall should be billed as a true-up. Check the commitment and its invoice schedule (not set to skip invoicing), then bill or correct the true-up.',
  },
  credit_note: {
    label: 'customers were credited on credit notes after their invoice was issued',
    one: 'customer was credited on a credit note after their invoice was issued',
    advice: 'A credit note gives money back after the invoice. If it corrects an over-billing in this report, that finding is settled; if it was goodwill, nothing to do; if nobody can say why it was issued, find out who issues them. Shown to investigate, never counted as exposure.',
  },
  wrong_discount: {
    label: 'invoices discount differently from the agreed terms',
    one: 'invoice discounts differently from the agreed terms',
    advice: 'Compare the coupon or discount on the customer\'s subscription with the agreed percentage, and what it applies to.',
  },
  base_fee: {
    label: 'invoices charge a different base fee from the plan',
    one: 'invoice charges a different base fee from the plan',
    advice: 'Check the subscription\'s fixed price against the plan.',
  },
};

export function causeInfo(cause: string): CauseInfo {
  if (CAUSES[cause]) return CAUSES[cause]!;
  if (cause.startsWith('dropped:')) {
    const rest = cause.slice('dropped:'.length);
    const stripe = /^rejected:stripe:(.+)$/.exec(rest);
    if (stripe) {
      const info = STRIPE_METER_ERROR_CODES[stripe[1]!];
      return {
        label: `events were rejected by Stripe: ${info?.label ?? stripe[1]}`,
        one: `event was rejected by Stripe: ${info?.label ?? stripe[1]}`,
        advice: `${info?.advice ?? 'Stripe\'s error report gives the reason on each finding.'} Stripe's advice is to correct and resend invalid events; the corrections pack lists them.`,
      };
    }
    const http = /^rejected:(?:http:(\d+)|send:(rejected|failed))$/.exec(rest);
    if (http) {
      const what = http[1] ? `HTTP ${http[1]}` : http[2] === 'failed' ? 'a failed request' : 'refused';
      return {
        label: `events were refused by the provider when sent (${what})`,
        one: `event was refused by the provider when sent (${what})`,
        advice: 'Your send log records the provider\'s error response, so these were never counted. Read the error on each finding (often a customer ID that does not exist there), fix it and send the events again before the invoice closes; make the sender alert on 4xx responses instead of only logging them.',
      };
    }
    return DROPPED_CAUSES[rest] ?? DROPPED_CAUSES[rest.split(':')[0]!] ?? {
      label: `events were sent but the provider would not count them (${rest.replace(':', ': ')})`,
      one: `event was sent but the provider would not count it (${rest.replace(':', ': ')})`,
      advice: 'The provider\'s rules reject these events; the evidence on each finding says why. Fix the event before sending it again.',
    };
  }
  return { label: `findings (${cause})`, advice: '' };
}
