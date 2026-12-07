/**
 * A read-only HTTP client shared by the provider adapters. The rules every adapter follows:
 *   - a provider key is used only with explicit consent (allowLiveRead), because most providers cannot tell a
 *     test key from a production one;
 *   - only GET is sent: anything else is refused before it leaves the machine;
 *   - the key is never logged: every error message passes through redact();
 *   - only HTTPS, except for localhost (a self-hosted instance on the same machine).
 */
import { Decimal } from 'decimal.js';
import { withRetries } from '@billconcile/core';
import { globalFetch } from '@billconcile/core';

export class ProviderSafetyError extends Error {
  override name = 'ProviderSafetyError';
}

export class ProviderApiError extends Error {
  override name = 'ProviderApiError';
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string> }) => Promise<{ status: number; headers?: { get(name: string): string | null }; text: () => Promise<string> }>;

export interface ClientOptions {
  fetch?: FetchLike;
  baseUrl?: string;
  allowLiveRead?: boolean;
  /** Basic auth with the key as the user name (Chargebee), instead of a Bearer token. */
  basicAuth?: boolean;
  /**
   * The address itself proves the data is not live (Polar's sandbox, a Chargebee "-test" site): then no consent
   * is needed. Set only by the adapters, from the address.
   */
  testData?: boolean;
  /** Retries on rate limits and brief outages (tests make the waits instant). */
  retry?: Parameters<typeof withRetries>[1];
}

export type Query = Record<string, string | number | boolean | undefined | (string | number)[]>;

export class ReadOnlyClient {
  readonly #token: string;
  readonly #fetch: FetchLike;
  readonly #retry: Parameters<typeof withRetries>[1];
  readonly #auth: string;
  /** "test" when the address proves test data, else "live". */
  readonly mode: 'test' | 'live';
  readonly base: string;
  requests = 0;

  constructor(readonly provider: string, token: string | undefined, envName: string, defaultBase: string, opts: ClientOptions = {}) {
    const t = token?.trim();
    if (!t) throw new ProviderSafetyError(`No ${provider} key. Set ${envName}, ideally to a key with read-only access.`);
    if (!opts.allowLiveRead && !opts.testData) {
      throw new ProviderSafetyError(`${provider} keys do not show whether they are for test or production data, so Billconcile treats every one as live. Reading it needs explicit consent: pass --allow-live-read (or assure.allowLiveRead). Billconcile only sends GET requests to ${provider}.`);
    }
    const base = (opts.baseUrl ?? defaultBase).replace(/\/+$/, '');
    let url: URL;
    try { url = new URL(base); } catch { throw new ProviderSafetyError(`${provider} address "${base}" is not a URL`); }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new ProviderSafetyError(`The ${provider} address must use https (plain http only for localhost), so the key is never sent unencrypted.`);
    this.#token = t;
    this.#fetch = opts.fetch ?? globalFetch;
    this.#retry = opts.retry ?? {};
    this.#auth = opts.basicAuth ? `Basic ${Buffer.from(`${t}:`).toString('base64')}` : `Bearer ${t}`;
    this.mode = opts.testData ? 'test' : 'live';
    this.base = base;
  }

  redact(text: string): string {
    return text.split(this.#token).join('[REDACTED]').split(this.#auth.replace(/^\S+ /, '')).join('[REDACTED]');
  }

  async get<T>(path: string, query: Query = {}): Promise<T> {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined) continue;
      for (const one of Array.isArray(v) ? v : [v]) parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(one))}`);
    }
    const url = `${this.base}${path}${parts.length ? `?${parts.join('&')}` : ''}`;
    this.requests++;
    let res;
    try {
      res = await withRetries(() => this.#fetch(url, { method: 'GET', headers: { Authorization: this.#auth, Accept: 'application/json', 'User-Agent': 'billconcile/0.1' } }), this.#retry);
    } catch (err) {
      throw new Error(this.redact(`Network error calling ${this.provider} GET ${path}: ${(err as Error).message}`));
    }
    const text = await res.text();
    let json: unknown;
    try { json = JSON.parse(text); } catch { throw new ProviderApiError(this.redact(`${this.provider} GET ${path} returned non-JSON (HTTP ${res.status})`), res.status); }
    if (res.status >= 400) {
      const o = json as { error?: string | { message?: string }; message?: string; title?: string; detail?: string };
      const message = typeof o.error === 'string' ? o.error : o.error?.message ?? o.message ?? o.detail ?? o.title ?? `HTTP ${res.status}`;
      throw new ProviderApiError(this.redact(`${this.provider} GET ${path}: ${message}`), res.status);
    }
    return json as T;
  }
}

/** A decimal string in major units ("12.50") to integer minor units, or null when it does not fit exactly. */
export function toMinor(amount: string, digits: number): number | null {
  const v = new Decimal(amount).times(new Decimal(10).pow(digits));
  return v.isInteger() ? v.toNumber() : null;
}

/**
 * ISO period helpers. Some providers end a period inclusively, on its last second ("…T23:59:59Z", or
 * "…T23:59:59+00:00" from Ruby's DateTime#iso8601 in Lago); Billconcile periods end exclusively. Any end on a
 * :59 second, in any time zone, is read as the next whole second.
 */
export const ms = (iso: string) => Date.parse(iso);
export const inclusiveEnd = (iso: string) => {
  const t = ms(iso);
  return Math.floor(t / 1000) % 60 === 59 ? Math.floor(t / 1000) * 1000 + 1000 : t;
};

const ZERO = new Set(['bif', 'clp', 'djf', 'gnf', 'isk', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);
const THREE = new Set(['bhd', 'iqd', 'jod', 'kwd', 'lyd', 'omr', 'tnd']);
/**
 * ISO 4217 minor-unit digits, for providers that write amounts the ISO way. Not core's currencyDigits, which
 * follows Stripe (Stripe sends ISK and UGX as two-decimal amounts, and has its own zero-decimal list).
 */
export const currencyDigits = (currency: string) => (ZERO.has(currency.toLowerCase()) ? 0 : THREE.has(currency.toLowerCase()) ? 3 : 2);
