import { describe, expect, it } from 'vitest';
import { withRetries } from '@billconcile/core';
import { StripeClient } from '@billconcile/stripe';
import { lagoClient } from '../src/index.js';

const answers = (...statuses: number[]) => {
  let i = 0;
  const seen: string[] = [];
  const fetch = async (_url: string, init: { method: string }) => {
    seen.push(init.method);
    const status = statuses[Math.min(i++, statuses.length - 1)]!;
    return { status, headers: { get: (h: string) => (h === 'retry-after' && status === 429 ? '2' : null) }, text: async () => JSON.stringify(status === 200 ? { subscriptions: [], meta: {} } : { error: 'slow down' }) };
  };
  return { fetch, seen };
};

describe('retries on rate limits and outages', () => {
  it('waits as asked (Retry-After), then doubles, and gives up after four retries', async () => {
    const waits: number[] = [];
    let n = 0;
    const res = await withRetries(async () => ({ status: [429, 503, 503, 200][n++]!, headers: { get: (h: string) => (h === 'retry-after' && n === 1 ? '3' : null) } }), { sleep: async (ms) => { waits.push(ms); } });
    expect(res.status).toBe(200);
    expect(waits).toEqual([3000, 1000, 2000]);
    const always = await withRetries(async () => ({ status: 503 }), { sleep: async () => {} });
    expect(always.status).toBe(503);
  });

  it('a provider read survives a 429', async () => {
    const api = answers(429, 200);
    const c = lagoClient('k', { allowLiveRead: true, fetch: api.fetch, retry: { sleep: async () => {} } });
    await expect(c.get('/subscriptions')).resolves.toMatchObject({ subscriptions: [] });
    expect(api.seen).toEqual(['GET', 'GET']);
  });

  it('a Stripe write is never sent twice', async () => {
    const api = answers(503, 200);
    const c = new StripeClient('sk_test_abc', { fetch: api.fetch as never, retry: { sleep: async () => {} } });
    await expect(c.request('POST', '/v1/billing/meter_events', { event_name: 'x' })).rejects.toThrow();
    expect(api.seen).toEqual(['POST']);
  });
});
