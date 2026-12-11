/** Synthetic failures: timeouts, rate limits, outage windows and named presets, in-process and over HTTP. */
import { request } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRecorder, FAULT_PRESETS, FAULT_PRESET_NAMES, resolveFaults, startRecordingServer } from '../src/index.js';

/** The requests below carry fixed timestamps (January 2026): the provider's clock is set beside them, or they would be refused as too old. */
const NOW = () => new Date('2026-01-15T12:00:00Z');

const tmp = () => join(mkdtempSync(join(tmpdir(), 'billconcile-faults-')), 'usage.jsonl');
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { body: { identifier: string } });
const event = (id: string) => new URLSearchParams({ event_name: 'api', identifier: id, timestamp: '1768478400', 'payload[stripe_customer_id]': 'cus_1', 'payload[value]': '1' });
const URL_ = 'https://api.stripe.com/v1/billing/meter_events';
const post = (f: typeof fetch, id: string, init: RequestInit = {}) => f(URL_, { method: 'POST', body: event(id), ...init });

describe('in-process faults', () => {
  it('a timeout never reaches the provider: rejects when the caller\'s signal fires, or at once without one', async () => {
    const file = tmp();
    const r = createRecorder({ now: NOW, file, timeoutRequests: [1, 2] });
    await expect(post(r.fetch, 'a', { signal: AbortSignal.timeout(20) })).rejects.toMatchObject({ name: 'TimeoutError' });
    await expect(post(r.fetch, 'b')).rejects.toMatchObject({ name: 'TimeoutError', message: expect.stringContaining('never reached the provider') });
    expect((await post(r.fetch, 'c')).status).toBe(200);
    expect(lines(file).map((l) => l.body.identifier)).toEqual(['c']);
  });

  it('a rate-limited request gets 429 with Retry-After and is not recorded', async () => {
    const file = tmp();
    const r = createRecorder({ now: NOW, file, rateLimitRequests: [1] });
    const res = await post(r.fetch, 'a');
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('1');
    expect((await post(r.fetch, 'a')).status).toBe(200);
    expect(lines(file)).toHaveLength(1);
  });

  it('an outage window refuses everything inside it, by the recorder\'s clock', async () => {
    const file = tmp();
    let t = Date.parse('2026-01-31T20:59:59Z');
    const r = createRecorder({ file, now: () => new Date(t), outages: [{ from: '2026-01-31T21:00:00Z', to: '2026-02-01T00:00:00Z' }] });
    expect((await post(r.fetch, 'before')).status).toBe(200);
    t = Date.parse('2026-01-31T21:00:00Z');
    expect((await post(r.fetch, 'during')).status).toBe(503);
    t = Date.parse('2026-01-31T23:59:59Z');
    expect((await post(r.fetch, 'still')).status).toBe(503);
    t = Date.parse('2026-02-01T00:00:00Z');
    expect((await post(r.fetch, 'after')).status).toBe(200);
    expect(lines(file).map((l) => l.body.identifier)).toEqual(['before', 'after']);
  });

  it('presets are named fault sets; explicit faults add to them', async () => {
    expect(FAULT_PRESET_NAMES).toEqual(['lost-response', 'server-error', 'timeout', 'rate-limited', 'late-delivery', 'flaky-network']);
    expect(resolveFaults({ preset: 'lost-response', failRequests: [5] })).toMatchObject({ loseResponses: [2], failRequests: [5] });
    expect(() => resolveFaults({ preset: 'nope' as never })).toThrow(/Unknown fault preset "nope"/);
    expect(() => resolveFaults({ outages: [{ from: '2026-02-01T00:00:00Z', to: '2026-01-01T00:00:00Z' }] })).toThrow(/to after from/);

    const file = tmp();
    const r = createRecorder({ now: NOW, file, preset: 'flaky-network' });
    const outcomes: string[] = [];
    for (let i = 1; i <= 8; i++) {
      try { outcomes.push(String((await post(r.fetch, `e${i}`)).status)); } catch (e) { outcomes.push((e as Error).name); }
    }
    expect(outcomes).toEqual(['200', 'TypeError', '503', 'TimeoutError', '429', '429', '200', '200']);
    expect(lines(file).map((l) => l.body.identifier)).toEqual(['e1', 'e2', 'e7', 'e8']);
    expect(FAULT_PRESETS['flaky-network'].delayRequests[8]).toBe(7200);
  });
});

describe('over HTTP', () => {
  const call = (base: string, path: string, body: string, type: string, timeoutMs = 0) => new Promise<{ status: number; headers: Record<string, unknown> } | 'timeout'>((resolve, reject) => {
    const req = request(`${base}${path}`, { method: 'POST', headers: { 'content-type': type, 'content-length': Buffer.byteLength(body) } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
    });
    if (timeoutMs) req.setTimeout(timeoutMs, () => { req.destroy(); resolve('timeout'); });
    req.on('error', reject);
    req.end(body);
  });

  it('reset takes presets, timeouts, rate limits and outages; a timeout holds the connection open', async () => {
    const file = tmp();
    const s = await startRecordingServer({ now: NOW, file, port: 0 });
    try {
      const reset = (b: unknown) => call(s.url, '/__billconcile/reset', JSON.stringify(b), 'application/json');
      expect(await reset({ preset: 'nope' })).toMatchObject({ status: 400 });
      expect(await reset({ outages: [{ from: 'x', to: 'y' }] })).toMatchObject({ status: 400 });
      expect(await reset({ preset: 'rate-limited', timeoutRequests: [1] })).toMatchObject({ status: 200 });
      const form = 'application/x-www-form-urlencoded';
      expect(await call(s.url, '/v1/billing/meter_events', event('a').toString(), form, 100)).toBe('timeout');
      const limited = await call(s.url, '/v1/billing/meter_events', event('b').toString(), form);
      expect(limited).toMatchObject({ status: 429, headers: { 'retry-after': '1' } });
      expect(await call(s.url, '/v1/billing/meter_events', event('c').toString(), form)).toMatchObject({ status: 429 });
      expect(await call(s.url, '/v1/billing/meter_events', event('d').toString(), form)).toMatchObject({ status: 200 });
      expect(lines(file).map((l) => l.body.identifier)).toEqual(['d']);
    } finally {
      await s.close();
    }
  });
});
