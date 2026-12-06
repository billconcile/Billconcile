/**
 * The usage ledger, written by your app: one line per billable event, at the moment it happens, before it is sent.
 * With the send log (createSendLog) beside it, `billconcile assure` has your records and what was sent, matched by
 * identifier, with no export query and no customer mapping to maintain.
 *
 *   const ledger = createUsageLedger({ file: 'logs/ledger-{month}.jsonl' });
 *   const id = randomUUID();                                   // once, when the usage happens
 *   await ledger.record({ id, customer: 'cus_123', quantity: 42 });
 *   await stripe.billing.meterEvents.create({ event_name: 'api_requests', identifier: id, payload: { ... } });
 *
 *   # billconcile.yml
 *   assure: { ledger: logs/ledger-{month}.jsonl, recording: logs/usage-{month}.jsonl }
 *
 * Why it is written first and awaited: if the process dies between the two, the ledger has the event and the
 * send log does not, and `assure` reports it as never sent. Written after, a crash would lose both and nobody would
 * know. Use the same identifier you send to the provider (Stripe identifier, Metronome transaction_id, ...).
 *
 * Kept small: identifier, customer, quantity, time, and the extra fields you pass in `fields` (a pricing dimension).
 * Quantities are written as strings, exactly as given: never through a float.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface UsageRecord {
  /** The identifier your app sends to the provider for this event. */
  id: string;
  /** Your customer ID, or the provider's (match `assure.customers`). */
  customer: string;
  /** A number or decimal string. Use a string for anything a float cannot hold exactly. */
  quantity: number | string | bigint;
  /** When the usage happened (default: now). */
  timestamp?: Date | string;
  /** false for usage that is never billed (internal, free tier), so it is not expected on an invoice. */
  billable?: boolean;
  /** Extra columns, e.g. a pricing dimension: { model: 'large' }. */
  fields?: Record<string, string | number | boolean>;
}

export interface UsageLedgerOptions {
  /** Where to append. `{month}` becomes the event's UTC month (2026-01), `{date}` its day. */
  file: string;
  now?: () => Date;
}

const DECIMAL = /^-?\d+(\.\d+)?$/;

export function createUsageLedger(opts: UsageLedgerOptions) {
  const now = opts.now ?? (() => new Date());
  let queue: Promise<unknown> = Promise.resolve();
  return {
    /** Appends the event; resolves once it is on disk. Throws on a bad record, so a bug shows up at once. */
    record(r: UsageRecord): Promise<void> {
      if (typeof r.id !== 'string' || r.id === '') throw new TypeError('usage ledger: id is required (the identifier you send to the provider)');
      if (typeof r.customer !== 'string' || r.customer === '') throw new TypeError('usage ledger: customer is required');
      const quantity = typeof r.quantity === 'number' ? (Number.isFinite(r.quantity) ? String(r.quantity) : '') : String(r.quantity);
      if (!DECIMAL.test(quantity)) throw new TypeError(`usage ledger: quantity ${String(r.quantity)} is not a decimal number`);
      const t = r.timestamp === undefined ? now() : new Date(r.timestamp);
      if (Number.isNaN(t.getTime())) throw new TypeError(`usage ledger: timestamp ${String(r.timestamp)} is not a date`);
      const timestamp = t.toISOString();
      const line = `${JSON.stringify({ ...(r.fields ?? {}), id: r.id, customer: r.customer, quantity, timestamp, ...(r.billable === false ? { billable: false } : {}) })}\n`;
      const file = opts.file.replace('{month}', timestamp.slice(0, 7)).replace('{date}', timestamp.slice(0, 10));
      const done = queue.then(async () => {
        await mkdir(dirname(file), { recursive: true });
        await appendFile(file, line);
      });
      queue = done.catch(() => {});
      return done;
    },
    /** Resolves once everything recorded so far is on disk. */
    flush: () => queue,
  };
}
