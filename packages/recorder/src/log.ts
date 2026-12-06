/**
 * The part shared by the in-process recorder (a fetch) and the recording server (HTTP): numbering usage
 * requests, applying fault injection, writing the JSON Lines file and choosing the provider's reply.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type Provider = 'stripe' | 'metronome' | 'lago' | 'orb' | 'openmeter' | 'polar';

export interface UsageLogOptions {
  /** JSON Lines file to write. Truncated when created unless `append` is set. */
  file: string;
  append?: boolean;
  /** Clock for sentAt. */
  now?: () => Date;
  /** Usage-request numbers (1 = first) the provider accepts but whose response never arrives. Recorded. */
  loseResponses?: number[];
  /** Usage-request numbers that never reach the provider; answered with HTTP 503. Not recorded. */
  failRequests?: number[];
  /**
   * Usage-request number -> seconds: the request is accepted but reaches the provider that much later, as if
   * held in a queue. Its arrival (sentAt) is shifted, so later requests can overtake it: out-of-order
   * delivery, and backfills that arrive after a period closed or after the age limit.
   */
  delayRequests?: Record<number, number>;
  /** Usage-request numbers that time out: they never reach the provider and get no answer. Not recorded. */
  timeoutRequests?: number[];
  /** Usage-request numbers refused with HTTP 429 (rate limited, Retry-After: 1). Not recorded. */
  rateLimitRequests?: number[];
  /**
   * Windows (by the recorder's clock) in which the provider is down: every usage request in [from, to) gets
   * `status` (default 503) and is not recorded. Use with a test clock to put an outage at the end of a period.
   */
  outages?: Outage[];
  /** A named set of faults (FAULT_PRESETS); explicit faults are added to it. */
  preset?: FaultPreset;
}

export interface Outage { from: string; to: string; status?: number }

export interface Faults {
  loseResponses?: number[];
  failRequests?: number[];
  delayRequests?: Record<number, number>;
  timeoutRequests?: number[];
  rateLimitRequests?: number[];
  outages?: Outage[];
  preset?: FaultPreset;
}

/**
 * Named fault sets for the failures usage reporting meets in production. Numbers are usage requests in the
 * session (1 = first), so each preset leaves the first request alone and hits the ones after it.
 */
export const FAULT_PRESETS = {
  /** The provider accepts request 2 but the answer is lost: a retry must not bill it twice. */
  'lost-response': { loseResponses: [2] },
  /** Request 2 fails with 503 and never arrives: it must be retried. */
  'server-error': { failRequests: [2] },
  /** Request 2 hangs and times out without arriving: it must be retried, with the same identifier. */
  timeout: { timeoutRequests: [2] },
  /** Requests 2 and 3 are rate limited (429): the reporter must back off and retry, not drop them. */
  'rate-limited': { rateLimitRequests: [2, 3] },
  /** Request 2 arrives two hours late, as from a stuck queue: after the invoice closes if sent near the end. */
  'late-delivery': { delayRequests: { 2: 7200 } },
  /** All of the above at once, on requests 2 to 8. */
  'flaky-network': { loseResponses: [2], failRequests: [3], timeoutRequests: [4], rateLimitRequests: [5, 6], delayRequests: { 8: 7200 } },
} as const satisfies Record<string, Omit<Faults, 'preset' | 'outages'>>;
export type FaultPreset = keyof typeof FAULT_PRESETS;
export const FAULT_PRESET_NAMES = Object.keys(FAULT_PRESETS) as FaultPreset[];

/** A preset merged with explicit faults (explicit lists are added; delays override per request). */
export function resolveFaults(f: Faults): Required<Omit<Faults, 'preset'>> {
  if (f.preset !== undefined && !(f.preset in FAULT_PRESETS)) throw new Error(`Unknown fault preset "${String(f.preset)}". One of: ${FAULT_PRESET_NAMES.join(', ')}`);
  const p: Faults = f.preset ? FAULT_PRESETS[f.preset] : {};
  const both = (a?: readonly number[], b?: readonly number[]) => [...(a ?? []), ...(b ?? [])];
  for (const o of f.outages ?? []) {
    if (Number.isNaN(Date.parse(o.from)) || Number.isNaN(Date.parse(o.to)) || Date.parse(o.to) <= Date.parse(o.from)) throw new Error('An outage needs ISO-8601 from and to, with to after from');
  }
  return {
    loseResponses: both(p.loseResponses, f.loseResponses),
    failRequests: both(p.failRequests, f.failRequests),
    timeoutRequests: both(p.timeoutRequests, f.timeoutRequests),
    rateLimitRequests: both(p.rateLimitRequests, f.rateLimitRequests),
    delayRequests: { ...(p.delayRequests ?? {}), ...(f.delayRequests ?? {}) },
    outages: [...(f.outages ?? [])],
  };
}

export type Outcome =
  | { kind: 'reply'; status: number; body: unknown; headers?: Record<string, string> }
  /** Never reached the provider; the caller must make the request hang until the client gives up. */
  | { kind: 'timeout'; request: number }
  /** Recorded, but the caller must make the response disappear (reject the fetch, drop the connection). */
  | { kind: 'lose'; request: number };

/** Decodes Stripe's form encoding (payload[stripe_customer_id]=x) into nested objects. */
export function decodeStripeForm(body: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(body)) {
    const path = key.split('[').map((p) => p.replace(/\]$/, ''));
    let node = out;
    path.forEach((p, i) => {
      if (i === path.length - 1) node[p] = value;
      else node = (node[p] ??= {}) as Record<string, unknown>;
    });
  }
  return out;
}

/** Which provider a request is a usage request for, or null. Only the path matters, so any base URL works. */
export function classify(method: string, pathname: string): Provider | null {
  if (method.toUpperCase() !== 'POST') return null;
  if (pathname === '/v1/billing/meter_events' || pathname === '/v1/billing/meter_event_adjustments') return 'stripe';
  // Metronome and Orb share the path; the body tells them apart (Metronome: a bare array, Orb: { events }).
  if (pathname === '/v1/ingest') return 'metronome';
  // Lago and OpenMeter share /api/v1/events; the body tells them apart (OpenMeter: CloudEvents, see providerOf).
  if (pathname === '/api/v1/events' || pathname === '/api/v1/events/batch') return 'lago';
  if (pathname === '/v1/events/ingest') return 'polar';
  return null;
}

/** Settles the providers that share a path, from the parsed body: Orb sends { events }, OpenMeter CloudEvents. */
export function providerOf(byPath: Provider, body: unknown): Provider {
  if (byPath === 'metronome' && body && typeof body === 'object' && !Array.isArray(body) && Array.isArray((body as { events?: unknown }).events)) return 'orb';
  if (byPath === 'lago') {
    const first = Array.isArray(body) ? body[0] : body;
    if (Array.isArray(body) || (first && typeof first === 'object' && 'specversion' in first)) return 'openmeter';
  }
  return byPath;
}

export function createUsageLog(opts: UsageLogOptions) {
  mkdirSync(dirname(opts.file), { recursive: true });
  if (!opts.append) writeFileSync(opts.file, '');
  const now = opts.now ?? (() => new Date());
  let lose = new Set<number>();
  let fail = new Set<number>();
  let timeouts = new Set<number>();
  let limited = new Set<number>();
  let outages: { from: number; to: number; status: number }[] = [];
  let delay = new Map<number, number>();
  const setFaults = (f: Faults) => {
    const r = resolveFaults(f);
    lose = new Set(r.loseResponses);
    fail = new Set(r.failRequests);
    timeouts = new Set(r.timeoutRequests);
    limited = new Set(r.rateLimitRequests);
    outages = r.outages.map((o) => ({ from: Date.parse(o.from), to: Date.parse(o.to), status: o.status ?? 503 }));
    delay = new Map(Object.entries(r.delayRequests).map(([k, v]) => [Number(k), v]));
  };
  setFaults(opts);
  let requests = 0;
  let recorded = 0;
  // A session starts at creation or reset(): fault numbers count from its first request, and its lines
  // are kept in memory for billing checks. The file always keeps everything.
  let sessionRequests = 0;
  let session: string[] = [];
  // Lago refuses what it already holds: transaction_id per subscription, kept for the session.
  let lagoSeen = new Set<string>();
  // Polar skips an external_id it already holds (per organization, forever) and counts it as a duplicate.
  let polarSeen = new Set<string>();

  /**
   * Polar's answer, from its source (polarsource/polar @ 4dcc4ee): a timestamp more than 5 seconds ahead of its
   * clock fails validation and refuses the whole request (422, FastAPI's detail list); otherwise 200 with how many
   * events were inserted and how many were skipped as duplicates of an earlier external_id.
   */
  const polarReply = (body: unknown, at: Date): { status: number; body: unknown } => {
    const events = ((body ?? {}) as { events?: Record<string, unknown>[] }).events;
    if (!Array.isArray(events)) return { status: 422, body: { detail: [{ type: 'missing', loc: ['body', 'events'], msg: 'Field required' }] } };
    const detail: unknown[] = [];
    events.forEach((e, i) => {
      const ts = e?.timestamp === undefined || e?.timestamp === null ? null : Date.parse(String(e.timestamp));
      const unix = /^\d+(\.\d+)?$/.test(String(e?.timestamp));
      if (unix) { if (Number(e.timestamp) * 1000 > at.getTime() + 5000) detail.push({ type: 'value_error', loc: ['body', 'events', i, 'timestamp'], msg: 'Value error, Timestamp must be in the past.' }); }
      else if (ts !== null && (Number.isNaN(ts) || !/(Z|[+-]\d\d:?\d\d)$/.test(String(e.timestamp)))) detail.push({ type: 'timezone_aware', loc: ['body', 'events', i, 'timestamp'], msg: 'Input should have timezone info' });
      else if (ts !== null && ts > at.getTime() + 5000) detail.push({ type: 'value_error', loc: ['body', 'events', i, 'timestamp'], msg: 'Value error, Timestamp must be in the past.' });
    });
    if (detail.length) return { status: 422, body: { detail } };
    let inserted = 0;
    let duplicates = 0;
    for (const e of events) {
      const id = e?.external_id === undefined || e?.external_id === null ? null : String(e.external_id);
      if (id !== null && polarSeen.has(id)) { duplicates++; continue; }
      if (id !== null) polarSeen.add(id);
      inserted++;
    }
    return { status: 200, body: { inserted, duplicates } };
  };

  /**
   * Lago's answer to an ingest request, as a real Lago (v1.57.0) gave it on 2026-12-01: a transaction_id the
   * subscription already has, or a timestamp that is not unix seconds, is refused with 422; one refused event
   * refuses the whole batch. Everything else is 200, including events Lago will never bill (an unknown
   * subscription or metric, a non-numeric value): that is what Billconcile's reconciliation is for.
   */
  const lagoReply = (body: unknown): { status: number; body: unknown } => {
    const b = (body ?? {}) as { event?: Record<string, unknown>; events?: Record<string, unknown>[] };
    const events = b.event ? [b.event] : Array.isArray(b.events) ? b.events : [];
    const errors: Record<string, Record<string, string[]>> = {};
    events.forEach((e, i) => {
      const err: Record<string, string[]> = {};
      const ts = e?.timestamp;
      if (ts !== undefined && ts !== null && !/^\d+(\.\d+)?$/.test(String(ts))) err.timestamp = ['invalid_format'];
      if (lagoSeen.has(`${String(e?.transaction_id)}|${String(e?.external_subscription_id)}`)) err.transaction_id = ['value_already_exist'];
      if (Object.keys(err).length) errors[String(i)] = err;
    });
    if (Object.keys(errors).length) {
      return { status: 422, body: { status: 422, error: 'Unprocessable Entity', code: 'validation_errors', error_details: b.event ? errors['0'] : errors } };
    }
    for (const e of events) lagoSeen.add(`${String(e?.transaction_id)}|${String(e?.external_subscription_id)}`);
    return { status: 200, body: b.event ? { event: b.event } : { events: b.events ?? [] } };
  };

  const handle = (provider: Provider, text: string): Outcome => {
    const total = ++requests;
    const n = ++sessionRequests;
    if (fail.has(n)) {
      return { kind: 'reply', status: 503, body: { error: { type: 'api_error', message: `Billconcile: simulated failure of usage request ${n} (never reached the provider)` } } };
    }
    const t = now().getTime();
    const down = outages.find((o) => t >= o.from && t < o.to);
    if (down) {
      return { kind: 'reply', status: down.status, body: { error: { type: 'api_error', message: `Billconcile: simulated provider outage (usage request ${n} never reached the provider)` } } };
    }
    if (limited.has(n)) {
      return { kind: 'reply', status: 429, headers: { 'retry-after': '1' }, body: { error: { type: 'rate_limit_error', message: `Billconcile: simulated rate limit on usage request ${n} (not ingested; retry after 1 second)` } } };
    }
    if (timeouts.has(n)) return { kind: 'timeout', request: n };
    let body: unknown;
    try {
      body = provider === 'stripe' ? decodeStripeForm(text) : JSON.parse(text);
    } catch {
      body = text; // recorded as sent; Billconcile reports the malformed request
    }
    provider = providerOf(provider, body);
    const sentAt = new Date(now().getTime() + (delay.get(n) ?? 0) * 1000);
    const line = JSON.stringify({ provider, sentAt: sentAt.toISOString(), request: total, body });
    appendFileSync(opts.file, `${line}\n`);
    session.push(line);
    recorded++;
    // Lago's verdict is reached when the request arrives, whether or not its response then gets lost.
    const lagoAnswer = provider === 'lago' ? lagoReply(body) : null;
    const polarAnswer = provider === 'polar' ? polarReply(body, sentAt) : null;
    if (lose.has(n)) return { kind: 'lose', request: n };
    if (provider === 'stripe') {
      const b = (body ?? {}) as Record<string, unknown>;
      if (b.type === 'cancel') {
        return { kind: 'reply', status: 200, body: { object: 'billing.meter_event_adjustment', event_name: b.event_name, type: 'cancel', cancel: b.cancel, status: 'pending', livemode: false } };
      }
      return { kind: 'reply', status: 200, body: { object: 'billing.meter_event', event_name: b.event_name, identifier: b.identifier, livemode: false } };
    }
    if (provider === 'orb') return { kind: 'reply', status: 200, body: { validation_failed: [] } };
    if (provider === 'lago') return { kind: 'reply', ...lagoAnswer! };
    if (provider === 'polar') return { kind: 'reply', ...polarAnswer! };
    // OpenMeter answers 204 with no body, duplicates included: it drops them silently after accepting.
    if (provider === 'openmeter') return { kind: 'reply', status: 204, body: undefined };
    return { kind: 'reply', status: 200, body: {} };
  };

  return {
    handle,
    /** Starts a new session: forgets in-memory lines, restarts fault numbering, and sets new faults. */
    reset(faults: Faults = {}) {
      session = [];
      sessionRequests = 0;
      lagoSeen = new Set();
      polarSeen = new Set();
      setFaults(faults);
    },
    /** The current session's recorded lines (JSON Lines text). */
    sessionText: () => session.join('\n'),
    get requests() { return requests; },
    get recorded() { return recorded; },
  };
}
