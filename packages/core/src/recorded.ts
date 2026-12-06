/**
 * Recorded provider traffic: turns the requests an application actually sent (captured in its own tests by
 * @billconcile/recorder, or by any tool that writes the same JSON Lines format) into scenario events.
 *
 * One JSON object per line. These shapes are accepted:
 *
 *   {"provider":"stripe","sentAt":"<ISO>","body":{"event_name":..,"identifier":..,"timestamp":"<unix s>","payload":{"stripe_customer_id":..,"value":..}}}
 *       One POST /v1/billing/meter_events. Without an identifier Stripe generates a unique one.
 *       A body with type "cancel" is a POST /v1/billing/meter_event_adjustments: a correction that
 *       cancels the event whose identifier is cancel.identifier.
 *       Without a timestamp Stripe uses the time it received the event.
 *   {"provider":"metronome","sentAt":"<ISO>","body":[{"transaction_id":..,"customer_id":..,"event_type":..,"timestamp":..,"properties":{..}}, ...]}
 *       One POST /v1/ingest. Its events form one batch (Metronome refuses a request as a whole).
 *   {"provider":"orb" | "lago" | "polar" | "openmeter","sentAt":"<ISO>","body":<the request body as sent>}
 *       Orb POST /v1/ingest, Lago POST /api/v1/events(/batch), Polar POST /v1/events/ingest, OpenMeter POST
 *       /api/v1/events (CloudEvents). Each provider's deduplication key and batch rules are applied (see meter.ts).
 *   {"id":..,"customer":..,"eventName":..,"quantity":..,"timestamp":..,"receivedAt":..,"idempotencyKey":..,"batch":..}
 *       A Billconcile event, for anything else.
 *
 * `sentAt` becomes the event's receivedAt, so retries keep their real arrival order and delay.
 * Malformed values are passed through so the meter rejects them like the provider would; only an
 * unreadable line or an unreadable sentAt (which the harness controls) is a configuration error.
 */
import { parseTimestamp } from './meter.js';

export interface RecordingOptions {
  /** Stripe: payload key holding the customer ID (the meter's customer_mapping). Default stripe_customer_id. */
  customerKey?: string;
  /** Stripe: payload key holding the value (the meter's value_settings). Default value. */
  valueKey?: string;
  /** Metronome: property holding the quantity (the billable metric's aggregation_key). Unset = count events (quantity 1). */
  quantityProperty?: string;
  /** Per event name (several meters, each summing its own property): wins over quantityProperty for that name. */
  quantityProperties?: Record<string, string>;
  /** Keep the Stripe payload / Metronome properties as `metadata` (as strings), e.g. to price by a dimension. */
  keepProperties?: boolean;
  /**
   * Keep requests the send log marks as refused (outcome "rejected" or "failed") as events carrying `refused`,
   * instead of dropping them, so a report can say "sent, refused" rather than "never sent".
   */
  keepRefused?: boolean;
}

/** The scenario-file event shape (see config.ts). */
export interface RecordedEvent {
  id: string;
  customer: string;
  eventName: string;
  quantity: string;
  timestamp: string;
  receivedAt?: string;
  idempotencyKey?: string;
  batch?: string;
  cancels?: string;
  /** With keepRefused: the send log says the provider refused (4xx) or failed (5xx) this request. Never counted. */
  refused?: { outcome: 'rejected' | 'failed'; status?: number; ref: string };
  /** With keepProperties: the event's payload (Stripe) or properties (Metronome), as strings. */
  metadata?: Record<string, string>;
}

const stringProps = (o: Record<string, unknown>): Record<string, string> => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, str(v)]));

export class RecordingError extends Error {
  override name = 'RecordingError';
}

const str = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

function unixToIso(v: unknown): string {
  const s = str(v).trim();
  if (!/^\d+$/.test(s)) return s; // left as is: the meter rejects it as an invalid timestamp
  // Beyond year 9999 cannot be a real event. Kept unparseable (so it is rejected, as Stripe rejects it as
  // being in the future), with the likely cause in the value the rejection message shows.
  if (Number(s) > 253_402_300_799) return `${s} (Stripe expects unix SECONDS; this looks like ${s.length >= 13 ? 'milliseconds' : 'a value beyond year 9999'})`;
  return new Date(Number(s) * 1000).toISOString().replace('.000Z', 'Z');
}

export function parseRecording(text: string, source: string, opts: RecordingOptions = {}): RecordedEvent[] {
  const quantityOf = (props: Record<string, unknown>, eventName: string) => {
    const p = opts.quantityProperties?.[eventName] ?? opts.quantityProperty;
    return p ? str(props[p]) : '1';
  };
  const customerKey = opts.customerKey ?? 'stripe_customer_id';
  const valueKey = opts.valueKey ?? 'value';
  const out: RecordedEvent[] = [];
  let request = 0;

  text.split(/\r?\n/).forEach((raw, idx) => {
    const line = raw.trim();
    if (!line) return;
    const where = `${source}:${idx + 1}`;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch (err) {
      throw new RecordingError(`${where}: not valid JSON (${(err as Error).message})`);
    }
    if (typeof rec !== 'object' || rec === null || Array.isArray(rec)) throw new RecordingError(`${where}: expected a JSON object`);

    let sentAt: string | undefined;
    if (rec.sentAt !== undefined) {
      sentAt = str(rec.sentAt);
      if (parseTimestamp(sentAt) === null) throw new RecordingError(`${where}: sentAt "${sentAt}" is not an ISO-8601 time with a timezone`);
    }
    const arrival = sentAt === undefined ? {} : { receivedAt: sentAt };

    // A production send log says what the provider did: refused (4xx) or failed (5xx) requests never counted.
    const refusedOutcome = rec.outcome === 'rejected' || rec.outcome === 'failed' ? (rec.outcome as 'rejected' | 'failed') : undefined;
    if (refusedOutcome && !opts.keepRefused) return;
    const before = out.length;
    parseLine(rec, where, arrival, sentAt);
    if (refusedOutcome) {
      const status = typeof rec.status === 'number' ? rec.status : Number.isInteger(Number(rec.status)) && rec.status !== undefined ? Number(rec.status) : undefined;
      for (let k = before; k < out.length; k++) out[k] = { ...out[k]!, refused: { outcome: refusedOutcome, ...(status !== undefined ? { status } : {}), ref: where } };
    }
  });
  return out;

  function parseLine(rec: Record<string, unknown>, where: string, arrival: { receivedAt?: string }, sentAt: string | undefined): void {
    if (rec.provider === 'stripe') {
      request++;
      const body = (rec.body ?? {}) as Record<string, unknown>;
      if (body.type === 'cancel') {
        if (sentAt === undefined) throw new RecordingError(`${where}: a Stripe cancellation needs sentAt (it has no timestamp of its own)`);
        const target = str((body.cancel as Record<string, unknown> | undefined)?.identifier);
        out.push({
          id: `cancel:${target || '(missing identifier)'}@${where}`,
          customer: '(correction)',
          eventName: str(body.event_name) || '(missing event name)',
          quantity: '0',
          timestamp: sentAt,
          receivedAt: sentAt,
          cancels: target || '(missing identifier)',
        });
        return;
      }
      const payload = (body.payload ?? {}) as Record<string, unknown>;
      const identifier = body.identifier === undefined ? undefined : str(body.identifier);
      const timestamp = body.timestamp === undefined ? sentAt : unixToIso(body.timestamp);
      if (timestamp === undefined) throw new RecordingError(`${where}: Stripe event has no timestamp and the line has no sentAt`);
      out.push({
        // Stripe generates a unique identifier when none is sent, so such events never collide.
        id: identifier ?? `auto:${where}`,
        customer: str(payload[customerKey]) || '(missing customer)',
        eventName: str(body.event_name) || '(missing event name)',
        quantity: str(payload[valueKey]),
        timestamp,
        ...arrival,
        ...(opts.keepProperties ? { metadata: stringProps(payload) } : {}),
      });
    } else if (rec.provider === 'metronome') {
      request++;
      if (!Array.isArray(rec.body)) {
        throw new RecordingError(`${where}: Metronome ingest body must be a bare JSON array of events (a wrapped body such as {"usage": [...]} is a 400 at Metronome)`);
      }
      const batch = `request-${request}`;
      for (const [i, e] of (rec.body as Record<string, unknown>[]).entries()) {
        const props = (e?.properties ?? {}) as Record<string, unknown>;
        out.push({
          id: str(e?.transaction_id) || `missing-transaction-id:${where}#${i}`,
          customer: str(e?.customer_id) || '(missing customer)',
          eventName: str(e?.event_type) || '(missing event type)',
          quantity: quantityOf(props, str(e?.event_type)),
          timestamp: str(e?.timestamp),
          ...arrival,
          batch,
          ...(opts.keepProperties ? { metadata: stringProps(props) } : {}),
        });
      }
    } else if (rec.provider === 'orb') {
      // POST /v1/ingest { events: [{ idempotency_key, customer_id | external_customer_id, event_name, timestamp, properties }] }
      request++;
      const events = (rec.body as { events?: unknown })?.events;
      if (!Array.isArray(events)) throw new RecordingError(`${where}: Orb ingest body must be { "events": [...] }`);
      const batch = `request-${request}`;
      for (const [i, e] of (events as Record<string, unknown>[]).entries()) {
        const props = (e?.properties ?? {}) as Record<string, unknown>;
        out.push({
          id: str(e?.idempotency_key) || `missing-idempotency-key:${where}#${i}`,
          customer: str(e?.external_customer_id ?? e?.customer_id) || '(missing customer)',
          eventName: str(e?.event_name) || '(missing event name)',
          quantity: quantityOf(props, str(e?.event_name)),
          timestamp: str(e?.timestamp),
          ...arrival,
          batch,
          ...(opts.keepProperties ? { metadata: stringProps(props) } : {}),
        });
      }
    } else if (rec.provider === 'lago') {
      // POST /api/v1/events { event } or /api/v1/events/batch { events } (all-or-nothing). Lago deduplicates on
      // transaction_id together with the subscription, so the identifier here is both.
      request++;
      const b = (rec.body ?? {}) as { event?: unknown; events?: unknown };
      const events = (b.event ? [b.event] : Array.isArray(b.events) ? b.events : null) as Record<string, unknown>[] | null;
      if (!events) throw new RecordingError(`${where}: Lago body must be { "event": {...} } or { "events": [...] }`);
      const batch = `request-${request}`;
      for (const [i, e] of events.entries()) {
        const props = (e?.properties ?? {}) as Record<string, unknown>;
        const tx = str(e?.transaction_id) || `missing-transaction-id:${where}#${i}`;
        const sub = str(e?.external_subscription_id);
        // Lago timestamps are unix seconds, possibly with a fraction for milliseconds; absent means "now". Lago
        // refuses anything else, an ISO string included (verified on Lago v1.57.0), so it is kept unparseable.
        const ts = e?.timestamp === undefined || e?.timestamp === null ? (sentAt ?? '') : /^\d+(\.\d+)?$/.test(str(e.timestamp))
          ? new Date(Math.round(Number(e.timestamp) * 1000)).toISOString().replace('.000Z', 'Z') : `not unix seconds: ${str(e.timestamp)}`;
        out.push({
          id: tx,
          ...(sub ? { idempotencyKey: `${tx}|${sub}` } : {}),
          customer: str(e?.external_customer_id ?? e?.external_subscription_id) || '(missing customer)',
          eventName: str(e?.code) || '(missing code)',
          quantity: quantityOf(props, str(e?.code)),
          timestamp: ts,
          ...arrival,
          ...(b.events ? { batch } : {}),
          ...(opts.keepProperties ? { metadata: stringProps(props) } : {}),
        });
      }
    } else if (rec.provider === 'polar') {
      // POST /v1/events/ingest { events: [{ name, external_customer_id | customer_id, external_id?, timestamp?, metadata }] }.
      // Polar deduplicates on external_id only; an event without one is never a duplicate, so it gets its own key.
      request++;
      const events = (rec.body as { events?: unknown })?.events;
      if (!Array.isArray(events)) throw new RecordingError(`${where}: Polar ingest body must be { "events": [...] }`);
      const batch = `request-${request}`;
      for (const [i, e] of (events as Record<string, unknown>[]).entries()) {
        const props = (e?.metadata ?? {}) as Record<string, unknown>;
        const externalId = str(e?.external_id);
        out.push({
          id: externalId || `no-external-id:${where}#${i}`,
          customer: str(e?.external_customer_id ?? e?.customer_id) || '(missing customer)',
          eventName: str(e?.name) || '(missing name)',
          quantity: quantityOf(props, str(e?.name)),
          timestamp: e?.timestamp === undefined || e?.timestamp === null ? (sentAt ?? '') : unixToIso(e.timestamp),
          ...arrival,
          batch,
          ...(opts.keepProperties ? { metadata: stringProps(props) } : {}),
        });
      }
    } else if (rec.provider === 'openmeter') {
      // POST /api/v1/events: one CloudEvent, or an array of them. OpenMeter deduplicates on id together with source;
      // subject is the customer and data holds the values (quantityProperty may be written as a JSONPath, $.tokens).
      request++;
      const body = rec.body;
      const events = (Array.isArray(body) ? body : body && typeof body === 'object' ? [body] : null) as Record<string, unknown>[] | null;
      if (!events) throw new RecordingError(`${where}: OpenMeter body must be a CloudEvent or an array of them`);
      const batch = `request-${request}`;
      const prop = opts.quantityProperty?.replace(/^\$\./, '');
      for (const [i, e] of events.entries()) {
        const data = (e?.data ?? {}) as Record<string, unknown>;
        const id = str(e?.id) || `missing-id:${where}#${i}`;
        out.push({
          id,
          idempotencyKey: `${str(e?.source)}|${id}`,
          customer: str(e?.subject) || '(missing subject)',
          eventName: str(e?.type) || '(missing type)',
          quantity: prop ? str(data[prop]) : '1',
          timestamp: e?.time === undefined || e?.time === null ? (sentAt ?? '') : str(e.time),
          ...arrival,
          ...(Array.isArray(body) ? { batch } : {}),
          ...(opts.keepProperties ? { metadata: stringProps(data) } : {}),
        });
      }
    } else if (rec.provider === undefined) {
      if (typeof rec.id !== 'string' || typeof rec.customer !== 'string' || typeof rec.timestamp !== 'string') {
        throw new RecordingError(`${where}: a Billconcile event needs string id, customer and timestamp (or set "provider" to stripe or metronome)`);
      }
      out.push({
        id: rec.id,
        customer: rec.customer,
        eventName: str(rec.eventName),
        quantity: rec.quantity === undefined ? '1' : str(rec.quantity),
        timestamp: rec.timestamp,
        ...(rec.receivedAt !== undefined ? { receivedAt: str(rec.receivedAt) } : arrival),
        ...(rec.idempotencyKey !== undefined ? { idempotencyKey: str(rec.idempotencyKey) } : {}),
        ...(rec.batch !== undefined ? { batch: str(rec.batch) } : {}),
      });
    } else {
      throw new RecordingError(`${where}: unknown provider "${str(rec.provider)}" (expected stripe, metronome, lago, orb, openmeter or polar)`);
    }
  }
}
