/**
 * @billconcile/recorder: records the usage requests your application sends to Stripe or Metronome, from inside
 * your own tests, so Billconcile scenarios can assert on what your code really sends (scenario `eventsFile`).
 *
 * Give the returned `fetch` to the provider SDK (or your own HTTP code) in tests:
 *   Stripe:    new Stripe(key, { httpClient: Stripe.createFetchHttpClient(recorder.fetch) })
 *   Metronome: new Metronome({ bearerToken, fetch: recorder.fetch })
 *
 * Usage requests (POST /v1/billing/meter_events, POST /v1/ingest) are written to `file` and answered with a
 * success response; nothing reaches the network. Any other request goes to `fallback`, or fails by default,
 * so a test can never call a real provider by accident.
 *
 * For apps in other languages, startRecordingServer() (CLI: `billconcile record`) does the same over HTTP.
 *
 * Fault injection, by usage-request number (1 = the first usage request):
 *   loseResponses: the provider ACCEPTED the request (it is recorded) but the response never arrives;
 *                  fetch rejects like a dropped connection. This is the case that double-bills.
 *   failRequests:  the request never reaches the provider (not recorded); answered with HTTP 503.
 *   timeoutRequests: the request never reaches the provider and hangs: fetch rejects when the caller's
 *                  AbortSignal fires (AbortSignal.timeout), or at once with a TimeoutError when it has none.
 *   rateLimitRequests: answered with HTTP 429 and Retry-After: 1; not recorded.
 *   delayRequests: accepted, but it arrives that many seconds later (out of order, late for the close).
 *   outages:       by the clock: every request in [from, to) gets 503 (or `status`); not recorded.
 *   preset:        a named set from FAULT_PRESETS ('lost-response', 'timeout', 'rate-limited', 'flaky-network', ...).
 */
import { classify, createUsageLog, type UsageLogOptions } from './log.js';

export { classify, decodeStripeForm, providerOf, FAULT_PRESETS, FAULT_PRESET_NAMES, resolveFaults, type FaultPreset, type Faults, type Outage, type Provider } from './log.js';
export { startRecordingServer, type RecordingServer, type RecordingServerOptions } from './server.js';
export { createSendLog, minimalBody, outcomeOf, type Outcome, type SendLogOptions } from './sendlog.js';

export interface RecorderOptions extends UsageLogOptions {
  /** Handles requests that are not usage requests. Default: reject them. */
  fallback?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

export interface Recorder {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Usage requests seen so far, including failed and lost ones. */
  readonly requests: number;
  /** Usage requests written to the file (those the provider "accepted"). */
  readonly recorded: number;
}

async function bodyText(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  const body = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
  if (body === undefined || body === null) return '';
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  return await new Response(body as BodyInit).text();
}

export function createRecorder(opts: RecorderOptions): Recorder {
  const log = createUsageLog(opts);

  const recorderFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const provider = classify(method, url.pathname);
    if (!provider) {
      if (opts.fallback) return opts.fallback(input, init);
      throw new Error(`@billconcile/recorder: unexpected ${method} ${url.origin}${url.pathname}; pass a fallback to allow it`);
    }
    const outcome = log.handle(provider, await bodyText(input, init));
    if (outcome.kind === 'lose') {
      throw new TypeError(`fetch failed (Billconcile: simulated lost response for usage request ${outcome.request}; the provider accepted it)`);
    }
    if (outcome.kind === 'timeout') {
      const message = `Billconcile: simulated timeout of usage request ${outcome.request} (it never reached the provider)`;
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      if (!signal) throw new DOMException(message, 'TimeoutError');
      // Hang like a real request until the caller gives up.
      return new Promise<never>((_, reject) => {
        const fail = () => reject(signal.reason ?? new DOMException(message, 'TimeoutError'));
        if (signal.aborted) fail(); else signal.addEventListener('abort', fail, { once: true });
      });
    }
    return new Response(JSON.stringify(outcome.body), { status: outcome.status, headers: { 'content-type': 'application/json', ...(outcome.headers ?? {}) } });
  };

  return {
    fetch: recorderFetch,
    get requests() { return log.requests; },
    get recorded() { return log.recorded; },
  };
}
export { isLoopbackHost, RecorderExposureError } from './server.js';
export { createUsageLedger, UsageLedgerWriteError, type LedgerFs, type UsageLedgerOptions, type UsageRecord } from './usage-ledger.js';
