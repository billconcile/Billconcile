import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRecorder, decodeStripeForm } from '../src/index.js';

const tmp = () => join(mkdtempSync(join(tmpdir(), 'billconcile-rec-')), 'nested/dir/usage.jsonl');
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const stripeBody = (id: string) =>
  new URLSearchParams({ event_name: 'api', identifier: id, timestamp: '1768478400', 'payload[stripe_customer_id]': 'cus_1', 'payload[value]': '3' });
const STRIPE = 'https://api.stripe.com/v1/billing/meter_events';
const METRONOME = 'https://api.metronome.com/v1/ingest';

describe('@billconcile/recorder', () => {
  it('decodes Stripe form bodies into nested objects', () => {
    expect(decodeStripeForm(stripeBody('x').toString())).toEqual({
      event_name: 'api', identifier: 'x', timestamp: '1768478400', payload: { stripe_customer_id: 'cus_1', value: '3' },
    });
  });

  it('records Stripe meter events (string, URLSearchParams or Request bodies) and answers 200 without the network', async () => {
    const file = tmp();
    const r = createRecorder({ file, now: () => new Date('2026-01-15T12:00:00Z') });
    const a = await r.fetch(STRIPE, { method: 'POST', body: stripeBody('a') });
    await r.fetch(STRIPE, { method: 'POST', body: stripeBody('b').toString() });
    await r.fetch(new Request(STRIPE, { method: 'POST', body: stripeBody('c') }));
    expect(a.status).toBe(200);
    expect(await a.json()).toMatchObject({ object: 'billing.meter_event', identifier: 'a', livemode: false });
    const rec = lines(file);
    expect(rec.map((l) => l.body.identifier)).toEqual(['a', 'b', 'c']);
    expect(rec[0]).toMatchObject({ provider: 'stripe', sentAt: '2026-01-15T12:00:00.000Z', request: 1 });
  });

  it('records a Metronome ingest request as one line holding the whole array', async () => {
    const file = tmp();
    const r = createRecorder({ file });
    const body = JSON.stringify([{ transaction_id: 't1', customer_id: 'c', event_type: 'e', timestamp: '2026-01-15T12:00:00Z' }, { transaction_id: 't2' }]);
    expect((await r.fetch(METRONOME, { method: 'POST', body })).status).toBe(200);
    const [line] = lines(file);
    expect(line.provider).toBe('metronome');
    expect(line.body).toHaveLength(2);
  });

  it('a lost response is recorded (the provider accepted it) and fetch rejects', async () => {
    const file = tmp();
    const r = createRecorder({ file, loseResponses: [2] });
    await r.fetch(STRIPE, { method: 'POST', body: stripeBody('a') });
    await expect(r.fetch(STRIPE, { method: 'POST', body: stripeBody('b') })).rejects.toThrow(/simulated lost response for usage request 2/);
    expect(lines(file).map((l) => l.body.identifier)).toEqual(['a', 'b']);
  });

  it('a failed request is answered 503 and NOT recorded (it never reached the provider)', async () => {
    const file = tmp();
    const r = createRecorder({ file, failRequests: [1] });
    expect((await r.fetch(STRIPE, { method: 'POST', body: stripeBody('a') })).status).toBe(503);
    expect((await r.fetch(STRIPE, { method: 'POST', body: stripeBody('a') })).status).toBe(200);
    expect(lines(file)).toHaveLength(1);
    expect([r.requests, r.recorded]).toEqual([2, 1]);
  });

  it('refuses any other request unless a fallback is given, so tests never reach a real provider', async () => {
    const r = createRecorder({ file: tmp() });
    await expect(r.fetch('https://api.stripe.com/v1/customers', { method: 'POST' })).rejects.toThrow(/unexpected POST/);
    await expect(r.fetch(STRIPE)).rejects.toThrow(/unexpected GET/);
    const withFallback = createRecorder({ file: tmp(), fallback: async () => new Response('{"id":"cus_1"}') });
    expect(await (await withFallback.fetch('https://api.stripe.com/v1/customers', { method: 'POST' })).json()).toEqual({ id: 'cus_1' });
  });

  it('truncates the file on creation unless append is set', async () => {
    const file = tmp();
    await createRecorder({ file }).fetch(STRIPE, { method: 'POST', body: stripeBody('a') });
    await createRecorder({ file, append: true }).fetch(STRIPE, { method: 'POST', body: stripeBody('b') });
    expect(lines(file)).toHaveLength(2);
    createRecorder({ file });
    expect(readFileSync(file, 'utf8')).toBe('');
  });
});
