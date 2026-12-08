import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRecording } from '../../core/src/index.js';
import { main } from '../src/cli.js';

const EX = join(__dirname, '../../../examples/revenue-assurance');

async function cli(args: string[], now: string, extra: Record<string, unknown> = {}) {
  let out = '';
  let err = '';
  const io = { stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; }, color: false, now: () => new Date(now), ...extra };
  return { code: await main(args, io as never), out, err };
}

/** A provider API with no invoices for anyone (GET only). */
const noInvoices = async (url: string, init: { method: string }) => {
  if (init.method !== 'GET') throw new Error(`non-GET request: ${init.method}`);
  const path = new URL(url).pathname;
  return { status: 200, text: async () => JSON.stringify(path.includes('/api/v2/') ? { list: [] } : { data: [], pagination_metadata: { has_more: false, next_cursor: null } }) };
};

/** A February period still open on Feb 10: evt_2 was never sent, evt_1 was (the provider counted 600, confirming it). */
function openPeriod(profile: string, extraMeter = '') {
  const dir = mkdtempSync(join(tmpdir(), 'billconcile-corrections-'));
  writeFileSync(join(dir, 'ledger.csv'), 'id,customer,quantity,timestamp\nevt_1,acme,600,2026-02-03T10:00:00Z\nevt_2,acme,500,2026-02-04T10:00:00Z\n');
  writeFileSync(join(dir, 'recording.jsonl'), `${JSON.stringify({ id: 'evt_1', customer: 'acme', eventName: 'api_requests', quantity: '600', timestamp: '2026-02-03T10:00:00Z', receivedAt: '2026-02-03T10:00:01Z' })}\n`);
  writeFileSync(join(dir, 'provider-usage.csv'), 'customer,quantity\nacme,600\n');
  writeFileSync(join(dir, 'billconcile.yml'), `version: 1
meter: { eventName: api_requests, profile: ${profile}${extraMeter} }
plans:
  growth: { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }
assure: { ledger: ledger.csv, period: 2026-02, recording: recording.jsonl, usage: { file: provider-usage.csv }, corrections: out, failOn: never }
`);
  return dir;
}

describe('assure --corrections', () => {
  it('writes the never-sent event as a request the provider takes, checked against its rules, and sends nothing', async () => {
    const dir = openPeriod('stripe');
    const r = await cli(['assure', '-c', join(dir, 'billconcile.yml')], '2026-02-10T09:00:00Z');
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/Corrections pack: .*CORRECTIONS\.md \(1 correction, 0 by hand, 0 to confirm first; nothing was sent\)/);
    const lines = readFileSync(join(dir, 'out/resend.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toEqual([{
      provider: 'stripe', finding: expect.stringMatching(/^disc_/),
      body: { event_name: 'api_requests', identifier: 'evt_2', timestamp: '1770199200', payload: { stripe_customer_id: 'acme', value: '500' } },
    }]);
    // The file is a recording: the same tools read it.
    expect(parseRecording(readFileSync(join(dir, 'out/resend.jsonl'), 'utf8'), 'resend')).toEqual([expect.objectContaining({ id: 'evt_2', customer: 'acme', quantity: '500' })]);
    const md = readFileSync(join(dir, 'out/CORRECTIONS.md'), 'utf8');
    expect(md).toContain('sent nothing');
    expect(md).toContain('## Send again: 1 event (1 finding, 50.00 USD)');
    expect(md).toContain('**Send before 2026-03-01 01:00 UTC**');
    expect(md).toContain("Checked against stripe's rules as if sent now: all 1 would be billed for this period.");
  });

  it('past the provider\'s age limit, bills the event by hand instead of resending it', async () => {
    // With a 20-day age limit, evt_2 (Feb 4) can no longer be sent on Feb 26, though the period is still open.
    const dir = openPeriod('stripe', ', maxEventAgeDays: 20, lateArrivalGraceSeconds: 864000');
    await cli(['assure', '-c', join(dir, 'billconcile.yml')], '2026-02-26T09:00:00Z');
    const md = readFileSync(join(dir, 'out/CORRECTIONS.md'), 'utf8');
    // Past the age limit, recovery already says to bill by hand: nothing is put in the resend file.
    expect(readFileSync(join(dir, 'out/resend.jsonl'), 'utf8')).toBe('');
    expect(readFileSync(join(dir, 'out/charges.csv'), 'utf8')).toContain(',acme,acme,,charge,50.00,USD,Event evt_2 was never sent to the provider');
    expect(md).toContain('## Bill or credit by hand: 1');
  });

  it('writes each provider\'s own ingest shape, and leaves Lago to do by hand', async () => {
    const shapes: Record<string, unknown> = {};
    for (const p of ['metronome', 'orb', 'polar', 'openmeter']) {
      const dir = openPeriod(p);
      await cli(['assure', '-c', join(dir, 'billconcile.yml'), '--quantity-property', 'requests'], '2026-02-10T09:00:00Z');
      shapes[p] = (JSON.parse(readFileSync(join(dir, 'out/resend.jsonl'), 'utf8')) as { body: unknown }).body;
      expect(readFileSync(join(dir, 'out/CORRECTIONS.md'), 'utf8')).toContain('all 1 would be billed');
    }
    expect(shapes.metronome).toEqual([{ transaction_id: 'evt_2', customer_id: 'acme', event_type: 'api_requests', timestamp: '2026-02-04T10:00:00Z', properties: { requests: '500' } }]);
    expect(shapes.orb).toEqual({ events: [{ idempotency_key: 'evt_2', external_customer_id: 'acme', event_name: 'api_requests', timestamp: '2026-02-04T10:00:00Z', properties: { requests: '500' } }] });
    expect(shapes.polar).toEqual({ events: [{ name: 'api_requests', external_customer_id: 'acme', external_id: 'evt_2', timestamp: '2026-02-04T10:00:00Z', metadata: { requests: '500' } }] });
    expect(shapes.openmeter).toMatchObject({ specversion: '1.0', id: 'evt_2', source: 'billconcile-corrections', subject: 'acme', data: { requests: '500' } });
    const lago = openPeriod('lago');
    await cli(['assure', '-c', join(lago, 'billconcile.yml')], '2026-02-10T09:00:00Z');
    expect(readFileSync(join(lago, 'out/resend.jsonl'), 'utf8')).toBe('');
    expect(readFileSync(join(lago, 'out/CORRECTIONS.md'), 'utf8')).toMatch(/## By hand: 1[\s\S]*Lago needs the subscription/);
  });

  it('without a meter profile, shapes corrections for the provider the run reads from, not Stripe', async () => {
    // Orb: profile removed, invoices read from Orb. The resend line is Orb's ingest shape.
    const orb = openPeriod('orb');
    writeFileSync(join(orb, 'billconcile.yml'), readFileSync(join(orb, 'billconcile.yml'), 'utf8').replace(', profile: orb', ''));
    const r = await cli(['assure', '-c', join(orb, 'billconcile.yml'), '--invoices-from', 'orb', '--allow-live-read'], '2026-02-10T09:00:00Z', { env: { ORB_API_KEY: 'orb_key' }, providerFetch: noInvoices });
    expect(r.err).toContain('Reading Orb data');
    expect(JSON.parse(readFileSync(join(orb, 'out/resend.jsonl'), 'utf8'))).toMatchObject({ provider: 'orb', body: { events: [{ idempotency_key: 'evt_2', external_customer_id: 'acme' }] } });
    expect(readFileSync(join(orb, 'out/CORRECTIONS.md'), 'utf8')).toContain("Checked against orb's rules");

    // Chargebee and 3scale have no profile at all, and take usage per subscription or application: by hand.
    const cb = openPeriod('stripe');
    writeFileSync(join(cb, 'billconcile.yml'), readFileSync(join(cb, 'billconcile.yml'), 'utf8').replace(', profile: stripe', ''));
    await cli(['assure', '-c', join(cb, 'billconcile.yml'), '--invoices-from', 'chargebee'], '2026-02-10T09:00:00Z', { env: { CHARGEBEE_API_KEY: 'cb_key', CHARGEBEE_SITE: 'acme-test' }, providerFetch: noInvoices });
    expect(readFileSync(join(cb, 'out/resend.jsonl'), 'utf8')).toBe('');
    expect(readFileSync(join(cb, 'out/CORRECTIONS.md'), 'utf8')).toMatch(/## By hand: 1[\s\S]*Chargebee records usage on a subscription/);
  });

  it('on the example: confirmed findings become charges and credits, the predicted duplicate waits for confirmation', async () => {
    const out = mkdtempSync(join(tmpdir(), 'billconcile-corrections-'));
    await cli(['assure', '-c', join(EX, 'billconcile.yml'), '--corrections', out], '2026-02-02T09:00:00Z');
    expect(readFileSync(join(out, 'charges.csv'), 'utf8').trim().split('\n').slice(1).map((l) => l.split(',').slice(1, 7).join(','))).toEqual([
      'cus_acme,cus_acme,,charge,100.00,USD',
      'cus_bolt,cus_bolt,,credit,120.00,USD',
      'cus_cove,cus_cove,,charge,200.00,USD',
    ]);
    const md = readFileSync(join(out, 'CORRECTIONS.md'), 'utf8');
    expect(md).toContain('2 charges (300.00 USD), 1 credit (120.00 USD)');
    expect(md).toMatch(/## Confirm first: 1[\s\S]*cus_bolt[\s\S]*retry-9f2c/);
  });
});
