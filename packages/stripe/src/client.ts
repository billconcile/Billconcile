/**
 * Minimal Stripe REST client.
 *
 * Safety rules (from the Billconcile spec):
 *   - Test-mode keys (sk_test_, rk_test_) may read and write. Every response is checked for livemode: true, and
 *     the run aborts if one appears.
 *   - Live data is READ-ONLY and needs explicit configuration: only a restricted live key (rk_live_), only with
 *     allowLiveRead (the CLI's --allow-live-read), and only GET requests: any other method is refused before it
 *     is sent. A live secret key (sk_live_) is always refused: it can do anything.
 *   - The key is never logged: errors and messages are passed through redact().
 *   - The key is read from the environment by the caller and kept only in memory.
 */

import { withRetries } from '@billconcile/core';
import { globalFetch } from '@billconcile/core';

type RetryOptions = Parameters<typeof withRetries>[1];
export class StripeSafetyError extends Error {
  override name = 'StripeSafetyError';
}

export class StripeApiError extends Error {
  override name = 'StripeApiError';
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
    readonly type: string | undefined,
  ) {
    super(message);
  }
}

const TEST_KEY = /^(sk|rk)_test_[A-Za-z0-9]+$/;

/** Throws unless `key` is a Stripe test-mode secret or restricted key. Never echoes the key. */
export function assertTestKey(key: string | undefined): asserts key is string {
  if (!key) throw new StripeSafetyError('No Stripe key. Set STRIPE_SECRET_KEY to a test-mode key (sk_test_... or, better, a restricted rk_test_...), or to a restricted live key (rk_live_..., read permissions only) and add --allow-live-read.');
  const k = key.trim();
  if (/^(sk|rk)_live_/.test(k)) throw new StripeSafetyError('Refusing a LIVE Stripe key. Billconcile only talks to Stripe test mode.');
  if (/^pk_/.test(k)) throw new StripeSafetyError('That is a publishable key. Billconcile needs a test-mode secret or restricted key (sk_test_/rk_test_).');
  if (!TEST_KEY.test(k)) throw new StripeSafetyError('Unrecognized Stripe key format. Expected sk_test_... or rk_test_....');
}

/** Removes anything that looks like a Stripe key from a string. */
export function redact(text: string): string {
  return text.replace(/\b(sk|rk|pk)_(test|live)_[A-Za-z0-9]+/g, '$1_$2_[REDACTED]');
}

export interface Params {
  [key: string]: string | number | boolean | undefined | Params;
}

/** Stripe's form encoding: nested objects become key[sub]=value. */
export function formEncode(params: Params, prefix = ''): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') {
      const nested = formEncode(v, key);
      if (nested) parts.push(nested);
    } else {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return parts.join('&');
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number;
  headers?: { get(name: string): string | null };
  text: () => Promise<string>;
}>;

export class StripeClient {
  readonly #key: string;
  readonly #fetch: FetchLike;
  readonly #retry: RetryOptions;
  readonly #base: string;
  requests = 0;

  /** 'test': test mode, reads and writes. 'live-read': live mode, GET only. */
  readonly mode: 'test' | 'live-read';

  /** A Stripe Apps OAuth access token: GET only in either mode (the app's permissions are read-only anyway). */
  readonly #getOnly: boolean;

  constructor(key: string | undefined, opts: { fetch?: FetchLike; baseUrl?: string; allowLiveRead?: boolean; retry?: RetryOptions; oauth?: { livemode: boolean } } = {}) {
    const k = key?.trim();
    this.#getOnly = Boolean(opts.oauth);
    if (opts.oauth) {
      // The token's format is not documented, so the mode comes from the token response, not a prefix.
      if (!k) throw new StripeSafetyError('No OAuth access token');
      if (opts.oauth.livemode && !opts.allowLiveRead) throw new StripeSafetyError('That is a LIVE connection. Reading live billing data needs explicit consent.');
      this.mode = opts.oauth.livemode ? 'live-read' : 'test';
    } else if (k && /^rk_live_[A-Za-z0-9]+$/.test(k)) {
      if (!opts.allowLiveRead) throw new StripeSafetyError('That is a LIVE key. Reading live billing data needs explicit consent: pass --allow-live-read (accepted only by commands that just read: assure, stripe drift, stripe import). Billconcile never writes to a live account.');
      this.mode = 'live-read';
    } else if (k && /^sk_live_/.test(k)) {
      throw new StripeSafetyError(opts.allowLiveRead
        ? 'Refusing a live SECRET key: it can change anything in the account. Create a restricted key (rk_live_...) with Read access to Billing Meters, Invoices and Prices only (and Customers if you map customers by metadata), and use that.'
        : 'Refusing a LIVE Stripe key. Use a test-mode key, or for read-only reconciliation of live data a restricted rk_live_ key with --allow-live-read.');
    } else {
      assertTestKey(key);
      this.mode = 'test';
    }
    this.#key = k!;
    this.#fetch = opts.fetch ?? globalFetch;
    this.#retry = opts.retry ?? {};
    this.#base = opts.baseUrl ?? 'https://api.stripe.com';
  }

  async request<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'DELETE', path: string, params: Params = {}, extraHeaders: Record<string, string> = {}): Promise<T> {
    if ((this.mode === 'live-read' || this.#getOnly) && method !== 'GET') {
      throw new StripeSafetyError(`Refusing ${method} ${path}: Billconcile only reads ${this.#getOnly ? 'through a Stripe connection' : 'live data'}.`);
    }
    const body = formEncode(params);
    const url = method === 'GET' && body ? `${this.#base}${path}?${body}` : `${this.#base}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#key}`,
      'User-Agent': 'billconcile-stripe-probe/0.1',
      ...extraHeaders,
    };
    if (method !== 'GET') headers['Content-Type'] = 'application/x-www-form-urlencoded';
    this.requests++;
    let res;
    try {
      // Reads are retried on rate limits and brief outages; a write (test-mode probe) is never sent twice.
      res = method === 'GET'
        ? await withRetries(() => this.#fetch(url, { method, headers }), this.#retry)
        : await this.#fetch(url, { method, headers, body });
    } catch (err) {
      throw new Error(redact(`Network error calling Stripe ${method} ${path}: ${(err as Error).message}`));
    }
    const text = await res.text();
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new StripeApiError(redact(`Stripe ${method} ${path} returned non-JSON (HTTP ${res.status})`), res.status, undefined, undefined);
    }
    if (json.livemode === true && this.mode === 'test') throw new StripeSafetyError(`Stripe returned a LIVE-mode object from ${path}; aborting.`);
    if (res.status >= 400 || json.error) {
      const e = (json.error ?? {}) as { message?: string; code?: string; type?: string };
      throw new StripeApiError(redact(e.message ?? `HTTP ${res.status}`), res.status, e.code, e.type);
    }
    return json as T;
  }
}
